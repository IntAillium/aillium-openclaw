// Aillium Core calls for Meetings, authenticated with the Chrome pairing code from Settings.
// Sends meeting metadata, markers and finished transcript text. Never audio.

export { settings }
export const DEFAULT_API = 'https://api.aillium.cloud'
export const TRANSCRIPT_CONTRACT = 'aillium.meeting-transcript/1'

async function settings(keys) {
  // Offscreen documents only have chrome.runtime, so they ask the service worker.
  if (chrome.storage?.local) return chrome.storage.local.get(keys)
  const res = await chrome.runtime.sendMessage({ type: 'meetings:bg:settings', keys })
  return res?.settings || {}
}

export async function connection() {
  const s = await settings(['pairingCode', 'ailliumApi'])
  const pairingCode = String(s.pairingCode || '').trim()
  const api = String(s.ailliumApi || '').trim() || DEFAULT_API
  return { paired: Boolean(pairingCode), pairingCode, api }
}

export function validApi(value) {
  const url = new URL(String(value || DEFAULT_API))
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('The Aillium API address must start with https://')
  return url.origin
}

async function call(method, path, body, { signal, redirect } = {}) {
  const { paired, pairingCode, api } = await connection()
  if (!paired) throw Object.assign(new Error('Pair this Chrome with Aillium in the extension options first.'), { offline: false, unpaired: true })
  let res
  try {
    res = await fetch(`${validApi(api)}/meetings/device/chrome${path}`, {
      method,
      signal,
      redirect,
      headers: { Authorization: `AilliumChrome ${pairingCode}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (err) {
    throw Object.assign(new Error('Aillium is not reachable. Your meeting is safe on this device and will sync later.'), { offline: true, cause: err })
  }
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  if (!res.ok) {
    const message = (json && (Array.isArray(json.message) ? json.message.join(', ') : json.message)) || `Aillium returned ${res.status}`
    throw Object.assign(new Error(message), { status: res.status, offline: res.status >= 500 || res.status === 429 })
  }
  return json
}

export const context = (options) => call('GET', '/context', undefined, options)
export const vocabulary = () => call('GET', '/vocabulary')
export const upsertMeeting = (body) => call('POST', '/meetings', body)
export const uploadTranscript = (id, body) => call('POST', `/meetings/${encodeURIComponent(id)}/transcripts`, body)
export const addMarker = (id, body) => call('POST', `/meetings/${encodeURIComponent(id)}/markers`, body)
export const analyse = (id) => call('POST', `/meetings/${encodeURIComponent(id)}/analyse`)

export function platformFor(url) {
  let host = ''
  let path = ''
  try {
    const u = new URL(url)
    host = u.hostname
    path = u.pathname
  } catch {
    return 'MICROPHONE'
  }
  if (host === 'teams.microsoft.com' || host === 'teams.live.com' || host.endsWith('.teams.microsoft.com')) return 'TEAMS_WEB'
  if (host === 'meet.google.com') return 'GOOGLE_MEET'
  if ((host === 'zoom.us' || host.endsWith('.zoom.us')) && path.includes('/wc/')) return 'ZOOM_WEB'
  if (host.endsWith('larksuite.com') || host.endsWith('feishu.cn') || host.endsWith('larkoffice.com')) return 'LARK_WEB'
  return 'GENERIC_BROWSER'
}
