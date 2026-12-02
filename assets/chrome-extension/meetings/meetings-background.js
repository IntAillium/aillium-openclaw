// Meetings in the service worker: menus, the keyboard shortcut, and starting the offscreen recorder.
// Starting from a page menu or the shortcut counts as the person invoking the extension on that tab,
// which is what Chrome requires before it hands over the tab's audio.

import * as store from './store.js'
import { platformFor } from './api.js'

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
  const adapterTitle = tab ? (await tabMeeting(tab.id))?.title : null
  const title = overrides.title || adapterTitle || (tab?.title ? tab.title.replace(/\s*[|–-]\s*(Microsoft Teams|Google Meet|Zoom).*$/i, '').slice(0, 200) : 'In-person meeting')
  // The meeting page's adapter may already know the call's title and who this person is.
  const seen = tab ? await tabMeeting(tab.id) : null
  await store.put('meetings', {
    id: meetingId,
    tabId: tab?.id ?? null,
    selfName: seen?.selfName || null,
    participants: seen?.participants || [],
    speakerTimeline: [],
    title: title || 'Meeting',
    platform: tab ? platformFor(tab.url || '') : 'MICROPHONE',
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
  if (tab) streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })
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

function openMeetingsPage(hash = '') {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`meetings/meetings.html${hash}`) })
}

export function installMeetingsMenus() {
  chrome.contextMenus.create({ id: 'aillium-meeting-record', title: 'Record this meeting with Aillium', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meeting-stop', title: 'Stop recording the meeting', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meetings-panel', title: 'Open the Aillium meeting panel', contexts: ['page', 'action'] }, () => void chrome.runtime.lastError)
  chrome.contextMenus.create({ id: 'aillium-meetings-open', title: 'Open Aillium Meetings', contexts: ['action'] }, () => void chrome.runtime.lastError)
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
  if (info.menuItemId === 'aillium-meetings-panel') {
    if (!openSidePanel(tab)) openMeetingsPage()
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

// ---------- Platform adapters (Meet, Teams, Zoom) and the side panel ----------

const tabKey = (tabId) => `meetingTab:${tabId}`

/** What the adapter last reported for a tab: platform, in call or not, participants, who is speaking. */
export async function tabMeeting(tabId) {
  if (tabId == null) return null
  const got = await chrome.storage.session.get(tabKey(tabId))
  return got[tabKey(tabId)] || null
}

async function recordingFor(tabId) {
  const state = await toOffscreen('meetings:state').catch(() => ({ recording: null }))
  if (!state.recording) return null
  const m = await store.get('meetings', state.recording.meetingId)
  return m && m.tabId === tabId ? { meeting: m, startedAt: state.recording.startedAt } : null
}

/** A snapshot from the content script on a meeting page. */
async function onAdapter(snapshot, at, tab) {
  if (!tab?.id || !snapshot?.platform) return
  const prev = await tabMeeting(tab.id)
  const next = { ...snapshot, tabId: tab.id, url: tab.url, updatedAt: at }
  await chrome.storage.session.set({ [tabKey(tab.id)]: next })
  // Offer the side panel on meeting tabs.
  void chrome.sidePanel?.setOptions({ tabId: tab.id, path: 'meetings/sidepanel.html', enabled: true }).catch(() => {})

  const rec = await recordingFor(tab.id)
  if (rec) {
    const atMs = Math.max(0, at - rec.startedAt)
    const speakingChanged = JSON.stringify(prev?.speaking || []) !== JSON.stringify(snapshot.speaking || [])
    await store.updateMeeting(rec.meeting.id, (m) => {
      if (snapshot.selfName) m.selfName = snapshot.selfName
      m.participants = [...new Set([...(m.participants || []), ...(snapshot.participants || [])])].slice(0, 300)
      if (speakingChanged) m.speakerTimeline = [...(m.speakerTimeline || []), { atMs, speaking: snapshot.speaking || [] }].slice(-20000)
      if (snapshot.title && (!m.title || m.title === 'Meeting')) m.title = snapshot.title
    })
    // The call ended or the page went away: stop, so nothing after the meeting is recorded.
    if (snapshot.state === 'ENDED' && prev?.state === 'IN_CALL') {
      await stopRecording().catch(() => {})
      await store.updateMeeting(rec.meeting.id, (m) => {
        m.stoppedBy = snapshot.reason === 'page_closed' ? 'MEETING_TAB_CLOSED' : 'MEETING_ENDED'
      }).catch(() => {})
    }
  }
  // A call just started and nothing is recording: a gentle badge on that tab, never an automatic start.
  if (snapshot.state === 'IN_CALL' && prev?.state !== 'IN_CALL' && !rec) {
    void chrome.action.setBadgeText({ tabId: tab.id, text: 'REC?' })
    void chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#475467' })
  }
  if (snapshot.state !== 'IN_CALL' && prev?.state === 'IN_CALL') void chrome.action.setBadgeText({ tabId: tab.id, text: '' })
}

export function installMeetingsTabWatch() {
  chrome.tabs.onRemoved.addListener((tabId) => {
    void (async () => {
      const rec = await recordingFor(tabId)
      if (rec) {
        await stopRecording().catch(() => {})
        await store.updateMeeting(rec.meeting.id, (m) => {
          m.stoppedBy = 'MEETING_TAB_CLOSED'
        }).catch(() => {})
      }
      await chrome.storage.session.remove(tabKey(tabId))
    })()
  })
}

/** Opens the side panel for a tab. Must be called straight from a user action (menu, shortcut, click). */
export function openSidePanel(tab) {
  if (!tab?.id || !chrome.sidePanel?.open) return false
  void chrome.sidePanel.setOptions({ tabId: tab.id, path: 'meetings/sidepanel.html', enabled: true })
  chrome.sidePanel.open({ tabId: tab.id }).catch((err) => console.warn('Aillium side panel:', err))
  return true
}

/** Messages from the Meetings page. */
export function handleMeetingsMessage(msg, sendResponse, sender) {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith('meetings:') || msg.target === 'offscreen') return false
  if (msg.type === 'meetings:adapter') {
    // From a content script: the sender's tab is the meeting tab. Nothing to answer.
    onAdapter(msg.snapshot, Number(msg.at) || Date.now(), sender?.tab).catch((err) => console.warn('Aillium Meetings adapter:', err))
    return false
  }
  // Only extension pages may control recording; content scripts can only report.
  if (sender?.tab && !String(sender.url || '').startsWith(chrome.runtime.getURL(''))) return false
  const run = async () => {
    if (msg.type === 'meetings:panel:tab') {
      const tab = msg.tabId ? await chrome.tabs.get(msg.tabId).catch(() => null) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]
      const state = await toOffscreen('meetings:state').catch(() => ({ recording: null }))
      return { tab: tab ? { id: tab.id, title: tab.title, url: tab.url } : null, meeting: tab ? await tabMeeting(tab.id) : null, recording: state.recording }
    }
    if (msg.type === 'meetings:panel:recordTab') {
      const tab = await chrome.tabs.get(msg.tabId)
      const r = await startRecording(tab, msg.options || {})
      void chrome.action.setBadgeText({ tabId: tab.id, text: '' })
      setRecordingBadge(true)
      return r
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
