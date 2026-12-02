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
