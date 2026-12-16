import {
  buildRelayWsUrl,
  DEFAULT_AILLIUM_SERVER,
  hostedConnectUrl,
  isAllowedPortalSenderUrl,
  isLastRemainingTab,
  isMissingTabError,
  isRetryableReconnectError,
  parseBootstrapConfig,
  reconnectDelayMs,
  sanitizeMeetingsDefaults,
} from './background-utils.js'
import {
  getMeetingsPortalSummary,
  handleMeetingsMenu,
  handleMeetingsMessage,
  installMeetingsCommands,
  installMeetingsMenus,
  openMeetingsPage,
  restoreMeetingsBadge,
} from './meetings/meetings-background.js'

import { handleNativeVoiceMessage } from './meetings/native-voice-background.js'

const DEFAULT_PORT = 18792

const BADGE = {
  on: { text: 'ON', color: '#FF5A36' },
  off: { text: '', color: '#000000' },
  connecting: { text: '…', color: '#F59E0B' },
  error: { text: '!', color: '#B91C1C' },
}

/** @type {WebSocket|null} */
let relayWs = null
/** @type {Promise<void>|null} */
let relayConnectPromise = null
let relayGatewayToken = ''
/** @type {string|null} */
let relayConnectRequestId = null

let nextSession = 1

/** @type {Map<number, {state:'connecting'|'connected', sessionId?:string, targetId?:string, attachOrder?:number}>} */
const tabs = new Map()
/** @type {Map<string, number>} */
const tabBySession = new Map()
/** @type {Map<string, number>} */
const childSessionToTab = new Map()

/** @type {Map<number, {resolve:(v:any)=>void, reject:(e:Error)=>void}>} */
const pending = new Map()

// Per-tab operation locks prevent double-attach races.
/** @type {Set<number>} */
const tabOperationLocks = new Set()

// Tabs currently in a detach/re-attach cycle after navigation.
/** @type {Set<number>} */
const reattachPending = new Set()

// Reconnect state for exponential backoff.
let reconnectAttempt = 0
let reconnectTimer = null

const TAB_VALIDATION_ATTEMPTS = 2
const TAB_VALIDATION_RETRY_DELAY_MS = 1000

function nowStack() {
  try {
    return new Error().stack || ''
  } catch {
    return ''
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function validateAttachedTab(tabId) {
  try {
    await chrome.tabs.get(tabId)
  } catch {
    return false
  }

  for (let attempt = 0; attempt < TAB_VALIDATION_ATTEMPTS; attempt++) {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: '1',
        returnByValue: true,
      })
      return true
    } catch (err) {
      if (isMissingTabError(err)) {
        return false
      }
      if (attempt < TAB_VALIDATION_ATTEMPTS - 1) {
        await sleep(TAB_VALIDATION_RETRY_DELAY_MS)
      }
    }
  }

  return false
}

async function getRelayPort() {
  const stored = await chrome.storage.local.get(['relayPort'])
  const raw = stored.relayPort
  const n = Number.parseInt(String(raw || ''), 10)
  if (!Number.isFinite(n) || n <= 0 || n > 65535) return DEFAULT_PORT
  return n
}

/**
 * Aillium for Chrome settings. With a pairing code the extension connects out
 * to Aillium (hosted); without one it uses the local relay as before.
 */
async function getHostedSettings() {
  const stored = await chrome.storage.local.get(['ailliumServer', 'pairingCode', 'ailliumStopped'])
  const pairingCode = String(stored.pairingCode || '').trim()
  return {
    hosted: Boolean(pairingCode),
    serverUrl: String(stored.ailliumServer || '').trim() || DEFAULT_AILLIUM_SERVER,
    pairingCode,
    stopped: stored.ailliumStopped === true,
  }
}

// Tabs Aillium opens go in one purple "Aillium" group, so they are easy to tell apart.
async function addToAilliumGroup(tabId) {
  try {
    const stored = await chrome.storage.session.get(['ailliumGroupId'])
    let groupId = typeof stored.ailliumGroupId === 'number' ? stored.ailliumGroupId : undefined
    if (groupId !== undefined) {
      try {
        await chrome.tabGroups.get(groupId)
      } catch {
        groupId = undefined
      }
    }
    if (groupId !== undefined) {
      await chrome.tabs.group({ groupId, tabIds: [tabId] })
      return
    }
    groupId = await chrome.tabs.group({ tabIds: [tabId] })
    await chrome.tabGroups.update(groupId, { title: 'Aillium', color: 'purple' })
    await chrome.storage.session.set({ ailliumGroupId: groupId })
  } catch {
    // Grouping is a convenience; never block the task on it.
  }
}

async function getGatewayToken() {
  const stored = await chrome.storage.local.get(['gatewayToken'])
  const token = String(stored.gatewayToken || '').trim()
  return token || ''
}

function setBadge(tabId, kind) {
  const cfg = BADGE[kind]
  void chrome.action.setBadgeText({ tabId, text: cfg.text })
  void chrome.action.setBadgeBackgroundColor({ tabId, color: cfg.color })
  void chrome.action.setBadgeTextColor({ tabId, color: '#FFFFFF' }).catch(() => {})
}

// Persist attached tab state to survive MV3 service worker restarts.
async function persistState() {
  try {
    const tabEntries = []
    for (const [tabId, tab] of tabs.entries()) {
      if (tab.state === 'connected' && tab.sessionId && tab.targetId) {
        tabEntries.push({ tabId, sessionId: tab.sessionId, targetId: tab.targetId, attachOrder: tab.attachOrder })
      }
    }
    await chrome.storage.session.set({
      persistedTabs: tabEntries,
      nextSession,
    })
  } catch {
    // chrome.storage.session may not be available in all contexts.
  }
}

// Rehydrate tab state on service worker startup. Fast path — just restores
// maps and badges. Relay reconnect happens separately in background.
async function rehydrateState() {
  try {
    const stored = await chrome.storage.session.get(['persistedTabs', 'nextSession'])
    if (stored.nextSession) {
      nextSession = Math.max(nextSession, stored.nextSession)
    }
    const entries = stored.persistedTabs || []
    // Phase 1: optimistically restore state and badges.
    for (const entry of entries) {
      tabs.set(entry.tabId, {
        state: 'connected',
        sessionId: entry.sessionId,
        targetId: entry.targetId,
        attachOrder: entry.attachOrder,
      })
      tabBySession.set(entry.sessionId, entry.tabId)
      setBadge(entry.tabId, 'on')
    }
    // Retry once so transient busy/navigation states do not permanently drop
    // a still-attached tab after a service worker restart.
    for (const entry of entries) {
      const valid = await validateAttachedTab(entry.tabId)
      if (!valid) {
        tabs.delete(entry.tabId)
        tabBySession.delete(entry.sessionId)
        setBadge(entry.tabId, 'off')
      }
    }
  } catch {
    // Ignore rehydration errors.
  }
}

async function ensureRelayConnection() {
  if (relayWs && relayWs.readyState === WebSocket.OPEN) return
  if (relayConnectPromise) return await relayConnectPromise

  relayConnectPromise = (async () => {
    const settings = await getHostedSettings()
    let wsUrl
    let gatewayToken = ''
    if (settings.hosted) {
      if (settings.stopped) throw new Error('Aillium is stopped in this browser')
      wsUrl = hostedConnectUrl(settings.serverUrl, settings.pairingCode)
    } else {
      const port = await getRelayPort()
      gatewayToken = await getGatewayToken()
      const httpBase = `http://127.0.0.1:${port}`
      wsUrl = await buildRelayWsUrl(port, gatewayToken)

      // Fast preflight: is the relay server up?
      try {
        await fetch(`${httpBase}/`, { method: 'HEAD', signal: AbortSignal.timeout(2000) })
      } catch (err) {
        throw new Error(`Relay server not reachable at ${httpBase} (${String(err)})`)
      }
    }

    const ws = new WebSocket(wsUrl)
    relayWs = ws
    relayGatewayToken = gatewayToken
    // Bind message handler before open so an immediate first frame (for example
    // gateway connect.challenge) cannot be missed.
    ws.onmessage = (event) => {
      if (ws !== relayWs) return
      void whenReady(() => onRelayMessage(String(event.data || '')))
    }

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WebSocket connect timeout')), 5000)
      ws.onopen = () => {
        clearTimeout(t)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(t)
        reject(new Error('WebSocket connect failed'))
      }
      ws.onclose = (ev) => {
        clearTimeout(t)
        reject(new Error(`WebSocket closed (${ev.code} ${ev.reason || 'no reason'})`))
      }
    })

    // Bind permanent handlers. Guard against stale socket: if this WS was
    // replaced before its close fires, the handler is a no-op.
    ws.onclose = () => {
      if (ws !== relayWs) return
      onRelayClosed('closed')
    }
    ws.onerror = () => {
      if (ws !== relayWs) return
      onRelayClosed('error')
    }
  })()

  try {
    await relayConnectPromise
    reconnectAttempt = 0
  } finally {
    relayConnectPromise = null
  }
}

// Relay closed — update badges, reject pending requests, auto-reconnect.
// Debugger sessions are kept alive so they survive transient WS drops.
function onRelayClosed(reason) {
  relayWs = null
  relayGatewayToken = ''
  relayConnectRequestId = null

  for (const [id, p] of pending.entries()) {
    pending.delete(id)
    p.reject(new Error(`Relay disconnected (${reason})`))
  }

  reattachPending.clear()

  for (const [tabId, tab] of tabs.entries()) {
    if (tab.state === 'connected') {
      setBadge(tabId, 'connecting')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome: relay reconnecting…',
      })
    }
  }

  scheduleReconnect()
}

function scheduleReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const delay = reconnectDelayMs(reconnectAttempt)
  reconnectAttempt++

  console.log(`Scheduling reconnect attempt ${reconnectAttempt} in ${Math.round(delay)}ms`)

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null
    try {
      await ensureRelayConnection()
      reconnectAttempt = 0
      console.log('Reconnected successfully')
      await reannounceAttachedTabs()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn(`Reconnect attempt ${reconnectAttempt} failed: ${message}`)
      if (!isRetryableReconnectError(err)) {
        return
      }
      scheduleReconnect()
    }
  }, delay)
}

function cancelReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  reconnectAttempt = 0
}

// Re-announce all attached tabs to the relay after reconnect.
async function reannounceAttachedTabs() {
  for (const [tabId, tab] of tabs.entries()) {
    if (tab.state !== 'connected' || !tab.sessionId || !tab.targetId) continue

    // Retry once here as well; reconnect races can briefly make an otherwise
    // healthy tab look unavailable.
    const valid = await validateAttachedTab(tabId)
    if (!valid) {
      tabs.delete(tabId)
      if (tab.sessionId) tabBySession.delete(tab.sessionId)
      setBadge(tabId, 'off')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome (click to attach/detach)',
      })
      continue
    }

    // Send fresh attach event to relay.
    // Split into two try-catch blocks so debugger failures and relay send
    // failures are handled independently. Previously, a relay send failure
    // would fall into the outer catch and set the badge to 'on' even though
    // the relay had no record of the tab — causing every subsequent browser
    // tool call to fail with "no tab connected" until the next reconnect cycle.
    let targetInfo
    try {
      const info = /** @type {any} */ (
        await chrome.debugger.sendCommand({ tabId }, 'Target.getTargetInfo')
      )
      targetInfo = info?.targetInfo
    } catch {
      // Target.getTargetInfo failed. Preserve at least targetId from
      // cached tab state so relay receives a stable identifier.
      targetInfo = tab.targetId ? { targetId: tab.targetId } : undefined
    }

    try {
      sendToRelay({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.attachedToTarget',
          params: {
            sessionId: tab.sessionId,
            targetInfo: { ...targetInfo, attached: true },
            waitingForDebugger: false,
          },
        },
      })

      setBadge(tabId, 'on')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome: attached (click to detach)',
      })
    } catch {
      // Relay send failed (e.g. WS closed in the gap between ensureRelayConnection
      // resolving and this loop executing). The tab is still valid — leave badge
      // as 'connecting' so the reconnect/keepalive cycle will retry rather than
      // showing a false-positive 'on' that hides the broken state from the user.
      setBadge(tabId, 'connecting')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome: relay reconnecting…',
      })
    }
  }

  await persistState()
}

function sendToRelay(payload) {
  const ws = relayWs
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error('Relay not connected')
  }
  ws.send(JSON.stringify(payload))
}

function ensureGatewayHandshakeStarted(payload) {
  if (relayConnectRequestId) return
  const nonce = typeof payload?.nonce === 'string' ? payload.nonce.trim() : ''
  relayConnectRequestId = `ext-connect-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  sendToRelay({
    type: 'req',
    id: relayConnectRequestId,
    method: 'connect',
    params: {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: 'chrome-relay-extension',
        version: '1.0.0',
        platform: 'chrome-extension',
        mode: 'webchat',
      },
      role: 'operator',
      scopes: ['operator.read', 'operator.write'],
      caps: [],
      commands: [],
      nonce: nonce || undefined,
      auth: relayGatewayToken ? { token: relayGatewayToken } : undefined,
    },
  })
}

async function maybeOpenHelpOnce() {
  try {
    const stored = await chrome.storage.local.get(['helpOnErrorShown'])
    if (stored.helpOnErrorShown === true) return
    await chrome.storage.local.set({ helpOnErrorShown: true })
    await chrome.runtime.openOptionsPage()
  } catch {
    // ignore
  }
}

function requestFromRelay(command) {
  const id = command.id
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Relay request timeout (30s)'))
    }, 30000)
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
    try {
      sendToRelay(command)
    } catch (err) {
      clearTimeout(timer)
      pending.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

async function onRelayMessage(text) {
  /** @type {any} */
  let msg
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }

  if (msg && msg.type === 'event' && msg.event === 'connect.challenge') {
    try {
      ensureGatewayHandshakeStarted(msg.payload)
    } catch (err) {
      console.warn('gateway connect handshake start failed', err instanceof Error ? err.message : String(err))
      relayConnectRequestId = null
      const ws = relayWs
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1008, 'gateway connect failed')
      }
    }
    return
  }

  if (msg && msg.type === 'res' && relayConnectRequestId && msg.id === relayConnectRequestId) {
    relayConnectRequestId = null
    if (!msg.ok) {
      const detail = msg?.error?.message || msg?.error || 'gateway connect failed'
      console.warn('gateway connect handshake rejected', String(detail))
      const ws = relayWs
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1008, 'gateway connect failed')
      }
    }
    return
  }

  if (msg && msg.method === 'ping') {
    try {
      sendToRelay({ method: 'pong' })
    } catch {
      // ignore
    }
    return
  }

  if (msg && typeof msg.id === 'number' && (msg.result !== undefined || msg.error !== undefined)) {
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.error) p.reject(new Error(String(msg.error)))
    else p.resolve(msg.result)
    return
  }

  if (msg && typeof msg.id === 'number' && msg.method === 'forwardCDPCommand') {
    try {
      const result = await handleForwardCdpCommand(msg)
      sendToRelay({ id: msg.id, result })
    } catch (err) {
      sendToRelay({ id: msg.id, error: err instanceof Error ? err.message : String(err) })
    }
  }
}

function getTabBySessionId(sessionId) {
  const direct = tabBySession.get(sessionId)
  if (direct) return { tabId: direct, kind: 'main' }
  const child = childSessionToTab.get(sessionId)
  if (child) return { tabId: child, kind: 'child' }
  return null
}

function getTabByTargetId(targetId) {
  for (const [tabId, tab] of tabs.entries()) {
    if (tab.targetId === targetId) return tabId
  }
  return null
}

const BRIDGE_ACTION_BINDING = '__ailliumBridgeAction'

/**
 * Self-contained on-page control bar injected over CDP on attached tabs.
 * Uses a closed Shadow Root and DOM APIs (Trusted Types safe), hidden from
 * accessibility trees (aria-hidden) so AI snapshots ignore it while the user
 * watching the browser can click Take over tab or Stop Aillium immediately.
 */
function renderBridgeControlsInPage(input) {
  const TAG = 'aillium-bridge-controls'
  if (input.state === 'off') {
    window.__ailliumBridgeControls?.host?.remove()
    window.__ailliumBridgeControls = undefined
    return
  }
  const mount = () => {
    const rootTarget = document.documentElement || document.body
    if (!rootTarget) return
    let entry = window.__ailliumBridgeControls
    if (!entry || !entry.host.isConnected) {
      const host = document.createElement(TAG)
      host.setAttribute('aria-hidden', 'true')
      host.style.cssText =
        'all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;display:block;pointer-events:auto;'
      const root = host.attachShadow({ mode: 'closed' })
      rootTarget.appendChild(host)
      entry = { host, root, timer: null }
      window.__ailliumBridgeControls = entry
    }
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const released = input.state === 'released'
    const accent = released ? '#17c964' : '#7c5cff'
    const css = [
      ':host{all:initial}',
      `.bar{display:flex;align-items:center;gap:8px;background:rgba(15,17,24,.94);color:#f5f7ff;`,
      `border:1px solid ${accent};border-radius:999px;padding:6px 10px 6px 12px;`,
      `font:500 12px/1.25 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;`,
      `box-shadow:0 8px 24px rgba(0,0,0,.38);backdrop-filter:blur(8px);}`,
      `.dot{width:8px;height:8px;border-radius:50%;background:${accent};flex:none}`,
      `.lbl{font-weight:600;white-space:nowrap;margin-right:2px}`,
      `.btn{appearance:none;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);`,
      `color:#fff;border-radius:999px;padding:4px 10px;font:600 11px/1.2 inherit;cursor:pointer;white-space:nowrap}`,
      `.btn:hover{background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.32)}`,
      `.btn.stop{border-color:rgba(243,18,96,.55);background:rgba(243,18,96,.18);color:#ffd6e4}`,
      `.btn.stop:hover{background:rgba(243,18,96,.32)}`,
    ].join('')
    const bar = document.createElement('div')
    bar.className = 'bar'
    const dot = document.createElement('span')
    dot.className = 'dot'
    const lbl = document.createElement('span')
    lbl.className = 'lbl'
    lbl.textContent = released ? 'You are in control — Aillium detached' : 'Aillium Bridge active'
    bar.append(dot, lbl)
    if (!released) {
      const send = (action) => {
        try {
          if (typeof window.__ailliumBridgeAction === 'function') {
            window.__ailliumBridgeAction(action)
          }
        } catch {
          // ignore
        }
      }
      const takeBtn = document.createElement('button')
      takeBtn.type = 'button'
      takeBtn.className = 'btn'
      takeBtn.textContent = 'Take over tab'
      takeBtn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        send('takeover')
      })
      const stopBtn = document.createElement('button')
      stopBtn.type = 'button'
      stopBtn.className = 'btn stop'
      stopBtn.textContent = 'Stop Aillium'
      stopBtn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        send('stop')
      })
      bar.append(takeBtn, stopBtn)
    }
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in entry.root) {
      try {
        const sheet = new CSSStyleSheet()
        sheet.replaceSync(css)
        entry.root.adoptedStyleSheets = [sheet]
        entry.root.replaceChildren(bar)
      } catch {
        const style = document.createElement('style')
        style.textContent = css
        entry.root.replaceChildren(style, bar)
      }
    } else {
      const style = document.createElement('style')
      style.textContent = css
      entry.root.replaceChildren(style, bar)
    }
    if (released) {
      entry.timer = setTimeout(() => {
        entry?.host?.remove()
        if (window.__ailliumBridgeControls === entry) {
          window.__ailliumBridgeControls = undefined
        }
      }, 3600)
    }
  }
  if (document.documentElement || document.body) {
    mount()
  } else {
    window.addEventListener('DOMContentLoaded', mount, { once: true })
  }
}

function bridgeControlsExpression(state) {
  const payload = JSON.stringify({ state })
  return `(() => { (${renderBridgeControlsInPage.toString()})(${payload}); })()`
}

async function installTabControlOverlay(tabId) {
  const debuggee = { tabId }
  await chrome.debugger.sendCommand(debuggee, 'Runtime.enable').catch(() => {})
  await chrome.debugger
    .sendCommand(debuggee, 'Runtime.addBinding', { name: BRIDGE_ACTION_BINDING })
    .catch(() => {})
  const source = bridgeControlsExpression('active')
  await chrome.debugger
    .sendCommand(debuggee, 'Page.addScriptToEvaluateOnNewDocument', { source })
    .catch(() => {})
  await chrome.debugger
    .sendCommand(debuggee, 'Runtime.evaluate', { expression: source, silent: true })
    .catch(() => {})
}

async function clearTabControlOverlay(tabId, state = 'off') {
  const debuggee = { tabId }
  await chrome.debugger
    .sendCommand(debuggee, 'Runtime.evaluate', {
      expression: bridgeControlsExpression(state),
      silent: true,
    })
    .catch(() => {})
}

async function attachTab(tabId, opts = {}) {
  const debuggee = { tabId }
  await chrome.debugger.attach(debuggee, '1.3')
  await chrome.debugger.sendCommand(debuggee, 'Page.enable').catch(() => {})
  await installTabControlOverlay(tabId).catch(() => {})

  const info = /** @type {any} */ (await chrome.debugger.sendCommand(debuggee, 'Target.getTargetInfo'))
  const targetInfo = info?.targetInfo
  const targetId = String(targetInfo?.targetId || '').trim()
  if (!targetId) {
    throw new Error('Target.getTargetInfo returned no targetId')
  }

  const sid = nextSession++
  const sessionId = `cb-tab-${sid}`
  const attachOrder = sid

  tabs.set(tabId, { state: 'connected', sessionId, targetId, attachOrder })
  tabBySession.set(sessionId, tabId)
  void chrome.action.setTitle({
    tabId,
    title: 'Aillium for Chrome: attached (click to detach)',
  })

  if (!opts.skipAttachedEvent) {
    sendToRelay({
      method: 'forwardCDPEvent',
      params: {
        method: 'Target.attachedToTarget',
        params: {
          sessionId,
          targetInfo: { ...targetInfo, attached: true },
          waitingForDebugger: false,
        },
      },
    })
  }

  setBadge(tabId, 'on')
  await persistState()

  return { sessionId, targetId }
}

async function detachTab(tabId, reason) {
  const tab = tabs.get(tabId)

  // Send detach events for child sessions first.
  for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
    if (parentTabId === tabId) {
      try {
        sendToRelay({
          method: 'forwardCDPEvent',
          params: {
            method: 'Target.detachedFromTarget',
            params: { sessionId: childSessionId, reason: 'parent_detached' },
          },
        })
      } catch {
        // Relay may be down.
      }
      childSessionToTab.delete(childSessionId)
    }
  }

  // Send detach event for main session.
  if (tab?.sessionId && tab?.targetId) {
    try {
      sendToRelay({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.detachedFromTarget',
          params: { sessionId: tab.sessionId, targetId: tab.targetId, reason },
        },
      })
    } catch {
      // Relay may be down.
    }
  }

  if (tab?.sessionId) tabBySession.delete(tab.sessionId)
  tabs.delete(tabId)

  const takeoverState =
    reason === 'user_takeover' || reason === 'portal_takeover' || reason === 'stopped_by_user' || reason === 'toggle'
      ? 'released'
      : 'off'
  await clearTabControlOverlay(tabId, takeoverState)

  try {
    await chrome.debugger.detach({ tabId })
  } catch {
    // May already be detached.
  }

  setBadge(tabId, 'off')
  void chrome.action.setTitle({
    tabId,
    title: 'Aillium for Chrome (click to attach/detach)',
  })

  await persistState()
}

async function connectOrToggleForActiveTab() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
  const tabId = active?.id
  if (!tabId) return

  // Prevent concurrent operations on the same tab.
  if (tabOperationLocks.has(tabId)) return
  tabOperationLocks.add(tabId)

  try {
    if (reattachPending.has(tabId)) {
      reattachPending.delete(tabId)
      setBadge(tabId, 'off')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome (click to attach/detach)',
      })
      return
    }

    const existing = tabs.get(tabId)
    if (existing?.state === 'connected') {
      await detachTab(tabId, 'toggle')
      return
    }

    // User is manually connecting — cancel any pending reconnect.
    cancelReconnect()

    tabs.set(tabId, { state: 'connecting' })
    setBadge(tabId, 'connecting')
    void chrome.action.setTitle({
      tabId,
      title: 'Aillium for Chrome: connecting to local relay…',
    })

    try {
      await ensureRelayConnection()
      await attachTab(tabId)
    } catch (err) {
      tabs.delete(tabId)
      setBadge(tabId, 'error')
      void chrome.action.setTitle({
        tabId,
        title: 'Aillium for Chrome: relay not running (open options for setup)',
      })
      void maybeOpenHelpOnce()
      const message = err instanceof Error ? err.message : String(err)
      console.warn('attach failed', message, nowStack())
    }
  } finally {
    tabOperationLocks.delete(tabId)
  }
}

async function handleForwardCdpCommand(msg) {
  const method = String(msg?.params?.method || '').trim()
  const params = msg?.params?.params || undefined
  const sessionId = typeof msg?.params?.sessionId === 'string' ? msg.params.sessionId : undefined

  // Opening a tab needs no attached tab: Aillium may start in a fresh browser.
  if (method === 'Target.createTarget') {
    const url = typeof params?.url === 'string' ? params.url : 'about:blank'
    const tab = await chrome.tabs.create({ url, active: false })
    if (!tab.id) throw new Error('Failed to create tab')
    await new Promise((r) => setTimeout(r, 100))
    await addToAilliumGroup(tab.id)
    const attached = await attachTab(tab.id)
    return { targetId: attached.targetId }
  }

  const bySession = sessionId ? getTabBySessionId(sessionId) : null
  const targetId = typeof params?.targetId === 'string' ? params.targetId : undefined
  const tabId =
    bySession?.tabId ||
    (targetId ? getTabByTargetId(targetId) : null) ||
    (() => {
      for (const [id, tab] of tabs.entries()) {
        if (tab.state === 'connected') return id
      }
      return null
    })()

  if (!tabId) throw new Error(`No attached tab for method ${method}`)

  /** @type {chrome.debugger.DebuggerSession} */
  const debuggee = { tabId }

  if (method === 'Runtime.enable') {
    try {
      await chrome.debugger.sendCommand(debuggee, 'Runtime.disable')
      await new Promise((r) => setTimeout(r, 50))
    } catch {
      // ignore
    }
    const res = await chrome.debugger.sendCommand(debuggee, 'Runtime.enable', params)
    await installTabControlOverlay(tabId).catch(() => {})
    return res
  }

  if (method === 'Target.closeTarget') {
    const target = typeof params?.targetId === 'string' ? params.targetId : ''
    const toClose = target ? getTabByTargetId(target) : tabId
    if (!toClose) return { success: false }
    try {
      const allTabs = await chrome.tabs.query({})
      if (isLastRemainingTab(allTabs, toClose)) {
        console.warn('Refusing to close the last tab: this would kill the browser process')
        return { success: false, error: 'Cannot close the last tab' }
      }
      await chrome.tabs.remove(toClose)
    } catch {
      return { success: false }
    }
    return { success: true }
  }

  if (method === 'Target.activateTarget') {
    const target = typeof params?.targetId === 'string' ? params.targetId : ''
    const toActivate = target ? getTabByTargetId(target) : tabId
    if (!toActivate) return {}
    const tab = await chrome.tabs.get(toActivate).catch(() => null)
    if (!tab) return {}
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
    }
    await chrome.tabs.update(toActivate, { active: true }).catch(() => {})
    return {}
  }

  const tabState = tabs.get(tabId)
  const mainSessionId = tabState?.sessionId
  const debuggerSession =
    sessionId && mainSessionId && sessionId !== mainSessionId
      ? { ...debuggee, sessionId }
      : debuggee

  return await chrome.debugger.sendCommand(debuggerSession, method, params)
}

function onDebuggerEvent(source, method, params) {
  const tabId = source.tabId
  if (!tabId) return
  const tab = tabs.get(tabId)
  if (!tab?.sessionId) return

  if (method === 'Runtime.bindingCalled' && params?.name === BRIDGE_ACTION_BINDING) {
    const action = String(params?.payload || '')
    if (action === 'takeover') {
      void detachTab(tabId, 'user_takeover')
    } else if (action === 'stop') {
      void stopAillium()
    }
    return
  }

  if (method === 'Target.attachedToTarget' && params?.sessionId) {
    childSessionToTab.set(String(params.sessionId), tabId)
  }

  if (method === 'Target.detachedFromTarget' && params?.sessionId) {
    childSessionToTab.delete(String(params.sessionId))
  }

  try {
    sendToRelay({
      method: 'forwardCDPEvent',
      params: {
        sessionId: source.sessionId || tab.sessionId,
        method,
        params,
      },
    })
  } catch {
    // Relay may be down.
  }
}

async function onDebuggerDetach(source, reason) {
  const tabId = source.tabId
  if (!tabId) return
  if (!tabs.has(tabId)) return

  // User explicitly cancelled or DevTools replaced the connection — respect their intent
  if (reason === 'canceled_by_user' || reason === 'replaced_with_devtools') {
    void detachTab(tabId, reason)
    return
  }

  // Check if tab still exists — distinguishes navigation from tab close
  let tabInfo
  try {
    tabInfo = await chrome.tabs.get(tabId)
  } catch {
    // Tab is gone (closed) — normal cleanup
    void detachTab(tabId, reason)
    return
  }

  if (tabInfo.url?.startsWith('chrome://') || tabInfo.url?.startsWith('chrome-extension://')) {
    void detachTab(tabId, reason)
    return
  }

  if (reattachPending.has(tabId)) return

  const oldTab = tabs.get(tabId)
  const oldSessionId = oldTab?.sessionId
  const oldTargetId = oldTab?.targetId

  if (oldSessionId) tabBySession.delete(oldSessionId)
  tabs.delete(tabId)
  for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
    if (parentTabId === tabId) childSessionToTab.delete(childSessionId)
  }

  if (oldSessionId && oldTargetId) {
    try {
      sendToRelay({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.detachedFromTarget',
          params: { sessionId: oldSessionId, targetId: oldTargetId, reason: 'navigation-reattach' },
        },
      })
    } catch {
      // Relay may be down.
    }
  }

  reattachPending.add(tabId)
  setBadge(tabId, 'connecting')
  void chrome.action.setTitle({
    tabId,
    title: 'Aillium for Chrome: re-attaching after navigation…',
  })

  // Extend re-attach window from 2.5 s to ~7.7 s (5 attempts).
  // SPAs and pages with heavy JS can take >2.5 s before the Chrome debugger
  // is attachable, causing all three original attempts to fail and leaving
  // the badge permanently off after every navigation.
  const delays = [200, 500, 1000, 2000, 4000]
  for (let attempt = 0; attempt < delays.length; attempt++) {
    await new Promise((r) => setTimeout(r, delays[attempt]))

    if (!reattachPending.has(tabId)) return

    try {
      await chrome.tabs.get(tabId)
    } catch {
      reattachPending.delete(tabId)
      setBadge(tabId, 'off')
      return
    }

    const relayUp = relayWs && relayWs.readyState === WebSocket.OPEN

    try {
      // When relay is down, still attach the debugger but skip sending the
      // relay event. reannounceAttachedTabs() will notify the relay once it
      // reconnects, so the tab stays tracked across transient relay drops.
      await attachTab(tabId, { skipAttachedEvent: !relayUp })
      reattachPending.delete(tabId)
      if (!relayUp) {
        setBadge(tabId, 'connecting')
        void chrome.action.setTitle({
          tabId,
          title: 'Aillium for Chrome: attached, waiting for relay reconnect…',
        })
      }
      return
    } catch {
      // continue retries
    }
  }

  reattachPending.delete(tabId)
  setBadge(tabId, 'off')
  void chrome.action.setTitle({
    tabId,
    title: 'Aillium for Chrome: re-attach failed (click to retry)',
  })
}

// Tab lifecycle listeners — clean up stale entries.
chrome.tabs.onRemoved.addListener((tabId) => void whenReady(() => {
  reattachPending.delete(tabId)
  if (!tabs.has(tabId)) return
  const tab = tabs.get(tabId)
  if (tab?.sessionId) tabBySession.delete(tab.sessionId)
  tabs.delete(tabId)
  for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
    if (parentTabId === tabId) childSessionToTab.delete(childSessionId)
  }
  if (tab?.sessionId && tab?.targetId) {
    try {
      sendToRelay({
        method: 'forwardCDPEvent',
        params: {
          method: 'Target.detachedFromTarget',
          params: { sessionId: tab.sessionId, targetId: tab.targetId, reason: 'tab_closed' },
        },
      })
    } catch {
      // Relay may be down.
    }
  }
  void persistState()
}))

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => void whenReady(() => {
  const tab = tabs.get(removedTabId)
  if (!tab) return
  tabs.delete(removedTabId)
  tabs.set(addedTabId, tab)
  if (tab.sessionId) {
    tabBySession.set(tab.sessionId, addedTabId)
  }
  for (const [childSessionId, parentTabId] of childSessionToTab.entries()) {
    if (parentTabId === removedTabId) {
      childSessionToTab.set(childSessionId, addedTabId)
    }
  }
  setBadge(addedTabId, 'on')
  void persistState()
}))

// Register debugger listeners at module scope so detach/event handling works
// even when the relay WebSocket is down.
chrome.debugger.onEvent.addListener((...args) => void whenReady(() => onDebuggerEvent(...args)))
chrome.debugger.onDetach.addListener((...args) => void whenReady(() => onDebuggerDetach(...args)))

chrome.action.onClicked.addListener(() => void whenReady(() => connectOrToggleForActiveTab()))

// Refresh badge after navigation completes — service worker may have restarted
// during navigation, losing ephemeral badge state.
chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => void whenReady(() => {
  if (frameId !== 0) return
  const tab = tabs.get(tabId)
  if (tab?.state === 'connected') {
    setBadge(tabId, relayWs && relayWs.readyState === WebSocket.OPEN ? 'on' : 'connecting')
    void installTabControlOverlay(tabId).catch(() => {})
  }
}))

// Refresh badge when user switches to an attached tab.
chrome.tabs.onActivated.addListener(({ tabId }) => void whenReady(() => {
  const tab = tabs.get(tabId)
  if (tab?.state === 'connected') {
    setBadge(tabId, relayWs && relayWs.readyState === WebSocket.OPEN ? 'on' : 'connecting')
  }
}))

async function bootstrapFromPackageConfig() {
  try {
    const stored = await chrome.storage.local.get(['pairingCode', 'bridgeBootstrapApplied'])
    if (String(stored.pairingCode || '').trim() || stored.bridgeBootstrapApplied === true) {
      return false
    }
    const url = chrome.runtime.getURL('bridge-config.json')
    const res = await fetch(url)
    if (!res.ok) return false
    const raw = await res.json().catch(() => null)
    const parsed = parseBootstrapConfig(raw)
    if (!parsed) return false
    await chrome.storage.local.set({
      pairingCode: parsed.pairingCode,
      ailliumServer: parsed.ailliumServer,
      ...(parsed.ailliumApi ? { ailliumApi: parsed.ailliumApi } : {}),
      ailliumStopped: false,
      bridgeBootstrapApplied: true,
    })
    return true
  } catch {
    return false
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await bootstrapFromPackageConfig()
    const settings = await getHostedSettings()
    if (settings.hosted && !settings.stopped) {
      await ensureRelayConnection().catch(() => scheduleReconnect())
    }
    void chrome.runtime.openOptionsPage()
  })()
  chrome.contextMenus.create({ id: 'aillium-takeover-tab', title: 'Take over this tab from Aillium', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-stop', title: 'Stop Aillium in this browser', contexts: ['action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-resume', title: 'Let Aillium use this browser again', contexts: ['action'] }, () => void chrome.runtime.lastError)
  installMeetingsMenus()
})

// Meetings: record, transcribe on this device, and sync permitted text to Aillium.
installMeetingsCommands()
void restoreMeetingsBadge()

/**
 * Stop: let go of every tab and disconnect, and stay disconnected until the
 * owner turns it back on. Aillium sees the browser go away and falls back.
 */
async function stopAillium() {
  await chrome.storage.local.set({ ailliumStopped: true })
  cancelReconnect()
  for (const tabId of [...tabs.keys()]) {
    await detachTab(tabId, 'stopped_by_user').catch(() => {})
  }
  const ws = relayWs
  relayWs = null
  if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, 'stopped by user')
}

async function resumeAillium() {
  await chrome.storage.local.set({ ailliumStopped: false })
  cancelReconnect()
  await ensureRelayConnection().catch(() => scheduleReconnect())
}

chrome.contextMenus.onClicked.addListener((info, tab) => void whenReady(async () => {
  if (handleMeetingsMenu(info, tab)) return
  if (info.menuItemId === 'aillium-takeover-tab') {
    if (tab?.id && tabs.has(tab.id)) {
      await detachTab(tab.id, 'user_takeover')
    }
    return
  }
  if (info.menuItemId === 'aillium-stop') await stopAillium()
  if (info.menuItemId === 'aillium-resume') await resumeAillium()
}))

// MV3 keepalive via chrome.alarms — more reliable than setInterval across
// service worker restarts. Checks relay health and refreshes badges.
chrome.alarms.create('relay-keepalive', { periodInMinutes: 0.5 })

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'relay-keepalive') return
  await initPromise

  const settings = await getHostedSettings()
  const stayConnected = settings.hosted && !settings.stopped
  if (tabs.size === 0 && !stayConnected) return

  // Refresh badges (ephemeral in MV3).
  for (const [tabId, tab] of tabs.entries()) {
    if (tab.state === 'connected') {
      setBadge(tabId, relayWs && relayWs.readyState === WebSocket.OPEN ? 'on' : 'connecting')
    }
  }

  // If relay is down and no reconnect is in progress, trigger one.
  if (!relayWs || relayWs.readyState !== WebSocket.OPEN) {
    if (!relayConnectPromise && !reconnectTimer) {
      console.log('Keepalive: WebSocket unhealthy, triggering reconnect')
      await ensureRelayConnection().catch(() => {
        // ensureRelayConnection may throw without triggering onRelayClosed
        // (e.g. preflight fetch fails before WS is created), so ensure
        // reconnect is always scheduled on failure.
        if (!reconnectTimer) {
          scheduleReconnect()
        }
      })
    }
  }
})

// Rehydrate state on service worker startup. Split: rehydration is the gate
// (fast), relay reconnect runs in background (slow, non-blocking).
const initPromise = (async () => {
  await rehydrateState()
  await bootstrapFromPackageConfig()
})()

initPromise.then(async () => {
  const settings = await getHostedSettings()
  if (tabs.size > 0 || (settings.hosted && !settings.stopped)) {
    ensureRelayConnection().then(() => {
      reconnectAttempt = 0
      return reannounceAttachedTabs()
    }).catch(() => {
      scheduleReconnect()
    })
  }
})

// Shared gate: all state-dependent handlers await this before accessing maps.
async function whenReady(fn) {
  await initPromise
  return fn()
}

// Relay check handler for the options page. The service worker has
// host_permissions and bypasses CORS preflight, so the options page
// delegates token-validation requests here.
async function listAttachedTabsSummary() {
  const out = []
  for (const [tabId, entry] of tabs.entries()) {
    if (entry.state !== 'connected') continue
    try {
      const info = await chrome.tabs.get(tabId)
      out.push({
        tabId,
        title: String(info?.title || 'Untitled tab').slice(0, 160),
        url: String(info?.url || '').slice(0, 240),
      })
    } catch {
      out.push({ tabId, title: `Tab ${tabId}`, url: '' })
    }
  }
  return out
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (handleNativeVoiceMessage(msg, sender, sendResponse)) return true
  if (handleMeetingsMessage(msg, sendResponse)) return true
  if (msg?.type === 'ailliumBridgePortalStatus') {
    ;(async () => {
      try {
        await initPromise
        const [settings, attachedTabs, meetings] = await Promise.all([
          getHostedSettings(),
          listAttachedTabsSummary(),
          getMeetingsPortalSummary(),
        ])
        sendResponse({
          installed: true,
          version: chrome.runtime.getManifest().version,
          paired: settings.hosted,
          connected: Boolean(relayWs && relayWs.readyState === WebSocket.OPEN),
          stopped: settings.stopped,
          tabs: attachedTabs.length,
          attachedTabs,
          meetings,
        })
      } catch {
        sendResponse({
          installed: true,
          version: chrome.runtime.getManifest().version,
          paired: false,
          connected: false,
          stopped: false,
          tabs: 0,
          attachedTabs: [],
          meetings: null,
        })
      }
    })()
    return true
  }
  if (msg?.type === 'ailliumBridgePortalControl') {
    ;(async () => {
      try {
        await initPromise
        const senderUrl = sender?.tab?.url || sender?.url || ''
        if (!isAllowedPortalSenderUrl(senderUrl)) {
          sendResponse({ ok: false, error: 'Control from this page is not permitted.' })
          return
        }
        const cmd = String(msg.command || '')
        if (cmd === 'stop') {
          await stopAillium()
          sendResponse({ ok: true, stopped: true })
          return
        }
        if (cmd === 'resume') {
          await resumeAillium()
          sendResponse({
            ok: true,
            stopped: false,
            connected: Boolean(relayWs && relayWs.readyState === WebSocket.OPEN),
          })
          return
        }
        if (cmd === 'detachTab') {
          const tabId = Number(msg.tabId)
          if (!Number.isInteger(tabId) || tabId <= 0) {
            sendResponse({ ok: false, error: 'Invalid tab ID.' })
            return
          }
          await detachTab(tabId, 'portal_takeover')
          sendResponse({ ok: true })
          return
        }
        if (cmd === 'openOptions') {
          await chrome.runtime.openOptionsPage()
          sendResponse({ ok: true })
          return
        }
        if (cmd === 'openMeetings') {
          const section = String(msg.section || '').trim()
          const allowed = new Set(['', 'meetings', 'local', 'settings', 'recording'])
          openMeetingsPage(allowed.has(section) ? section : '')
          sendResponse({ ok: true })
          return
        }
        if (cmd === 'saveMeetingsDefaults') {
          const sanitized = sanitizeMeetingsDefaults(msg.defaults)
          if (!sanitized) {
            sendResponse({ ok: false, error: 'Invalid meeting defaults.' })
            return
          }
          await chrome.storage.local.set(sanitized)
          const meetings = await getMeetingsPortalSummary()
          sendResponse({ ok: true, meetings })
          return
        }
        sendResponse({ ok: false, error: `Unsupported command: ${cmd}` })
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })()
    return true
  }
  if (msg?.type === 'ailliumBridgePortalPair') {
    ;(async () => {
      try {
        await initPromise
        const senderUrl = sender?.tab?.url || sender?.url || ''
        if (!isAllowedPortalSenderUrl(senderUrl)) {
          sendResponse({ ok: false, error: 'Pairing from this page is not permitted.' })
          return
        }
        const parsed = parseBootstrapConfig({
          pairingCode: msg.pairingCode,
          ailliumServer: msg.serverUrl,
          ailliumApi: msg.apiUrl,
        })
        if (!parsed) {
          sendResponse({ ok: false, error: 'Invalid pairing code or Aillium server address.' })
          return
        }
        await chrome.storage.local.set({
          pairingCode: parsed.pairingCode,
          ailliumServer: parsed.ailliumServer,
          ...(parsed.ailliumApi ? { ailliumApi: parsed.ailliumApi } : {}),
          ailliumStopped: false,
          bridgeBootstrapApplied: true,
        })
        const ws = relayWs
        relayWs = null
        if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, 're-paired from portal')
        await resumeAillium()
        sendResponse({
          ok: true,
          connected: Boolean(relayWs && relayWs.readyState === WebSocket.OPEN),
        })
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })()
    return true
  }
  if (msg?.type === 'ailliumStatus') {
    void getHostedSettings().then((settings) =>
      sendResponse({
        hosted: settings.hosted,
        stopped: settings.stopped,
        connected: Boolean(relayWs && relayWs.readyState === WebSocket.OPEN),
        tabs: [...tabs.values()].filter((t) => t.state === 'connected').length,
      }),
    )
    return true
  }
  if (msg?.type === 'ailliumStop' || msg?.type === 'ailliumResume' || msg?.type === 'ailliumReconnect') {
    void whenReady(async () => {
      if (msg.type === 'ailliumStop') await stopAillium()
      else if (msg.type === 'ailliumResume') await resumeAillium()
      else {
        const ws = relayWs
        relayWs = null
        if (ws && ws.readyState === WebSocket.OPEN) ws.close(1000, 'settings changed')
        await resumeAillium()
      }
    }).then(() => sendResponse({ ok: true }), (err) => sendResponse({ ok: false, error: String(err) }))
    return true
  }
  if (msg?.type !== 'relayCheck') return false
  const { url, token } = msg
  const headers = token ? { 'x-openclaw-relay-token': token } : {}
  fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(2000) })
    .then(async (res) => {
      const contentType = String(res.headers.get('content-type') || '')
      let json = null
      if (contentType.includes('application/json')) {
        try {
          json = await res.json()
        } catch {
          json = null
        }
      }
      sendResponse({ status: res.status, ok: res.ok, contentType, json })
    })
    .catch((err) => sendResponse({ status: 0, ok: false, error: String(err) }))
  return true
})
