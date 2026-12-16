// Offscreen document: records meeting audio locally and runs local transcription.
// Tab audio and the microphone are kept as separate channels; the tab stays audible to the person.

import * as store from './store.js'
import * as pipeline from './pipeline.js'

import { runNativeVoice } from './native-voice.js'

const CHUNK_SECONDS = 5
let session = null

function toPcm16(f32) {
  const out = new Int16Array(f32.length)
  for (let i = 0; i < f32.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)))
  return out
}

class ChannelWriter {
  constructor(meetingId, channel, live) {
    this.meetingId = meetingId
    this.channel = channel
    this.live = live
    this.seq = 0
    this.pending = []
    this.pendingLen = 0
    this.writtenSamples = 0
    this.offsetMs = 0 // shifted by pauses and interruptions so channels stay aligned to wall time
  }

  push(block) {
    this.pending.push(block)
    this.pendingLen += block.length
    if (this.pendingLen >= CHUNK_SECONDS * 16000) void this.flush()
  }

  async flush() {
    if (!this.pendingLen) return
    const all = new Float32Array(this.pendingLen)
    let o = 0
    for (const p of this.pending) {
      all.set(p, o)
      o += p.length
    }
    this.pending = []
    this.pendingLen = 0
    const startMs = this.offsetMs + Math.round((this.writtenSamples / 16000) * 1000)
    this.writtenSamples += all.length
    await store.appendChunk(this.meetingId, this.channel, this.seq++, startMs, toPcm16(all))
    this.live?.push(this.channel, startMs, all)
  }

  jumpTo(ms) {
    // After a pause, continue at the real elapsed time (the gap becomes silence on read).
    this.offsetMs = ms - Math.round((this.writtenSamples / 16000) * 1000)
  }
}

async function start({ meetingId, streamId, useMic, title }) {
  if (session) throw new Error('A meeting is already being recorded')
  const ctx = new AudioContext({ latencyHint: 'playback' })
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('meetings/capture-worklet.js'))
  const streams = []
  const writers = []
  const meeting = await store.get('meetings', meetingId)
  const choice = await pipeline.plan(meeting.profile || 'AUTOMATIC').catch(() => ({ live: null }))
  const live = choice.live ? new pipeline.LivePass(meetingId, choice.live.id, meeting.language || 'en') : null

  const attach = (stream, channel, audible) => {
    const src = ctx.createMediaStreamSource(stream)
    if (audible) src.connect(ctx.destination) // keep the meeting audible while it is captured
    const node = new AudioWorkletNode(ctx, 'aillium-capture')
    const writer = new ChannelWriter(meetingId, channel, live)
    node.port.onmessage = (e) => {
      if (!session?.paused) writer.push(e.data)
    }
    src.connect(node)
    // The worklet must be pulled by the graph; route it to a muted gain.
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.connect(mute).connect(ctx.destination)
    writers.push({ writer, node, src })
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => void interrupted(`${channel === 'TAB' ? 'Tab audio' : 'Microphone'} stopped`))
    }
  }

  if (streamId) {
    const tab = await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }, video: false })
    streams.push(tab)
    attach(tab, 'TAB', true)
  }
  if (useMic) {
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      streams.push(mic)
      attach(mic, 'MIC', false)
    } catch (err) {
      if (!streamId) throw new Error('Microphone access is needed. Open Aillium Meetings and allow the microphone once.')
      await store.updateMeeting(meetingId, (m) => {
        m.warnings = [...(m.warnings || []), 'Microphone unavailable; recording the tab only.']
      })
    }
  }
  if (!streams.length) throw new Error('Nothing to record')
  session = { meetingId, ctx, streams, writers, live, startedAt: Date.now(), paused: false, pausedAt: null, pausedMs: 0 }
  await store.updateMeeting(meetingId, (m) => {
    m.status = 'RECORDING'
    m.liveModel = choice.live?.id || null
    m.liveReason = choice.live ? null : choice.reason || null
    m.channels = writers.map((w) => w.writer.channel)
  })
  // Periodic flush keeps at most a few seconds of audio in memory if Chrome or the computer crashes.
  session.timer = setInterval(() => {
    for (const { writer } of writers) void writer.flush()
    void store.updateMeeting(meetingId, (m) => {
      m.durationMs = Date.now() - session.startedAt
      m.heartbeatAt = new Date().toISOString()
    }).catch(() => {})
  }, 4000)
  return { ok: true, live: choice.live?.id || null, title }
}

async function interrupted(reason) {
  if (!session) return
  const at = Date.now() - session.startedAt
  await store.updateMeeting(session.meetingId, (m) => {
    m.interruptions = [...(m.interruptions || []), { fromMs: at, toMs: at, reason }]
  }).catch(() => {})
  if (session.streams.every((s) => s.getAudioTracks().every((t) => t.readyState === 'ended'))) await stop()
}

async function pause() {
  if (!session || session.paused) return
  session.paused = true
  session.pausedAt = Date.now()
  for (const { writer } of session.writers) await writer.flush()
  await store.updateMeeting(session.meetingId, (m) => {
    m.paused = true
  })
}

async function resume() {
  if (!session || !session.paused) return
  const fromMs = session.pausedAt - session.startedAt
  const toMs = Date.now() - session.startedAt
  session.paused = false
  for (const { writer } of session.writers) writer.jumpTo(toMs)
  await store.updateMeeting(session.meetingId, (m) => {
    m.paused = false
    m.interruptions = [...(m.interruptions || []), { fromMs, toMs, reason: 'Paused by you' }]
  })
}

async function stop() {
  if (!session) return { ok: true }
  const s = session
  session = null
  clearInterval(s.timer)
  for (const { node } of s.writers) node.port.postMessage('flush')
  await new Promise((r) => setTimeout(r, 300))
  for (const { writer } of s.writers) await writer.flush()
  for (const st of s.streams) for (const t of st.getTracks()) t.stop()
  await s.ctx.close().catch(() => {})
  await store.updateMeeting(s.meetingId, (m) => {
    m.status = 'RECORDED_LOCALLY'
    m.endedAt = new Date().toISOString()
    m.durationMs = Date.now() - s.startedAt
    m.paused = false
  })
  if (s.live) await s.live.finish().catch(() => {})
  await pipeline.sync(s.meetingId).catch(() => {})
  // Refinement runs straight after, with the most accurate permitted model installed.
  void pipeline.refine(s.meetingId)
  return { ok: true }
}

async function marker({ kind = 'IMPORTANT', text }) {
  if (!session) throw new Error('Not recording')
  const atMs = Date.now() - session.startedAt
  await store.updateMeeting(session.meetingId, (m) => {
    m.markers = [...(m.markers || []), { id: store.uuid(), atMs, kind, text: text || null }]
  })
  return { ok: true, atMs }
}

/** Recover meetings that were recording when Chrome or the computer stopped: keep the audio, mark the gap. */
async function recover() {
  for (const m of await store.listMeetings()) {
    if (m.status !== 'RECORDING' || session?.meetingId === m.id) continue
    await store.updateMeeting(m.id, (x) => {
      const at = x.durationMs || 0
      x.status = 'RECORDED_LOCALLY'
      x.interrupted = true
      x.endedAt = x.heartbeatAt || x.startedAt
      x.interruptions = [...(x.interruptions || []), { fromMs: at, toMs: at, reason: 'Recording stopped unexpectedly (Chrome closed or crashed); audio up to here was kept' }]
    })
    void pipeline.refine(m.id)
  }
}

const handlers = {
  'meetings:nativeVoice': runNativeVoice,
  'meetings:start': start,
  'meetings:stop': stop,
  'meetings:pause': pause,
  'meetings:resume': resume,
  'meetings:marker': marker,
  'meetings:state': async () => ({ recording: session ? { meetingId: session.meetingId, paused: session.paused, startedAt: session.startedAt } : null }),
  'meetings:refine': ({ meetingId, modelId }) => {
    void pipeline.refine(meetingId, { modelId })
    return { ok: true }
  },
  'meetings:cancelTranscription': ({ meetingId }) => {
    pipeline.cancelTranscription(meetingId)
    return { ok: true }
  },
  'meetings:sync': ({ meetingId }) => pipeline.sync(meetingId),
  'meetings:analyse': ({ meetingId }) => pipeline.requestAnalysis(meetingId),
  'meetings:measure': () => pipeline.measureDevice(),
  'meetings:unload': () => {
    pipeline.unloadModels()
    return { ok: true }
  },
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || !Object.hasOwn(handlers, msg.type)) return false
  if (msg.type === 'meetings:nativeVoice' && (_sender?.id !== chrome.runtime.id || _sender.tab)) return false
  Promise.resolve()
    .then(() => handlers[msg.type](msg))
    .then((r) => sendResponse({ ok: true, ...(r || {}) }), (err) => sendResponse({ ok: false, error: String(err?.message || err) }))
  return true
})

// Starting a native voice request must not recover or sync earlier recordings.
if (!new URL(location.href).searchParams.has('nativeVoice')) {
  void recover()
  setInterval(() => {
    void pipeline.syncPending()
    void pipeline.enforceLocalRetention()
  }, 5 * 60 * 1000)
  void pipeline.enforceLocalRetention()
  addEventListener('online', () => void pipeline.syncPending())
}
