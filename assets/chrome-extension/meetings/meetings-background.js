// Meetings in the service worker: menus, the keyboard shortcut, and starting the offscreen recorder.
// Starting from a page menu or the shortcut counts as the person invoking the extension on that tab,
// which is what Chrome requires before it hands over the tab's audio.

import * as store from './store.js'
import { platformFor } from './api.js'
import { handleAdapterMessage, tabState } from './adapter-state.js'

const OFFSCREEN = 'meetings/offscreen.html'

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chrome.runtime.getURL(OFFSCREEN)] })
  if (contexts.length) return
  await chrome.offscreen.createDocument({ url: OFFSCREEN, reasons: ['USER_MEDIA', 'WORKERS'], justification: 'Record meeting audio and transcribe it on this device.' })
}

export async function toOffscreen(type, payload = {}) {
  await ensureOffscreen()
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type, ...payload })
  if (!res?.ok) throw new Error(res?.error || 'The recorder did not respond')
  return res
}

async function defaults() {
  const s = await chrome.storage.local.get(['meetingsPrivacy', 'meetingsProfile', 'meetingsMic', 'meetingsLanguage'])
  const server = await store.setting('serverPrivacy', null)
  const rank = { STANDARD: 0, RESTRICTED: 1, PRIVATE: 2 }
  let privacy = s.meetingsPrivacy || 'STANDARD'
  if (server && rank[server] > rank[privacy]) privacy = server
  return { privacy, profile: s.meetingsProfile || 'AUTOMATIC', mic: s.meetingsMic !== false, language: s.meetingsLanguage || 'en' }
}

function setRecordingBadge(on) {
  void chrome.action.setBadgeText({ text: on ? 'REC' : '' })
  if (on) void chrome.action.setBadgeBackgroundColor({ color: '#B42318' })
}

/** Start recording. With a tab: its audio plus the microphone. Without: the microphone only (in person). */
export async function startRecording(tab, overrides = {}) {
  const state = await toOffscreen('meetings:state')
  if (state.recording) throw new Error('A meeting is already being recorded')
  const d = { ...(await defaults()), ...overrides }
  const meetingId = store.uuid()
  const title = overrides.title || (tab?.title ? tab.title.replace(/\s*[|–-]\s*(Microsoft Teams|Google Meet|Zoom).*$/i, '').slice(0, 200) : 'In-person meeting')
  await store.put('meetings', {
    id: meetingId,
    title: title || 'Meeting',
    platform: tab ? platformFor(tab.url || '') : 'MICROPHONE',
    // The tab whose Teams, Meet or Zoom page reports participants, captions and the end of the call.
    tabId: tab?.id ?? null,
    privacyMode: d.privacy,
    profile: d.profile,
    language: d.language,
    // STARTING until the recorder confirms; crash recovery only touches RECORDING meetings.
    status: 'STARTING',
    startedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    markers: [],
    interruptions: [],
  })
  let streamId = null
  // The side panel gets the stream id itself, inside the click that asked for it.
  if (tab) streamId = overrides.streamId || (await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }))
  try {
    await toOffscreen('meetings:start', { meetingId, streamId, useMic: d.mic, title })
  } catch (err) {
    await store.updateMeeting(meetingId, (m) => {
      m.status = 'FAILED'
      m.startError = String(err?.message || err)
    })
    throw err
  }
  setRecordingBadge(true)
  return { meetingId }
}

export async function stopRecording() {
  await toOffscreen('meetings:stop')
  setRecordingBadge(false)
}

export function openMeetingsPage(hash = '') {
  const normalized = hash && !String(hash).startsWith('#') ? `#${hash}` : String(hash || '')
  void chrome.tabs.create({ url: chrome.runtime.getURL(`meetings/meetings.html${normalized}`) })
}

export async function getMeetingsPortalSummary() {
  try {
    const [stored, installedModels, meetings, measuredRtf, serverPrivacy] = await Promise.all([
      chrome.storage.local.get(['meetingsPrivacy', 'meetingsProfile', 'meetingsMic', 'meetingsLanguage', 'meetingsRetainDays']),
      store.all('models').catch(() => []),
      store.listMeetings().catch(() => []),
      store.setting('measuredRtf', null).catch(() => null),
      store.setting('serverPrivacy', null).catch(() => null),
    ])
    const activeRow = meetings.find((m) => m.status === 'RECORDING')
    let recording = Boolean(activeRow)
    if (activeRow) {
      const contexts = await chrome.runtime
        .getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chrome.runtime.getURL(OFFSCREEN)] })
        .catch(() => [])
      if (contexts.length) {
        const s = await toOffscreen('meetings:state').catch(() => null)
        recording = Boolean(s?.recording)
      }
    }
    const pendingSyncCount = meetings.filter(
      (m) =>
        m.status !== 'RECORDING' &&
        (!m.remoteId ||
          m.awaitingSync ||
          (m.privacyMode !== 'PRIVATE' && ((m.refined && !m.uploaded?.refined) || (m.live && !m.uploaded?.live)))),
    ).length
    return {
      recording,
      recordingTitle: activeRow?.title || null,
      installedModels: installedModels.map((m) => ({
        id: m.id,
        role: m.role,
        profile: m.profile || null,
        bytes: m.bytes || 0,
      })),
      vadInstalled: installedModels.some((m) => m.role === 'vad'),
      asrInstalled: installedModels.some((m) => m.role === 'asr'),
      measuredRtf: typeof measuredRtf === 'number' ? measuredRtf : null,
      localMeetingsCount: meetings.length,
      pendingSyncCount,
      serverPrivacy: serverPrivacy || null,
      defaults: {
        privacy: stored.meetingsPrivacy || 'STANDARD',
        profile: stored.meetingsProfile || 'AUTOMATIC',
        language: stored.meetingsLanguage || 'en',
        mic: stored.meetingsMic !== false,
        retainDays: typeof stored.meetingsRetainDays === 'number' ? stored.meetingsRetainDays : null,
      },
    }
  } catch {
    return null
  }
}

export function installMeetingsMenus() {
  chrome.contextMenus.create({ id: 'aillium-meeting-record', title: 'Record this meeting with Aillium', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meeting-stop', title: 'Stop recording the meeting', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meetings-open', title: 'Open Aillium Meetings', contexts: ['action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meeting-panel', title: 'Open the Aillium meeting panel', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
}

async function notifyError(err) {
  const message = String(err?.message || err)
  console.warn('Aillium Meetings:', message)
  void chrome.action.setBadgeText({ text: '!' })
  void chrome.action.setBadgeBackgroundColor({ color: '#B54708' })
  await store.setSetting('lastError', { message, at: new Date().toISOString() })
  openMeetingsPage('#error')
}

/** Returns true when the menu item belonged to Meetings. */
export function handleMeetingsMenu(info, tab) {
  if (info.menuItemId === 'aillium-meeting-record') {
    startRecording(tab).then(() => openMeetingsPage('#recording'), notifyError)
    return true
  }
  if (info.menuItemId === 'aillium-meeting-stop') {
    stopRecording().catch(notifyError)
    return true
  }
  if (info.menuItemId === 'aillium-meeting-panel') {
    // Must run inside the click: Chrome only opens a side panel in response to a user action.
    if (tab?.id != null && chrome.sidePanel?.open) chrome.sidePanel.open({ tabId: tab.id }).catch(notifyError)
    else openMeetingsPage()
    return true
  }
  if (info.menuItemId === 'aillium-meetings-open') {
    openMeetingsPage()
    return true
  }
  return false
}

export function installMeetingsCommands() {
  chrome.commands?.onCommand.addListener((command, tab) => {
    if (command !== 'toggle-meeting-recording') return
    void toOffscreen('meetings:state').then((s) => (s.recording ? stopRecording() : startRecording(tab)).catch(notifyError))
  })
}

/** Messages from the Meetings page. */
export function handleMeetingsMessage(msg, sendResponse, sender) {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith('meetings:') || msg.target === 'offscreen') return false
  // Reports from Teams, Meet and Zoom pages; panel updates are broadcasts for the side panel.
  if (msg.type === 'meetings:adapter') return handleAdapterMessage(msg, sender, { stop: stopRecording })
  if (msg.type === 'meetings:panel:update') return false
  const run = async () => {
    if (msg.type === 'meetings:panel:state') {
      const [tab, recorder, rows] = await Promise.all([
        tabState(msg.tabId),
        toOffscreen('meetings:state').catch(() => ({})),
        store.listMeetings().catch(() => []),
      ])
      const current = recorder.recording ? rows.find((m) => m.id === recorder.recording.meetingId) || null : null
      return {
        tab,
        recording: recorder.recording || null,
        meeting: current && { id: current.id, title: current.title, tabId: current.tabId ?? null, startedAt: current.startedAt, markers: (current.markers || []).length, privacyMode: current.privacyMode },
      }
    }
    if (msg.type === 'meetings:panel:start') {
      const tab = await chrome.tabs.get(msg.tabId)
      return startRecording(tab, { streamId: msg.streamId || undefined })
    }
    if (msg.type === 'meetings:bg:settings') {
      const allowed = ['pairingCode', 'ailliumApi', 'meetingsRetainDays'].filter((k) => (msg.keys || []).includes(k))
      return { settings: await chrome.storage.local.get(allowed) }
    }
    if (msg.type === 'meetings:startMic') return startRecording(null, msg.options || {})
    if (msg.type === 'meetings:stopRecording') return stopRecording()
    // Everything else goes to the offscreen document, which owns audio and models.
    const { type, ...rest } = msg
    return toOffscreen(type.replace('meetings:page:', 'meetings:'), rest)
  }
  run().then((r) => sendResponse({ ok: true, ...(r || {}) }), (err) => sendResponse({ ok: false, error: String(err?.message || err) }))
  return true
}

export async function restoreMeetingsBadge() {
  const rows = await store.listMeetings().catch(() => [])
  const recording = rows.find((m) => m.status === 'RECORDING')
  if (recording) {
    // The service worker restarted; the offscreen document decides whether the recording survived.
    const s = await toOffscreen('meetings:state').catch(() => ({}))
    setRecordingBadge(Boolean(s.recording))
  }
}
