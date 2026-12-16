import { isAllowedPortalSenderUrl } from '../background-utils.js'
import { toOffscreen } from './meetings-background.js'
import { DEFAULT_API } from './api.js'
import { localVoiceModes } from './voice-modes.js'

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const recent = new Map()
let active = false

export function checkedVoiceMessage(msg, sender, extensionId) {
  if (sender?.id !== extensionId || !Number.isInteger(sender?.tab?.id)
    || sender.frameId !== 0 || !isAllowedPortalSenderUrl(sender.url)) throw Error('This page cannot use meeting voice.')
  const { origin, protocol, port } = new URL(sender.url)
  if (origin !== sender.origin || (protocol === 'https:' && port)
    || (protocol === 'http:' && !['3001', '5173'].includes(port))) throw Error('This page cannot use meeting voice.')
  if (msg.operation === 'probe') return { operation: 'probe', origin }
  if (!['hear', 'talk'].includes(msg.operation) || !UUID.test(msg.meetingId ?? '')
    || typeof msg.grant !== 'string' || msg.grant.length < 60 || msg.grant.length > 1600
    || !/^[\w-]+\.[\w-]{43}$/.test(msg.grant)) throw Error('Invalid meeting voice request.')
  const checkOnly = msg.checkOnly === true
  if (!checkOnly && msg.operation === 'hear' && (typeof msg.audio !== 'string' || msg.audio.length < 32 || msg.audio.length > 270000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(msg.audio))) {
    throw Error('The microphone clip was invalid or too long.')
  }
  if (!checkOnly && msg.operation === 'talk' && (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 400)) throw Error('Read up to 400 characters at a time.')
  return {
    origin, meetingId: msg.meetingId, grant: msg.grant, operation: msg.operation, checkOnly,
    ...(checkOnly ? {} : msg.operation === 'hear' ? { audio: msg.audio } : { text: msg.text.trim() }),
  }
}

async function verify(payload, expected) {
  const config = await chrome.storage.local.get(['pairingCode', 'ailliumApi', 'ailliumStopped'])
  const pairingCode = config.pairingCode?.trim()
  if (!pairingCode || config.ailliumStopped) throw Error('Connect the paired Aillium Bridge first.')
  // Do not send a pairing code to a user-supplied server. Loopback is allowed only
  // when the originating room is also loopback (disposable test configuration).
  const url = new URL(config.ailliumApi || DEFAULT_API)
  const isLocal = payload.origin.startsWith('http:') && url.protocol === 'http:'
    && ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.origin !== DEFAULT_API && !isLocal || url.username || url.password) throw Error('This Bridge API address cannot be used for voice.')
  if (expected && (expected.url !== url.origin || expected.pairingCode !== pairingCode)) throw Error('Bridge pairing changed during the request.')
  // This POST carries ONLY the grant, operation and room identifiers. It never
  // receives raw audio, the speech input text, model results or decoded samples.
  const res = await fetch(url.origin + '/meetings/device/chrome/native-voice/verify', {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', Authorization: 'AilliumChrome ' + pairingCode },
    body: JSON.stringify({ grant: payload.grant, origin: payload.origin, operation: payload.operation, meetingId: payload.meetingId }),
  }).catch(() => null)
  if (!res?.ok) throw Error('Verify that Bridge is paired to this AilliumOS account and Illium is still in the meeting.')
  const body = await res.json()
  if (body.ok !== true) throw Error('Could not verify meeting voice.')
  const asr = Array.isArray(body.allowedAsr) ? body.allowedAsr.filter((id) => typeof id === 'string' && /^whisper-[\w.-]{1,50}$/.test(id)).slice(0, 12) : []
  return { url: url.origin, pairingCode, asr }
}

async function nativeVoice(msg, sender) {
  const payload = checkedVoiceMessage(msg, sender, chrome.runtime.id)
  if (payload.operation === 'probe') {
    const values = await chrome.storage.local.get(['pairingCode', 'ailliumStopped'])
    // Only booleans leave Bridge: which modes are ready, never model files or paths.
    const modes = await localVoiceModes().catch(() => ({ light: false }))
    return { capable: true, paired: Boolean(values.pairingCode) && !values.ailliumStopped, voiceModes: { light: modes.light } }
  }
  if (active) throw Error('Bridge is already processing a voice request.')
  const now = Date.now()
  for (const [id, time] of recent) if (time + 105_000 <= now) recent.delete(id)
  if (recent.has(payload.grant) || recent.size >= 12) throw Error('Start a fresh voice request in a moment.')
  active = true
  try {
    const verified = await verify(payload)
    if (payload.checkOnly) return { authorised: true }
    recent.set(payload.grant, now)
    const output = await toOffscreen('meetings:nativeVoice', {
      operation: payload.operation, audio: payload.audio, text: payload.text, allowedAsr: verified.asr,
    }, true)
    await verify(payload, verified)
    // Recheck that the original tab is still on the trusted site.
    const tab = await chrome.tabs.get(sender.tab.id)
    if (!tab.url || new URL(tab.url).origin !== payload.origin) throw Error('The meeting page closed.')
    return payload.operation === 'hear' ? { text: output.text } : { audio: output.audio }
  } finally {
    active = false
  }
}

export function handleNativeVoiceMessage(msg, sender, sendResponse) {
  if (msg?.type !== 'ailliumBridgeNativeVoice' || msg.target) return false
  nativeVoice(msg, sender).then(
    (data) => sendResponse({ ok: true, ...data }),
    (error) => sendResponse({ ok: false, error: String(error?.message || 'Bridge voice could not finish.') }),
  )
  return true
}
