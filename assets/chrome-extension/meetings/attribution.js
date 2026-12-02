// Name the people in a tab recording using the meeting platform's own captions.
//
// Local transcription only knows "Speaker 1" (this microphone) and "Speaker 2" (everyone in the tab).
// When the person has captions on in Teams, Meet or Zoom, the platform shows who said each line. We
// match each tab segment to the captions shown around the same time with the most words in common,
// and use that caption's speaker. Nothing is guessed from voices; unmatched segments keep their label.

const words = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1)

/** Share of the segment's words that appear in the caption, 0..1. */
export function overlap(segmentText, captionText) {
  const a = words(segmentText)
  if (!a.length) return 0
  const b = new Set(words(captionText))
  let hit = 0
  for (const w of a) if (b.has(w)) hit++
  return hit / a.length
}

/** Keep the newest text of each caption line, with when it first and last changed. */
export function mergeCaptionEvent(list, ev, max = 3000) {
  const i = list.findIndex((c) => c.id === ev.id)
  if (i >= 0) {
    const c = list[i]
    list[i] = { ...c, text: ev.text, speaker: ev.speaker || c.speaker, lastAt: ev.at }
    return list
  }
  list.push({ id: ev.id, speaker: ev.speaker || null, text: ev.text, firstAt: ev.at, lastAt: ev.at })
  if (list.length > max) list.splice(0, list.length - max)
  return list
}

/**
 * Returns new segments with platform speaker names on tab segments that clearly match a caption.
 * `startedAt` is the recording's start (ms since epoch); segment times are offsets from it.
 */
export function attributeSpeakers(segments, captions, startedAt, { minOverlap = 0.35, beforeMs = 4000, afterMs = 8000 } = {}) {
  const named = (captions || []).filter((c) => c && c.speaker && c.text)
  if (!named.length || !Number.isFinite(startedAt)) return segments
  return segments.map((s) => {
    if (s.channel !== 'TAB') return s
    const from = startedAt + s.startMs - beforeMs
    const to = startedAt + s.endMs + afterMs
    let best = null
    let bestScore = 0
    for (const c of named) {
      if (c.lastAt < from || c.firstAt > to) continue
      const score = overlap(s.text, c.text)
      if (score > bestScore) {
        best = c
        bestScore = score
      }
    }
    if (!best || bestScore < minOverlap) return s
    return { ...s, speaker: best.speaker.slice(0, 60) }
  })
}

/** Participants for Core: names seen in the call, as attendees. */
export function participantsForCore(names) {
  return (names || [])
    .filter((n) => typeof n === 'string' && n.trim())
    .slice(0, 100)
    .map((n) => ({ displayName: n.trim().slice(0, 120), role: 'ATTENDEE' }))
}
