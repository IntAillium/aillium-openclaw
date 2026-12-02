// Meeting platform adapters. Runs as a content script on Google Meet, Microsoft Teams and Zoom's web client.
// It reads only what the page already shows the person: whether they are in the call, who is in it,
// and who is speaking. It never reads chat, never clicks anything and never sends caption text anywhere:
// caption blocks are used only for the speaker's name, because the platform puts the name next to the words.
// Pages change their markup often, so every signal has several fallbacks and the result says which matched.

;(function () {
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim()
  const uniq = (xs) => [...new Set(xs.map(clean).filter((x) => x && x.length <= 80))]
  const visible = (el) => Boolean(el) && !(el.closest && el.closest('[aria-hidden="true"]'))
  const any = (root, selectors) => selectors.some((s) => [...root.querySelectorAll(s)].some(visible))
  const texts = (root, selectors) => selectors.flatMap((s) => [...root.querySelectorAll(s)].filter(visible).map((n) => n.getAttribute('data-name') || n.getAttribute('aria-label') || n.textContent))
  const bodyText = (root) => clean(root.body ? root.body.innerText || root.body.textContent : '')
  // Names the platforms use for the person themselves.
  const SELF = /^(you|me|\(you\)|you \(this device\))$/i
  const stripYou = (n) => clean(n.replace(/\s*\((you|me|guest|host|organiser|organizer)\)\s*$/i, '').replace(/,?\s*(presenting|muted|unmuted|host)$/i, ''))

  const PLATFORMS = {
    GOOGLE_MEET: {
      match: (loc) => loc.hostname === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(loc.pathname),
      inCall: ['button[aria-label*="Leave call" i]', '[data-call-ended="false"]'],
      lobby: ['button[jsname="Qx7uuf"]', '[data-is-prejoin="true"]'],
      lobbyText: /\b(ask to join|join now|ready to join\?)\b/i,
      endedText: /\b(you left the meeting|you've left the meeting|the call has ended|you've been removed from the meeting)\b/i,
      participants: ['[data-participant-id] [data-self-name]', '[role="list"][aria-label*="articipants" i] [role="listitem"][aria-label]', '[data-participant-id][data-name]'],
      speaking: ['[data-participant-id][data-speaking="true"] [data-self-name]', '[data-participant-id].is-speaking [data-self-name]'],
      captionSpeakers: ['[role="region"][aria-label*="aption" i] [data-speaker-name]', '[role="region"][aria-label*="aption" i] .caption-speaker'],
      selfName: ['[data-self-name][data-is-self="true"]'],
      title: (doc) => clean(doc.querySelector('[data-meeting-title]')?.getAttribute('data-meeting-title') || ''),
    },
    TEAMS_WEB: {
      match: (loc) => loc.hostname === 'teams.microsoft.com' || loc.hostname === 'teams.live.com' || loc.hostname.endsWith('.teams.microsoft.com'),
      inCall: ['#hangup-button', 'button[data-tid="hangup-main-btn"]', 'button[data-tid="call-hangup"]', 'button[aria-label^="Leave" i]'],
      lobby: ['button[data-tid="prejoin-join-button"]', '[data-tid="prejoin-screen"]'],
      lobbyText: /\b(join now|someone in the meeting should let you in soon)\b/i,
      endedText: /\b(you left the meeting|call ended|the meeting has ended|you've been removed from this meeting)\b/i,
      participants: ['[data-tid^="participantsInCall-"] [data-tid="roster-participant-name"]', '[role="treeitem"][data-tid^="participantsInCall-"][aria-label]', '[data-cid="roster-participant"] [data-tid="roster-participant-name"]'],
      speaking: ['[data-tid="voice-level-stream-outline"][data-is-speaking="true"] [data-tid="participant-name"]', '[data-is-speaking="true"] [data-tid="participant-name"]'],
      captionSpeakers: ['[data-tid="closed-caption-v2-window-wrapper"] [data-tid="author"]', '[data-tid="closed-captions-renderer"] [data-tid="author"]'],
      selfName: ['[data-tid="me-control-display-name"]'],
      title: (doc) => clean(doc.querySelector('[data-tid="call-title"], [data-tid="meeting-title"]')?.textContent || ''),
    },
    ZOOM_WEB: {
      match: (loc) => (loc.hostname === 'zoom.us' || loc.hostname.endsWith('.zoom.us') || loc.hostname === 'app.zoom.us') && loc.pathname.includes('/wc/'),
      inCall: ['.footer__leave-btn', 'button[aria-label="Leave"]', 'button.footer__leave-btn-container'],
      lobby: ['.preview-join-button', '#preview-audio-control-button'],
      lobbyText: /\b(please wait, the meeting host will let you in soon|waiting for the host to start)\b/i,
      endedText: /\b(this meeting has been ended by host|you have been removed from this meeting|meeting has ended)\b/i,
      participants: ['.participants-item__display-name', '.participants-li .participants-item__name-section [title]'],
      speaking: ['.speaker-active-container__video-frame .video-avatar__avatar-name', '.video-avatar__avatar--active .video-avatar__avatar-name', '.speaker-bar-container__video-frame--active .video-avatar__avatar-name'],
      captionSpeakers: ['.live-transcription-subtitle__item [data-speaker-name]'],
      selfName: ['.participants-item__display-name[data-self="true"]'],
      title: (doc) => clean(doc.querySelector('.meeting-info-container__topic, [data-meeting-topic]')?.textContent || ''),
    },
  }

  function platformOf(loc) {
    for (const [id, p] of Object.entries(PLATFORMS)) if (p.match(loc)) return id
    return null
  }

  /** What the page shows now. Pure apart from reading the DOM, so it can be checked against saved pages. */
  function detect(doc, loc) {
    const id = platformOf(loc)
    if (!id) return null
    const p = PLATFORMS[id]
    const text = bodyText(doc)
    let state = 'UNKNOWN'
    if (any(doc, p.inCall)) state = 'IN_CALL'
    else if (p.endedText.test(text)) state = 'ENDED'
    else if (any(doc, p.lobby) || p.lobbyText.test(text)) state = 'LOBBY'
    const selfName = uniq(texts(doc, p.selfName)).map(stripYou)[0] || null
    // Everyone else in the call; this person is reported separately as selfName.
    const participants = uniq(texts(doc, p.participants).map(stripYou)).filter((n) => !SELF.test(n) && n !== selfName)
    // Speaking: a speaking indicator if the platform shows one, else the most recent caption author.
    let speaking = uniq(texts(doc, p.speaking).map(stripYou))
    let speakingFrom = 'indicator'
    if (!speaking.length) {
      const authors = uniq(texts(doc, p.captionSpeakers).map(stripYou))
      speaking = authors.length ? [authors[authors.length - 1]] : []
      speakingFrom = 'captions'
    }
    speaking = speaking.map((n) => (SELF.test(n) ? selfName || 'You' : n))
    return {
      platform: id,
      state,
      title: p.title(doc) || null,
      selfName,
      participants: participants.slice(0, 200),
      speaking: speaking.slice(0, 4),
      speakingFrom: speaking.length ? speakingFrom : null,
    }
  }

  globalThis.AilliumMeetingAdapters = { detect, platformOf }

  // Running as a content script: report changes to the extension, at most every second.
  if (typeof chrome === 'undefined' || !chrome.runtime?.id || !platformOf(location)) return
  let last = ''
  let lastSentAt = 0
  const report = () => {
    let snap
    try {
      snap = detect(document, location)
    } catch {
      return
    }
    if (!snap) return
    const key = JSON.stringify(snap)
    const now = Date.now()
    // Send on change, and at least every 15 s so the extension knows the tab is alive.
    if (key === last && now - lastSentAt < 15000) return
    last = key
    lastSentAt = now
    try {
      chrome.runtime.sendMessage({ type: 'meetings:adapter', snapshot: snap, at: now }).catch(() => {})
    } catch {
      /* the extension was reloaded; this script is orphaned */
    }
  }
  setInterval(report, 1000)
  window.addEventListener('pagehide', () => {
    try {
      chrome.runtime.sendMessage({ type: 'meetings:adapter', snapshot: { ...(detect(document, location) || {}), state: 'ENDED', reason: 'page_closed' }, at: Date.now() }).catch(() => {})
    } catch {
      /* ignore */
    }
  })
  report()
})()
