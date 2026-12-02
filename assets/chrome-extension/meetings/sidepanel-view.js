// Pure view model for the meeting side panel, kept apart so it can be tested without Chrome.

const LABEL = { TEAMS_WEB: 'Teams', GOOGLE_MEET: 'Google Meet', ZOOM_WEB: 'Zoom' }

export const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** What the panel shows for a state from `meetings:panel:state`. */
export function view(s, now = Date.now()) {
  const tab = s?.tab || null
  const rec = s?.recording || null
  const recHere = Boolean(rec && s?.meeting && (s.meeting.tabId == null || s.meeting.tabId === s.tabId))
  return {
    platform: tab ? LABEL[tab.platform] || '' : '',
    call: !tab
      ? 'Not a Teams, Meet or Zoom call. You can still record your microphone from Aillium Meetings.'
      : tab.inCall
        ? `In the call${tab.joinedAt ? ` for ${clock(now - tab.joinedAt)}` : ''}.`
        : tab.leftAt
          ? 'The call has ended.'
          : 'Waiting to join the call.',
    canRecord: Boolean(tab?.inCall) && !rec,
    recording: recHere ? { paused: Boolean(rec.paused), elapsed: clock(now - rec.startedAt) } : null,
    elsewhere: Boolean(rec) && !recHere,
    people: tab?.inCall ? tab.participants || [] : [],
    captions: (tab?.captions || []).slice(-30),
  }
}
