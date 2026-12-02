// Runs on Teams, Google Meet and Zoom web pages. Reads the page with platforms.js about once a second
// and tells the service worker when the call starts or stops, who is in it, and what the platform's
// own captions say (only when the person has turned captions on in the meeting). Reads only.
;(function () {
  const A = globalThis.AilliumMeetingAdapters
  if (!A || globalThis.__ailliumMeetingAdapter) return
  globalThis.__ailliumMeetingAdapter = true

  const platform = A.platformForHost(location.hostname, location.pathname)
  if (!platform) return

  let prev = null
  let lastParticipants = ''
  let seq = 0
  const ids = new WeakMap() // caption element -> stable id
  const sentText = new Map() // id -> last text sent
  let dirty = true
  let stopped = false

  const send = (msg) => {
    try {
      chrome.runtime.sendMessage({ type: 'meetings:adapter', platform, ...msg }, () => void chrome.runtime.lastError)
    } catch {
      // The extension was reloaded; this page's script is orphaned.
      stopped = true
    }
  }

  function tick() {
    if (stopped) return
    dirty = false
    const snap = A.snapshot(platform, document)
    if (!snap) return
    const change = A.lifecycle(prev, snap)
    if (change) send({ kind: 'lifecycle', event: change, title: snap.title || document.title, url: location.href, at: Date.now() })
    if (snap.inCall) {
      const key = snap.participants.join('\u0001')
      if (key !== lastParticipants) {
        lastParticipants = key
        send({ kind: 'participants', participants: snap.participants, at: Date.now() })
      }
      for (const c of snap.captions) {
        let id = ids.get(c.el)
        if (!id) {
          id = `${platform[0]}${Date.now().toString(36)}-${seq++}`
          ids.set(c.el, id)
        }
        if (sentText.get(id) === c.text) continue
        sentText.set(id, c.text)
        if (sentText.size > 400) sentText.delete(sentText.keys().next().value)
        send({ kind: 'caption', id, speaker: c.speaker, text: c.text, at: Date.now() })
      }
    } else if (prev && prev.inCall) {
      lastParticipants = ''
    }
    prev = { inCall: snap.inCall }
  }

  // Captions change many times a second; batch DOM changes and read at most every 700 ms.
  const observer = new MutationObserver(() => {
    dirty = true
  })
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
  const timer = setInterval(() => {
    if (dirty) tick()
  }, 700)
  // Some leave screens change nothing the observer sees; check anyway every few seconds.
  const slow = setInterval(tick, 4000)
  addEventListener('pagehide', () => {
    if (prev && prev.inCall) send({ kind: 'lifecycle', event: 'left', title: document.title, url: location.href, at: Date.now() })
    observer.disconnect()
    clearInterval(timer)
    clearInterval(slow)
  })
  tick()
})()
