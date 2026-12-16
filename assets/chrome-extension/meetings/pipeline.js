// Meeting pipeline inside the offscreen document: local transcription (live and refined passes),
// merging channels into one transcript, and syncing permitted text to Aillium.

import * as ort from '../vendor/onnxruntime-web/ort.wasm.min.mjs'
import { LocalWhisper, LocalVad, transcribeChannel, SAMPLE_RATE } from './local-asr.js'
import * as models from './models.js'
import * as store from './store.js'
import * as api from './api.js'
import { mergeChannels, speakerFor } from './transcript.js'

ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/onnxruntime-web/')
// Threads need cross-origin isolation (set in manifest.json); fall back to one thread without it.
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1

const loaded = new Map()
async function whisper(id) {
  if (loaded.has(id)) return loaded.get(id)
  const name = id.replace(/^whisper-/, '')
  const p = (async () =>
    LocalWhisper.create(ort, {
      encoder: await models.fileBytes(id, `${name}-encoder.int8.onnx`),
      decoder: await models.fileBytes(id, `${name}-decoder.int8.onnx`),
      tokens: new TextDecoder().decode(await models.fileBytes(id, `${name}-tokens.txt`)),
    }))()
  loaded.set(id, p)
  p.catch(() => loaded.delete(id))
  return p
}
async function vad() {
  const rec = (await models.installed()).find((m) => m.role === 'vad')
  if (!rec) return null
  if (!loaded.has('vad')) loaded.set('vad', (async () => LocalVad.create(ort, await models.fileBytes(rec.id, '.onnx')))())
  return loaded.get('vad')
}

// One short, user-requested microphone clip. Never call catalogue(), sync or vocabulary here.
export async function transcribeNativeVoice(samples, allowedAsr) {
  const permits = new Set(Array.isArray(allowedAsr) ? allowedAsr : [])
  const available = (await models.installed()).filter((item) => item.role === 'asr'
    && item.id.startsWith('whisper-') && permits.has(item.id)).sort((a, b) => a.bytes - b.bytes)
  if (!available.length) throw Error('Install a workspace-permitted Hear model in Aillium Bridge first.')
  const engine = await whisper(available[0].id)
  const segments = await transcribeChannel(engine, samples, { language: 'en', channel: 'MIC', vad: await vad().catch(() => null) })
  return segments.map((segment) => segment.text).join(' ').trim()
}

/** Release models (memory pressure, or the person changed profile). */
export function unloadModels() {
  loaded.clear()
}

export async function catalogue() {
  const cached = await store.setting('catalogue', null)
  try {
    const ctx = await api.context()
    await store.setSetting('catalogue', ctx.models)
    await store.setSetting('serverPrivacy', ctx.privacyMode)
    await store.setSetting('account', { user: ctx.user, organisation: ctx.organisation })
    void vocabularyTerms(true).catch(() => {})
    return ctx.models
  } catch (err) {
    if (cached) return cached
    throw err
  }
}

export async function vocabularyTerms(forceRefresh = false) {
  const cached = await store.setting('vocabularyCache', null)
  if (!forceRefresh && cached?.terms && Date.now() - (cached.fetchedAt || 0) < 30 * 60 * 1000) {
    return cached.terms
  }
  try {
    const res = await api.vocabulary()
    const terms = Array.isArray(res?.terms) ? res.terms : []
    await store.setSetting('vocabularyCache', { terms, fetchedAt: Date.now() })
    return terms
  } catch {
    return cached?.terms || []
  }
}

/** Choose installed models for this device and the meeting's profile. */
export async function plan(profile = 'AUTOMATIC') {
  const cat = await store.setting('catalogue', null)
  const have = new Set((await models.installed()).map((m) => m.id))
  if (!cat) return { live: null, deferred: null, reason: 'Open Local Intelligence once while online to load the model catalogue.' }
  const entries = cat.models.filter((e) => have.has(e.id))
  const choice = models.chooseModel(entries, await models.deviceCapabilities(), profile, cat.maxProfile)
  if (!choice.deferred) choice.reason = have.size ? choice.reason : 'No speech model is installed yet. Recording still works; install a model in Local Intelligence to transcribe.'
  return choice
}

// ---------- Live pass ----------

/**
 * Live transcription while recording: audio is buffered per channel, and each finished speech region
 * (followed by silence) is transcribed with the live model. Results are a draft (MACHINE_LIVE).
 */
export class LivePass {
  constructor(meetingId, modelId, language) {
    this.meetingId = meetingId
    this.modelId = modelId
    this.language = language
    this.buffers = new Map() // channel -> { samples: Float32Array[], startMs, count }
    this.busy = false
    this.stopped = false
    this.counter = 0
  }

  push(channel, startMs, block) {
    if (this.stopped) return
    let b = this.buffers.get(channel)
    if (!b) {
      b = { parts: [], startMs, length: 0 }
      this.buffers.set(channel, b)
    }
    b.parts.push(block)
    b.length += block.length
    void this.tick()
  }

  async tick(final = false) {
    if (this.busy) return
    this.busy = true
    try {
      const w = await whisper(this.modelId)
      const v = await vad()
      const vocab = await vocabularyTerms()
      for (const [channel, b] of this.buffers) {
        const seconds = b.length / SAMPLE_RATE
        if (!final && seconds < 8) continue
        const audio = new Float32Array(b.length)
        let o = 0
        for (const p of b.parts) {
          audio.set(p, o)
          o += p.length
        }
        // Keep the last 2 s (it may hold the start of an unfinished sentence) unless finishing.
        const keep = final ? 0 : Math.min(audio.length, 2 * SAMPLE_RATE)
        const take = audio.subarray(0, audio.length - keep)
        const segs = await transcribeChannel(w, take, { channel, speaker: speakerFor(channel), vad: v, language: this.language, vocabulary: vocab, idPrefix: `l${channel[0]}${this.counter++}-` })
        const shifted = segs.map((s) => ({ ...s, startMs: s.startMs + b.startMs, endMs: s.endMs + b.startMs }))
        b.parts = keep ? [audio.slice(audio.length - keep)] : []
        b.startMs += Math.round((take.length / SAMPLE_RATE) * 1000)
        b.length = keep
        if (shifted.length) {
          await store.updateMeeting(this.meetingId, (m) => {
            m.live = { model: this.modelId, segments: [...(m.live?.segments || []), ...shifted] }
          })
        }
      }
    } catch (err) {
      await store.updateMeeting(this.meetingId, (m) => {
        m.liveError = String(err?.message || err)
      }).catch(() => {})
      this.stopped = true
    } finally {
      this.busy = false
    }
  }

  async finish() {
    if (this.stopped) return
    while (this.busy) await new Promise((r) => setTimeout(r, 200))
    await this.tick(true)
    this.stopped = true
  }
}


// ---------- Refinement pass ----------

const jobs = new Map()

export function cancelTranscription(meetingId) {
  jobs.get(meetingId)?.abort()
}

/** Full local transcription after the meeting with the most accurate permitted installed model. */
export async function refine(meetingId, { modelId } = {}) {
  if (jobs.has(meetingId)) return
  const ctl = new AbortController()
  jobs.set(meetingId, ctl)
  try {
    const meeting = await store.get('meetings', meetingId)
    const choice = modelId ? { deferred: { id: modelId } } : await plan(meeting.profile || 'AUTOMATIC')
    if (!choice.deferred) throw new Error(choice.reason || 'No speech model installed')
    const id = choice.deferred.id
    await store.updateMeeting(meetingId, (m) => {
      m.status = 'TRANSCRIBING'
      m.progress = { done: 0, total: 1, model: id }
      delete m.transcribeError
    })
    const w = await whisper(id)
    const v = await vad()
    const vocab = await vocabularyTerms()
    const channels = await store.audioChannels(meetingId)
    const all = []
    for (const channel of channels) {
      const audio = await store.channelAudio(meetingId, channel)
      if (!audio) continue
      const segs = await transcribeChannel(w, audio, {
        channel,
        speaker: speakerFor(channel),
        vad: v,
        language: meeting.language || 'en',
        vocabulary: vocab,
        idPrefix: `r${channel[0]}`,
        signal: ctl.signal,
        onProgress: (p) => void store.updateMeeting(meetingId, (m) => {
          m.progress = { ...p, channel, model: id }
        }).catch(() => {}),
      })
      all.push(...segs)
    }
    const segments = mergeChannels(all)
    await store.updateMeeting(meetingId, (m) => {
      m.refined = { model: id, segments, finishedAt: new Date().toISOString() }
      m.status = 'TRANSCRIBED'
      delete m.progress
    })
    await sync(meetingId).catch(() => {})
  } catch (err) {
    await store.updateMeeting(meetingId, (m) => {
      m.status = m.refined ? 'TRANSCRIBED' : 'RECORDED_LOCALLY'
      m.transcribeError = String(err?.message || err)
      delete m.progress
    }).catch(() => {})
  } finally {
    jobs.delete(meetingId)
  }
}

// ---------- Sync ----------

function upsertBody(m) {
  return {
    clientMeetingId: m.id,
    title: m.title,
    privacyMode: m.privacyMode,
    platform: m.platform,
    captureSource: 'CHROME',
    captureDeviceLabel: 'Chrome',
    status: m.status === 'RECORDING' ? 'RECORDING' : m.refined || m.live ? 'TRANSCRIBED' : m.interrupted ? 'INTERRUPTED' : 'RECORDED_LOCALLY',
    language: m.language || 'en',
    startedAt: m.startedAt,
    ...(m.endedAt ? { endedAt: m.endedAt } : {}),
    recording: { deviceKind: 'CHROME', deviceLabel: 'Chrome', available: !m.audioDeleted, durationMs: m.durationMs || 0 },
    interruptions: (m.interruptions || []).slice(0, 200),
  }
}

/**
 * Send what the privacy mode allows. Private meetings send metadata only; standard and restricted send
 * the transcript text (the server redacts restricted text before any model sees it). Never audio.
 */
export async function sync(meetingId) {
  const m = await store.get('meetings', meetingId)
  if (!m || m.deletedAt) return null
  try {
    const remote = await api.upsertMeeting(upsertBody(m))
    const remoteId = remote.id || remote.meeting?.id
    // The business policy can make a meeting stricter than the one chosen here; adopt it before sending text.
    const privacyMode = remote.privacyMode || m.privacyMode
    const patch = { remoteId, privacyMode, syncedAt: new Date().toISOString(), syncError: null, awaitingSync: false }
    if (privacyMode !== 'PRIVATE') {
      const versions = [
        ['live', 'MACHINE_LIVE'],
        ['refined', 'MACHINE_REFINED'],
      ]
      for (const [field, kind] of versions) {
        const t = m[field]
        if (!t?.segments?.length || m.uploaded?.[field]) continue
        await api.uploadTranscript(remoteId, { contract: api.TRANSCRIPT_CONTRACT, kind, engine: 'onnxruntime-web', model: t.model, language: m.language || 'en', segments: t.segments.slice(0, 6000) })
        patch.uploaded = { ...(m.uploaded || {}), ...(patch.uploaded || {}), [field]: true }
      }
      for (const mk of m.markers || []) {
        if (mk.synced) continue
        await api.addMarker(remoteId, { clientMarkerId: mk.id, atMs: mk.atMs, kind: mk.kind, ...(mk.text ? { text: mk.text } : {}) })
        mk.synced = true
      }
      patch.markers = m.markers
    }
    return store.updateMeeting(meetingId, (x) => Object.assign(x, patch))
  } catch (err) {
    await store.updateMeeting(meetingId, (x) => {
      x.syncError = err.message
      x.awaitingSync = Boolean(err.offline || err.unpaired)
    })
    throw err
  }
}

export async function requestAnalysis(meetingId) {
  const m = await sync(meetingId)
  if (!m?.remoteId) throw new Error('Sync the meeting first')
  if (m.privacyMode === 'PRIVATE') throw new Error('Private meetings are never sent to a cloud model.')
  const res = await api.analyse(m.remoteId)
  await store.updateMeeting(meetingId, (x) => {
    x.analysisRequestedAt = new Date().toISOString()
  })
  return res
}

/** Optional local retention: delete meeting audio older than the chosen number of days. Transcripts stay. */
export async function enforceLocalRetention() {
  const { meetingsRetainDays } = await api.settings(['meetingsRetainDays'])
  if (!meetingsRetainDays) return
  const cutoff = Date.now() - meetingsRetainDays * 86400000
  for (const m of await store.listMeetings()) {
    if (m.audioDeleted || m.status === 'RECORDING' || m.status === 'TRANSCRIBING') continue
    if (new Date(m.endedAt || m.startedAt).getTime() < cutoff) {
      await store.deleteAudio(m.id)
      await store.updateMeeting(m.id, (x) => {
        x.audioDeleted = true
      })
      await sync(m.id).catch(() => {})
    }
  }
}

/** Retry anything that could not sync earlier (called on a timer and when the network returns). */
export async function syncPending() {
  for (const m of await store.listMeetings()) {
    if (m.status === 'RECORDING') continue
    const needs = !m.remoteId || m.awaitingSync || (m.privacyMode !== 'PRIVATE' && ((m.refined && !m.uploaded?.refined) || (m.live && !m.uploaded?.live)))
    if (needs) await sync(m.id).catch(() => {})
  }
}

/** Measure this device: real-time factor of the smallest installed Whisper model on recorded or test audio. */
export async function measureDevice() {
  const have = (await models.installed()).filter((m) => m.role === 'asr').sort((a, b) => a.bytes - b.bytes)
  if (!have.length) throw new Error('Install a speech model first')
  const w = await whisper(have[0].id)
  const meetings = await store.listMeetings()
  let audio = null
  for (const m of meetings) {
    const ch = await store.audioChannels(m.id)
    if (ch.length) {
      const a = await store.channelAudio(m.id, ch[0])
      if (a && a.length > 10 * SAMPLE_RATE) {
        audio = a.subarray(0, 20 * SAMPLE_RATE)
        break
      }
    }
  }
  const synthetic = !audio
  if (!audio) {
    // No recording yet: low-level noise. Whisper's encoder cost is the same for any 30 s window, so this
    // measures the dominant cost, but decoding real speech adds time; re-measure after a meeting.
    audio = new Float32Array(20 * SAMPLE_RATE).map(() => (Math.random() - 0.5) * 0.02)
  }
  const t0 = performance.now()
  await w.transcribeWindow(audio, { language: 'en' })
  const rtf = (performance.now() - t0) / 1000 / (audio.length / SAMPLE_RATE)
  await store.setSetting('measuredRtf', rtf)
  await store.setSetting('measuredWith', { model: have[0].id, synthetic, at: new Date().toISOString(), threads: ort.env.wasm.numThreads })
  return { rtf, model: have[0].id, synthetic }
}
