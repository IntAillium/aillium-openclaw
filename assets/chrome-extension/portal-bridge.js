// Lightweight content script that lets Aillium Portal detect Aillium Bridge,
// pair it on user action without exposing the pairing code, and manage live
// browser control and local meeting preferences.

const CHANNEL = 'aillium-bridge-portal'

function postToPage(payload) {
  window.postMessage(
    {
      channel: CHANNEL,
      direction: 'ext-to-page',
      ...payload,
    },
    window.location.origin,
  )
}

async function forwardAction(requestId, message) {
  try {
    const res = await chrome.runtime.sendMessage(message)
    if (res && res.ok === false) {
      postToPage({
        requestId,
        ok: false,
        error: res.error || 'Aillium Bridge could not complete this request.',
      })
      return
    }
    postToPage({
      requestId,
      ok: true,
      data: res,
    })
  } catch (err) {
    postToPage({
      requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function handlePageMessage(event) {
  if (event.source !== window || event.origin !== location.origin) return
  const msg = event.data
  if (!msg || msg.channel !== CHANNEL || msg.direction !== 'page-to-ext') return

  const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined
  const action = msg.action

  if (action === 'nativeVoice') {
    if (!requestId || requestId.length > 64) return
    await forwardAction(requestId, { type: 'ailliumBridgeNativeVoice',
      operation: msg.operation, meetingId: msg.meetingId, grant: msg.grant,
      audio: msg.audio, text: msg.text, checkOnly: msg.checkOnly === true,
    })
    return
  }

  if (action === 'ping' || action === 'status') {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ailliumBridgePortalStatus' })
      postToPage({
        requestId,
        ok: true,
        data: res || {
          installed: true,
          version: chrome.runtime.getManifest().version,
          paired: false,
          connected: false,
          stopped: false,
          tabs: 0,
          attachedTabs: [],
        },
      })
    } catch (err) {
      postToPage({
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }

  if (action === 'pair') {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'ailliumBridgePortalPair',
        pairingCode: msg.pairingCode,
        serverUrl: msg.serverUrl,
        apiUrl: msg.apiUrl,
      })
      if (!res?.ok) {
        postToPage({
          requestId,
          ok: false,
          error: res?.error || 'Could not pair Aillium Bridge.',
        })
        return
      }
      postToPage({
        requestId,
        ok: true,
        data: { connected: Boolean(res.connected), paired: true },
      })
    } catch (err) {
      postToPage({
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }

  if (action === 'stop') {
    await forwardAction(requestId, { type: 'ailliumBridgePortalControl', command: 'stop' })
    return
  }

  if (action === 'resume') {
    await forwardAction(requestId, { type: 'ailliumBridgePortalControl', command: 'resume' })
    return
  }

  if (action === 'detachTab') {
    await forwardAction(requestId, {
      type: 'ailliumBridgePortalControl',
      command: 'detachTab',
      tabId: msg.tabId,
    })
    return
  }

  if (action === 'openOptions') {
    await forwardAction(requestId, { type: 'ailliumBridgePortalControl', command: 'openOptions' })
    return
  }

  if (action === 'openMeetings') {
    await forwardAction(requestId, {
      type: 'ailliumBridgePortalControl',
      command: 'openMeetings',
      section: msg.section,
    })
    return
  }

  if (action === 'saveMeetingsDefaults') {
    await forwardAction(requestId, {
      type: 'ailliumBridgePortalControl',
      command: 'saveMeetingsDefaults',
      defaults: msg.defaults,
    })
  }
}

window.addEventListener('message', (event) => {
  void handlePageMessage(event)
})

postToPage({
  event: 'ready',
  version: chrome.runtime.getManifest().version,
})
