// Meeting platform adapters: read who is in the call, the platform's own live captions, and whether
// the call is in progress, from the Teams, Google Meet and Zoom web pages.
//
// Classic script (content scripts cannot be modules). It only reads the page; it never clicks, types
// or turns captions on. Selectors prefer ARIA labels and test ids, which change less often than class
// names, and each platform lists several fallbacks. When none match, the adapter reports nothing and
// recording carries on exactly as before.
;(function (root) {
  const text = (el) => (el && typeof el.textContent === 'string' ? el.textContent.replace(/\s+/g, ' ').trim() : '')
  const all = (doc, selectors) => {
    for (const sel of selectors) {
      let found = []
      try {
        found = Array.from(doc.querySelectorAll(sel))
      } catch {
        found = []
      }
      if (found.length) return found
    }
    return []
  }
  const any = (doc, selectors) => all(doc, selectors).length > 0
  const clean = (name) =>
    String(name || '')
      .replace(/\s+/g, ' ')
      .replace(/\((you|me|host|co-host|guest|organi[sz]er|presenter|external|unverified)\)/gi, '')
      .replace(/\b(is presenting|is speaking|muted|unmuted|raised hand)\b.*$/i, '')
      .trim()
      .slice(0, 120)
  const uniq = (names) => {
    const seen = new Set()
    const out = []
    for (const raw of names) {
      const n = clean(raw)
      const k = n.toLowerCase()
      if (!n || n.length < 2 || seen.has(k)) continue
      seen.add(k)
      out.push(n)
    }
    return out.slice(0, 100)
  }

  const PLATFORMS = {
    GOOGLE_MEET: {
      inCall: ['[aria-label="Leave call"]', 'button[jsname="CQylAd"]', '[data-call-ended="false"]'],
      ended: ['[data-call-ended="true"]', '[aria-label="Rejoin"]', '[aria-label="Return to home screen"]'],
      title: ['[data-meeting-title]', '[jsname="NeC6gb"]'],
      participants: ['[role="listitem"][data-participant-id] [jsname="YEtHCd"]', '[data-participant-id] [data-self-name]', '[data-participant-id] .zWGUib', '[role="listitem"][aria-label]'],
      participantAttr: ['data-self-name', 'aria-label'],
      captionBlocks: ['[role="region"][aria-label="Captions"] .nMcdL', '[role="region"][aria-label="Captions"] > div > div', '.a4cQT .nMcdL'],
      captionSpeaker: ['.NWpY1d', '.zs7s8d', '.KcIKyf'],
      captionText: ['.bh44bd', '.ygicle', '.VbkSUe'],
    },
    TEAMS_WEB: {
      inCall: ['#hangup-button', '[data-tid="hangup-main-btn"]', '[data-tid="call-hangup"]', 'button[aria-label="Leave"]', 'button[aria-label^="Leave ("]'],
      ended: ['[data-tid="call-ended-screen"]', '[data-tid="anon-meeting-end-screen"]', '[data-tid="rejoin-button"]'],
      title: ['[data-tid="call-title"]', '[data-tid="meeting-title"]', '[data-tid="calling-header-title"]'],
      participants: ['[data-tid^="participantsInCall-"] [data-tid="roster-item-name"]', '[data-tid^="participantsInCall-"] span[title]', '[data-cid="roster-participant"] [title]', '[role="treeitem"][data-tid^="participantsInCall-"]'],
      participantAttr: ['title', 'aria-label'],
      captionBlocks: ['[data-tid="closed-caption-message"]', '.ui-chat__item [data-tid="closed-caption-text"]', '[data-tid="closed-captions-renderer"] .ui-chat__item'],
      captionSpeaker: ['[data-tid="author"]', '.ui-chat__message__author'],
      captionText: ['[data-tid="closed-caption-text"]', '.ui-chat__message__content'],
    },
    ZOOM_WEB: {
      inCall: ['.footer__leave-btn', 'button[aria-label="Leave"]', '.footer-button__leave', '[aria-label="End"]'],
      ended: ['.meeting-ended', '.zm-modal-body-title', '[class*="meeting-end"]'],
      title: ['.meeting-info-container__topic', '.meeting-title', '[class*="meeting-topic"]'],
      participants: ['.participants-item__display-name', '.participants-li .participants-item__name-section span', '[aria-label$="participant list"] [role="listitem"]'],
      participantAttr: ['aria-label'],
      captionBlocks: ['.live-transcription-subtitle__item', '#live-transcription-subtitle .live-transcription-subtitle__box > div', '.lt-full-transcript__item'],
      captionSpeaker: ['.live-transcription-subtitle__name', '.lt-full-transcript__display-name'],
      captionText: ['.live-transcription-subtitle__text', '.lt-full-transcript__message'],
    },
  }

  function participantNames(doc, p) {
    const names = []
    for (const el of all(doc, p.participants)) {
      let n = text(el)
      if (!n) {
        for (const attr of p.participantAttr) {
          const v = el.getAttribute && el.getAttribute(attr)
          if (v) {
            n = v
            break
          }
        }
      }
      if (n) names.push(n.split('\n')[0])
    }
    return uniq(names)
  }

  function captions(doc, p) {
    const out = []
    for (const block of all(doc, p.captionBlocks).slice(-12)) {
      const sp = all(block, p.captionSpeaker)[0]
      const tx = all(block, p.captionText)
      const words = tx.length ? tx.map(text).join(' ').trim() : text(block).replace(text(sp), '').trim()
      if (!words) continue
      out.push({ speaker: clean(text(sp)) || null, text: words.slice(0, 2000), el: block })
    }
    return out
  }

  /** One reading of the page. `doc` is a Document or any element with querySelectorAll. */
  function snapshot(platform, doc) {
    const p = PLATFORMS[platform]
    if (!p) return null
    const ended = any(doc, p.ended)
    const inCall = !ended && any(doc, p.inCall)
    const titleEl = all(doc, p.title)[0]
    const title = text(titleEl) || (titleEl && titleEl.getAttribute && titleEl.getAttribute('data-meeting-title')) || null
    return {
      platform,
      inCall,
      ended,
      title: title ? title.slice(0, 200) : null,
      participants: inCall ? participantNames(doc, p) : [],
      captions: inCall ? captions(doc, p) : [],
    }
  }

  function platformForHost(host, path) {
    if (host === 'teams.microsoft.com' || host === 'teams.live.com' || host.endsWith('.teams.microsoft.com')) return 'TEAMS_WEB'
    if (host === 'meet.google.com') return 'GOOGLE_MEET'
    if ((host === 'zoom.us' || host.endsWith('.zoom.us') || host === 'app.zoom.us') && (path.includes('/wc/') || path.startsWith('/wc'))) return 'ZOOM_WEB'
    return null
  }

  /**
   * Lifecycle from two readings: 'joined' when the call starts, 'left' when it stops (left, ended or
   * the page moved away), otherwise null.
   */
  function lifecycle(prev, next) {
    const was = Boolean(prev && prev.inCall)
    const is = Boolean(next && next.inCall)
    if (!was && is) return 'joined'
    if (was && !is) return 'left'
    return null
  }

  root.AilliumMeetingAdapters = { PLATFORMS, snapshot, platformForHost, lifecycle, cleanName: clean, uniqueNames: uniq }
})(typeof globalThis !== 'undefined' ? globalThis : this)
