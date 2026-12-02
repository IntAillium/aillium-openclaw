// Service-worker side of the platform adapters: what each meeting tab reports, kept per tab, and
// copied onto the meeting being recorded from that tab. Ends the recording when the call ends.

import * as store from './store.js'
import { mergeCaptionEvent } from './attribution.js'

const KEY = 'meetingTabs'
const tabs = new Map() // tabId -> { platform, inCall, title, participants, captions, joinedAt, leftAt, url }
let loaded = false

async function load() {
  if (loaded) return
  loaded = true
  try {
    const saved = (await chrome.storage.session.get(KEY))[KEY] || {}
    for (const [id, v] of Object.entries(saved)) tabs.set(Number(id), v)
  } catch {
    // Session storage unavailable; start empty.
  }
}

let saveTimer = null
function save() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const out = {}
    for (const [id, v] of tabs) out[id] = { ...v, captions: v.captions.slice(-60) }
    void chrome.storage.session?.set({ [KEY]: out }).catch(() => {})
  }, 1000)
}

function broadcast(tabId) {
  chrome.runtime.sendMessage({ type: 'meetings:panel:update', tabId }, () => void chrome.runtime.lastError)
}

/** The meeting currently recording this tab, if any. */
async function recordingFor(tabId) {
  const rows = await store.listMeetings().catch(() => [])
  return rows.find((m) => (m.status === 'RECORDING' || m.status === 'STARTING') && m.tabId === tabId) || null
}

export async function tabState(tabId) {
  await load()
  return tabs.get(tabId) || null
}

export function forgetTab(tabId) {
  if (tabs.delete(tabId)) save()
}

/**
 * Handles `meetings:adapter` messages from content scripts. `stop` ends the current recording;
 * it is passed in so this module does not import the recorder.
 */
export function handleAdapterMessage(msg, sender, { stop } = {}) {
  if (msg?.type !== 'meetings:adapter' || !sender?.tab?.id) return false
  const tabId = sender.tab.id
  // One message at a time: a page sends "joined" and "participants" back to back.
  queue = queue.then(() => apply(msg, tabId, stop)).catch((err) => console.warn('Aillium Meetings adapter:', err))
  return false
}

let queue = Promise.resolve()

async function apply(msg, tabId, stop) {
  {
    await load()
    const t = tabs.get(tabId) || { platform: msg.platform, inCall: false, title: null, participants: [], captions: [], joinedAt: null, leftAt: null, url: null }
    t.platform = msg.platform
    if (msg.kind === 'lifecycle') {
      t.inCall = msg.event === 'joined'
      t.title = msg.title || t.title
      t.url = msg.url || t.url
      if (msg.event === 'joined') {
        t.joinedAt = msg.at
        t.leftAt = null
        t.captions = []
        t.participants = []
      } else {
        t.leftAt = msg.at
      }
    } else if (msg.kind === 'participants' && Array.isArray(msg.participants)) {
      t.participants = msg.participants.slice(0, 100)
    } else if (msg.kind === 'caption' && typeof msg.text === 'string') {
      mergeCaptionEvent(t.captions, { id: String(msg.id), speaker: msg.speaker || null, text: msg.text.slice(0, 2000), at: Number(msg.at) || Date.now() }, 400)
    }
    tabs.set(tabId, t)
    save()
    broadcast(tabId)

    const rec = await recordingFor(tabId)
    if (!rec) return
    if (msg.kind === 'participants') {
      await store.updateMeeting(rec.id, (m) => {
        const seen = new Set((m.participants || []).map((n) => n.toLowerCase()))
        m.participants = [...(m.participants || [])]
        for (const n of t.participants) if (!seen.has(n.toLowerCase())) m.participants.push(n)
        m.participants = m.participants.slice(0, 100)
      })
    } else if (msg.kind === 'caption') {
      await store.updateMeeting(rec.id, (m) => {
        m.platformCaptions = mergeCaptionEvent(m.platformCaptions || [], { id: String(msg.id), speaker: msg.speaker || null, text: msg.text.slice(0, 2000), at: Number(msg.at) || Date.now() })
      })
    } else if (msg.kind === 'lifecycle' && msg.event === 'left' && stop) {
      const s = await chrome.storage.local.get('meetingsAutoStop')
      if (s.meetingsAutoStop !== false) {
        await store.updateMeeting(rec.id, (m) => {
          m.endedBy = 'call-ended'
        })
        await stop().catch((err) => console.warn('Aillium Meetings: auto-stop failed', err))
      }
    }
  }
}

// A closed tab's meeting state is no longer useful.
chrome.tabs?.onRemoved?.addListener((tabId) => forgetTab(tabId))
