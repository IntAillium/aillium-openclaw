// Side panel beside a Teams, Meet or Zoom tab: whether the call is on, recording controls, markers,
// who is in the call and the platform's live captions, as reported by meetings/adapters/content.js.

import { view } from './sidepanel-view.js'

const $ = (id) => document.getElementById(id)

let tabId = null
let state = null
let ticker = null

const send = (msg) =>
  new Promise((resolve, reject) =>
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message))
      if (!res?.ok) return reject(new Error(res?.error || 'No response'))
      resolve(res)
    }),
  )

function showError(err) {
  const el = $('error')
  el.textContent = err ? String(err.message || err) : ''
  el.hidden = !err
}

function render() {
  const v = view(state ? { ...state, tabId } : null)
  $('platform').textContent = v.platform
  $('call-state').textContent = v.call
  $('record').hidden = !v.canRecord
  $('stop').hidden = !v.recording
  $('pause').hidden = !v.recording || v.recording.paused
  $('resume').hidden = !v.recording || !v.recording.paused
  $('marker-row').hidden = !v.recording
  const rs = $('rec-state')
  rs.replaceChildren()
  if (v.recording) {
    const dot = document.createElement('span')
    dot.className = 'rec-dot'
    rs.append(dot, `${v.recording.paused ? 'Paused' : 'Recording'} · ${v.recording.elapsed}`)
  } else if (v.elsewhere) {
    rs.textContent = 'Another meeting is being recorded.'
  }
  const ul = $('people')
  ul.replaceChildren(...v.people.map((n) => Object.assign(document.createElement('li'), { textContent: n })))
  $('people-count').textContent = v.people.length ? `(${v.people.length})` : ''
  $('people-empty').hidden = v.people.length > 0
  const box = $('captions')
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 8
  box.replaceChildren(
    ...v.captions.map((c) => {
      const p = document.createElement('p')
      if (c.speaker) p.append(Object.assign(document.createElement('b'), { textContent: `${c.speaker}: ` }))
      p.append(c.text)
      return p
    }),
  )
  if (atBottom) box.scrollTop = box.scrollHeight
  $('captions-empty').hidden = v.captions.length > 0
}

async function refresh() {
  if (tabId == null) return
  try {
    state = await send({ type: 'meetings:panel:state', tabId })
    render()
  } catch (err) {
    showError(err)
  }
}

async function follow() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  tabId = tab?.id ?? null
  state = null
  render()
  await refresh()
}

$('record').addEventListener('click', async () => {
  showError(null)
  try {
    // Ask for the tab's audio inside this click; Chrome refuses it later.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })
    await send({ type: 'meetings:panel:start', tabId, streamId })
  } catch (err) {
    showError(new Error(`${err.message || err}. If Chrome refuses, press Alt+Shift+M on the meeting tab.`))
  }
  void refresh()
})
$('stop').addEventListener('click', () => send({ type: 'meetings:stopRecording' }).catch(showError).finally(refresh))
$('pause').addEventListener('click', () => send({ type: 'meetings:page:pause' }).catch(showError).finally(refresh))
$('resume').addEventListener('click', () => send({ type: 'meetings:page:resume' }).catch(showError).finally(refresh))
for (const b of document.querySelectorAll('[data-marker]')) {
  b.addEventListener('click', () =>
    send({ type: 'meetings:page:marker', kind: b.dataset.marker })
      .then(() => {
        $('rec-state').append(` · ${b.textContent} marked`)
      })
      .catch(showError),
  )
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'meetings:panel:update' && msg.tabId === tabId) void refresh()
})
chrome.tabs.onActivated.addListener(() => void follow())
chrome.tabs.onUpdated.addListener((id, info) => {
  if (id === tabId && info.status === 'complete') void refresh()
})

ticker = setInterval(render, 1000)
addEventListener('pagehide', () => clearInterval(ticker))
void follow()
