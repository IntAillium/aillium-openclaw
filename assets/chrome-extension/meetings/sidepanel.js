// The meeting side panel: follows the active tab, shows what the meeting page reports (in the call,
// who is there, who is speaking), and records the call with names on the transcript.
import * as store from './store.js'
import { nameSpeakers } from './transcript.js'

const $ = (id) => document.getElementById(id)
const PLATFORM = { GOOGLE_MEET: 'Google Meet', TEAMS_WEB: 'Microsoft Teams', ZOOM_WEB: 'Zoom', LARK_WEB: 'Lark' }
const STATE = { IN_CALL: 'In the call', LOBBY: 'Waiting to join', ENDED: 'Call ended', UNKNOWN: 'Meeting page' }

const send = async (type, payload = {}) => {
  const res = await chrome.runtime.sendMessage({ type, ...payload })
  if (!res?.ok) throw new Error(res?.error || 'No response')
  return res
}
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c))
  return n
}
const clock = (ms) => {
  const s = Math.floor(ms / 1000)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}
function banner(text) {
  $('banner').hidden = !text
  $('banner').textContent = text || ''
}

let current = { tab: null, meeting: null, recording: null }
// Opened as a normal page (for example from the Meetings page), ?tab= pins it to one tab.
const pinnedTab = Number(new URLSearchParams(location.search).get('tab')) || null

async function render() {
  try {
    current = await send('meetings:panel:tab', pinnedTab ? { tabId: pinnedTab } : {})
  } catch (err) {
    banner(err.message)
    return
  }
  const { tab, meeting, recording } = current
  const recordingHere = recording && (await store.get('meetings', recording.meetingId))?.tabId === tab?.id
  $('platform').textContent = meeting ? PLATFORM[meeting.platform] || meeting.platform : ''
  $('call-state').textContent = recordingHere ? 'Recording' : meeting ? STATE[meeting.state] || '' : ''
  $('call-state').className = `sp-chip${recordingHere ? ' live' : meeting?.state === 'IN_CALL' ? ' incall' : ''}`
  $('call-title').textContent = meeting ? meeting.title || tab?.title || 'Meeting' : 'No meeting in this tab'
  $('call-hint').textContent = !meeting
    ? 'Open a Google Meet, Microsoft Teams or Zoom web meeting. This panel follows the tab you are on.'
    : meeting.state === 'LOBBY'
      ? 'You are not in the call yet. Recording can start once you join.'
      : meeting.state === 'ENDED'
        ? 'This call has ended. If it was recorded, Aillium stopped the recording when the call ended.'
        : recordingHere
          ? 'Recording this tab and your microphone. It stops on its own when the call ends or the tab closes.'
          : 'Nothing is recorded until you press Record. Tell the people in the call before you do.'

  const controls = $('controls')
  controls.replaceChildren()
  if (recordingHere) {
    controls.append(
      el('button', { onclick: () => send(recording.paused ? 'meetings:page:resume' : 'meetings:page:pause').then(render, (e) => banner(e.message)) }, recording.paused ? 'Resume' : 'Pause'),
      el('button', { onclick: () => send('meetings:page:marker', { kind: 'DECISION' }).then(() => banner('Marked a decision.'), (e) => banner(e.message)) }, 'Mark decision'),
      el('button', { onclick: () => send('meetings:page:marker', { kind: 'ACTION' }).then(() => banner('Marked an action.'), (e) => banner(e.message)) }, 'Mark action'),
      el('button', { class: 'primary', onclick: () => send('meetings:stopRecording').then(render, (e) => banner(e.message)) }, 'Stop'),
    )
  } else if (meeting && tab && !recording) {
    controls.append(el('button', {
      class: 'primary',
      disabled: meeting.state !== 'IN_CALL',
      onclick: () => send('meetings:panel:recordTab', { tabId: tab.id }).then(() => { banner(''); return render() }, (e) => banner(/invoked|activeTab|permission/i.test(e.message)
        ? 'Chrome needs you to start from the meeting tab: right-click the page and choose Record this meeting with Aillium.'
        : e.message)),
    }, 'Record this call'))
  } else if (recording && !recordingHere) {
    controls.append(el('p', { class: 'hint' }, 'Another meeting is being recorded. Stop it first.'))
  }

  // People and who is speaking, as the meeting page shows them.
  const people = meeting?.participants || []
  $('people').hidden = !meeting || meeting.state !== 'IN_CALL'
  $('people-count').textContent = people.length ? `(${people.length + (meeting?.selfName ? 1 : 0)})` : ''
  $('speaking').textContent = meeting?.speaking?.length ? `Speaking: ${meeting.speaking.join(', ')}` : people.length ? '' : 'Open the people list in the meeting so Aillium can see who is there.'
  $('people-list').replaceChildren(...[meeting?.selfName ? `${meeting.selfName} (you)` : null, ...people].filter(Boolean).map((n) => el('li', { class: meeting.speaking?.includes(n.replace(/ \(you\)$/, '')) ? 'speaking' : '' }, n)))

  // Live transcript of the recording in this tab.
  $('live').hidden = !recordingHere
  if (recordingHere) {
    const m = await store.get('meetings', recording.meetingId)
    const segs = nameSpeakers(m?.live?.segments || [], { timeline: m?.speakerTimeline, selfName: m?.selfName }).slice(-60)
    const box = $('segments')
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 20
    box.replaceChildren(...(segs.length
      ? segs.map((s) => el('div', { class: 'seg' }, el('span', { class: 't' }, clock(s.startMs)), el('span', { class: 's' }, s.speaker), el('span', { class: 'x' }, s.text)))
      : [el('p', { class: 'hint' }, m?.liveError ? `Live transcription stopped: ${m.liveError}` : 'Words appear here a few seconds after they are spoken.')]))
    if (atEnd) box.scrollTop = box.scrollHeight
  }
}

chrome.tabs.onActivated.addListener(() => void render())
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.status === 'complete' || info.title) void render() })
chrome.storage.session.onChanged?.addListener(() => void render())
store.onChange(() => void render())
setInterval(() => void render(), 4000)
void render()
