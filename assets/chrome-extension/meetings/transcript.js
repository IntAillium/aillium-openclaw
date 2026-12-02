// Pure helpers for assembling a meeting transcript from separately recorded channels.

export function speakerFor(channel) {
  // Anonymous labels. The microphone is this device; the tab carries everyone else until speakers are named.
  return channel === 'TAB' ? 'Speaker 2' : 'Speaker 1'
}

/**
 * Order both channels by time. When the microphone picked up the tab's audio through the speakers,
 * the same words appear in both channels within a second or so: keep the tab copy and drop the echo.
 */
export function mergeChannels(segments) {
  const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
  const tab = segments.filter((s) => s.channel === 'TAB')
  const out = segments.filter((s) => {
    if (s.channel !== 'MIC') return true
    const n = norm(s.text)
    return !tab.some((t) => Math.abs(t.startMs - s.startMs) < 1500 && n.length > 8 && norm(t.text) === n)
  })
  out.sort((a, b) => a.startMs - b.startMs || a.channel.localeCompare(b.channel))
  // Mark overlapping speech across channels so reviewers know both were talking.
  for (let i = 1; i < out.length; i++) {
    if (out[i].channel !== out[i - 1].channel && out[i].startMs < out[i - 1].endMs) {
      for (const s of [out[i], out[i - 1]]) s.flags = [...new Set([...(s.flags || []), 'OVERLAP'])]
    }
  }
  return out
}

/**
 * Put real names on the anonymous channel labels, using what the meeting page showed while recording:
 * `timeline` is a list of { atMs, speaking: [names] } (who the platform showed as speaking from atMs on).
 * The microphone is this person. A tab segment gets a name only when one other person was shown as
 * speaking for most of it; otherwise it keeps its anonymous label rather than guess.
 */
export function nameSpeakers(segments, { timeline = [], selfName = null } = {}) {
  const points = [...timeline].filter((p) => Number.isFinite(p?.atMs)).sort((a, b) => a.atMs - b.atMs)
  const others = (names) => (names || []).filter((n) => n && n !== selfName && n !== 'You')
  return segments.map((s) => {
    if (s.channel === 'MIC') return selfName ? { ...s, speaker: selfName } : s
    if (s.channel !== 'TAB' || !points.length) return s
    const span = Math.max(1, s.endMs - s.startMs)
    const time = new Map()
    for (let i = 0; i < points.length; i++) {
      const from = Math.max(points[i].atMs, s.startMs)
      const to = Math.min(i + 1 < points.length ? points[i + 1].atMs : Infinity, s.endMs)
      if (to <= from) continue
      const who = others(points[i].speaking)
      if (who.length === 1) time.set(who[0], (time.get(who[0]) || 0) + (to - from))
    }
    let best = null
    for (const [name, ms] of time) if (!best || ms > best[1]) best = [name, ms]
    return best && best[1] / span >= 0.5 ? { ...s, speaker: best[0] } : s
  })
}
