// Local speech recognition for Aillium Meetings, running entirely on this device.
//
// Uses ONNX Runtime (injected as `ort`) with the sherpa-onnx exports of Whisper and Silero VAD, the same
// files the Aillium model catalogue lists with SHA-256 checksums. Nothing here sends audio anywhere.
// The module is plain ES so the same code runs in the extension (onnxruntime-web, WASM) and in Node
// (onnxruntime-node) for the parity test against the sherpa-onnx reference.

export const SAMPLE_RATE = 16000

/** Read the metadata_props of an ONNX model (top-level protobuf field 14) without a protobuf library. */
export function onnxMetadata(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const td = new TextDecoder()
  const meta = {}
  let i = 0
  const varint = () => {
    let r = 0
    let s = 1
    for (;;) {
      const x = b[i++]
      r += (x & 0x7f) * s
      if (x < 0x80) return r
      s *= 128
    }
  }
  while (i < b.length) {
    const key = varint()
    const field = Math.floor(key / 8)
    const wire = key & 7
    if (wire === 0) varint()
    else if (wire === 1) i += 8
    else if (wire === 5) i += 4
    else if (wire === 2) {
      const len = varint()
      if (field === 14) {
        const end = i + len
        let k = ''
        let v = ''
        while (i < end) {
          const t = varint()
          const l = varint()
          const s = td.decode(b.subarray(i, i + l))
          i += l
          if (t >> 3 === 1) k = s
          else v = s
        }
        meta[k] = v
      } else i += len
    } else break
  }
  return meta
}

// ---------- Whisper log-mel features (matches openai/whisper audio.py) ----------

const N_FFT = 400
const HOP = 160
const N_SAMPLES = 30 * SAMPLE_RATE
const N_FRAMES = 3000

function hzToMel(f) {
  const minLogHz = 1000
  const minLogMel = (3 * minLogHz) / 200
  return f < minLogHz ? (3 * f) / 200 : minLogMel + Math.log(f / minLogHz) / (Math.log(6.4) / 27)
}
function melToHz(m) {
  const minLogHz = 1000
  const minLogMel = (3 * minLogHz) / 200
  return m < minLogMel ? (200 * m) / 3 : minLogHz * Math.exp((Math.log(6.4) / 27) * (m - minLogMel))
}

const filterCache = new Map()
/** librosa.filters.mel(sr=16000, n_fft=400, n_mels, htk=False, norm='slaney') */
export function melFilters(nMels) {
  if (filterCache.has(nMels)) return filterCache.get(nMels)
  const nBins = N_FFT / 2 + 1
  const fft = Array.from({ length: nBins }, (_, k) => (k * SAMPLE_RATE) / N_FFT)
  const lo = hzToMel(0)
  const hi = hzToMel(SAMPLE_RATE / 2)
  const pts = Array.from({ length: nMels + 2 }, (_, i) => melToHz(lo + ((hi - lo) * i) / (nMels + 1)))
  const w = new Float32Array(nMels * nBins)
  for (let m = 0; m < nMels; m++) {
    const enorm = 2 / (pts[m + 2] - pts[m])
    for (let k = 0; k < nBins; k++) {
      const lower = (fft[k] - pts[m]) / (pts[m + 1] - pts[m])
      const upper = (pts[m + 2] - fft[k]) / (pts[m + 2] - pts[m + 1])
      w[m * nBins + k] = Math.max(0, Math.min(lower, upper)) * enorm
    }
  }
  filterCache.set(nMels, w)
  return w
}

let dft = null
function dftTables() {
  if (dft) return dft
  const nBins = N_FFT / 2 + 1
  const cos = new Float32Array(nBins * N_FFT)
  const sin = new Float32Array(nBins * N_FFT)
  for (let k = 0; k < nBins; k++) {
    for (let n = 0; n < N_FFT; n++) {
      const a = (2 * Math.PI * k * n) / N_FFT
      cos[k * N_FFT + n] = Math.cos(a)
      sin[k * N_FFT + n] = Math.sin(a)
    }
  }
  const win = new Float32Array(N_FFT)
  for (let n = 0; n < N_FFT; n++) win[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT) // periodic Hann
  dft = { cos, sin, win, nBins }
  return dft
}

/** Log-mel spectrogram of up to 30 s of 16 kHz audio, padded to 3000 frames: Float32Array [nMels * 3000]. */
export function logMel(samples, nMels) {
  const { cos, sin, win, nBins } = dftTables()
  const filters = melFilters(nMels)
  const audio = new Float32Array(N_SAMPLES)
  audio.set(samples.length > N_SAMPLES ? samples.subarray(0, N_SAMPLES) : samples)
  // torch.stft(center=True) reflect-pads n_fft/2 on both sides.
  const pad = N_FFT / 2
  const padded = new Float32Array(N_SAMPLES + 2 * pad)
  padded.set(audio, pad)
  for (let i = 0; i < pad; i++) {
    padded[pad - 1 - i] = audio[i + 1]
    padded[pad + N_SAMPLES + i] = audio[N_SAMPLES - 2 - i]
  }
  const mel = new Float32Array(nMels * N_FRAMES)
  const frame = new Float32Array(N_FFT)
  const power = new Float32Array(nBins)
  let maxLog = -Infinity
  for (let t = 0; t < N_FRAMES; t++) {
    const off = t * HOP
    let any = false
    for (let n = 0; n < N_FFT; n++) {
      const v = padded[off + n] * win[n]
      frame[n] = v
      if (v !== 0) any = true
    }
    if (any) {
      for (let k = 0; k < nBins; k++) {
        let re = 0
        let im = 0
        const base = k * N_FFT
        for (let n = 0; n < N_FFT; n++) {
          re += frame[n] * cos[base + n]
          im -= frame[n] * sin[base + n]
        }
        power[k] = re * re + im * im
      }
    } else power.fill(0)
    for (let m = 0; m < nMels; m++) {
      let s = 0
      const base = m * nBins
      for (let k = 0; k < nBins; k++) s += filters[base + k] * power[k]
      const l = Math.log10(Math.max(s, 1e-10))
      mel[m * N_FRAMES + t] = l
      if (l > maxLog) maxLog = l
    }
  }
  const floor = maxLog - 8
  for (let i = 0; i < mel.length; i++) mel[i] = (Math.max(mel[i], floor) + 4) / 4
  return mel
}

// ---------- Whisper encoder/decoder (sherpa-onnx export) ----------

export function parseTokens(text) {
  const table = []
  for (const line of String(text).split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length !== 2) continue
    table[Number(parts[1])] = parts[0]
  }
  return table
}

function base64Bytes(s) {
  if (typeof atob === 'function') {
    const bin = atob(s)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  return Uint8Array.from(Buffer.from(s, 'base64'))
}

export class LocalWhisper {
  /**
   * @param ort onnxruntime module (web or node)
   * @param files { encoder: Uint8Array, decoder: Uint8Array, tokens: string }
   */
  static async create(ort, files, options = {}) {
    const so = { executionProviders: options.executionProviders || ['wasm'], graphOptimizationLevel: 'all' }
    if (options.threads) so.intraOpNumThreads = options.threads
    const meta = onnxMetadata(files.encoder)
    const encoder = await ort.InferenceSession.create(files.encoder, so)
    const decoder = await ort.InferenceSession.create(files.decoder, so)
    return new LocalWhisper(ort, encoder, decoder, meta, parseTokens(files.tokens))
  }

  constructor(ort, encoder, decoder, meta, tokens) {
    this.ort = ort
    this.encoder = encoder
    this.decoder = decoder
    this.tokens = tokens
    this.nMels = Number(meta.n_mels || 80)
    this.nTextLayer = Number(meta.n_text_layer)
    this.nTextCtx = Number(meta.n_text_ctx || 448)
    this.nTextState = Number(meta.n_text_state)
    this.sot = Number(meta.sot)
    this.eot = Number(meta.eot)
    this.transcribe = Number(meta.transcribe)
    this.noTimestamps = Number(meta.no_timestamps)
    this.noSpeech = Number(meta.no_speech)
    this.multilingual = meta.is_multilingual === '1'
    const codes = String(meta.all_language_codes || '').split(',')
    const ids = String(meta.all_language_tokens || '').split(',').map(Number)
    this.languages = new Map(codes.map((c, i) => [c, ids[i]]))
    this.model = meta.model_type || 'whisper'
  }

  async decoderStep(tokenIds, selfK, selfV, crossK, crossV, offset) {
    const { Tensor } = this.ort
    const out = await this.decoder.run({
      tokens: new Tensor('int64', BigInt64Array.from(tokenIds.map(BigInt)), [1, tokenIds.length]),
      in_n_layer_self_k_cache: selfK,
      in_n_layer_self_v_cache: selfV,
      n_layer_cross_k: crossK,
      n_layer_cross_v: crossV,
      offset: new Tensor('int64', BigInt64Array.from([BigInt(offset)]), [1]),
    })
    return out
  }

  /**
   * Transcribe up to 30 s of 16 kHz mono audio. Greedy decoding without timestamps; returns text plus an
   * average token log-probability and the no-speech probability so callers can flag low confidence.
   */
  async transcribeWindow(samples, { language = 'en', maxTokens = 220 } = {}) {
    const { Tensor } = this.ort
    const mel = logMel(samples, this.nMels)
    const enc = await this.encoder.run({ mel: new Tensor('float32', mel, [1, this.nMels, N_FRAMES]) })
    const crossK = enc.n_layer_cross_k
    const crossV = enc.n_layer_cross_v
    const cacheShape = [this.nTextLayer, 1, this.nTextCtx, this.nTextState]
    const size = cacheShape.reduce((a, b) => a * b, 1)
    let selfK = new Tensor('float32', new Float32Array(size), cacheShape)
    let selfV = new Tensor('float32', new Float32Array(size), cacheShape)

    let lang = language
    let langToken = this.languages.get(language)
    if (this.multilingual && (!language || language === 'auto' || langToken === undefined)) {
      // Language detection: one decoder step from <|startoftranscript|>, best language token.
      const probe = await this.decoderStep([this.sot], selfK, selfV, crossK, crossV, 0)
      const logits = probe.logits.data
      const vocab = probe.logits.dims[2]
      let best = -Infinity
      for (const [code, id] of this.languages) {
        const v = logits[id % vocab]
        if (v > best) {
          best = v
          lang = code
          langToken = id
        }
      }
    }
    const prompt = this.multilingual ? [this.sot, langToken, this.transcribe, this.noTimestamps] : [this.sot, this.noTimestamps]
    let out = await this.decoderStep(prompt, selfK, selfV, crossK, crossV, 0)
    let offset = prompt.length
    const vocab = out.logits.dims[2]
    // No-speech probability comes from the <|startoftranscript|> position (as in openai/whisper).
    const sotLogits = out.logits.data.subarray(0, vocab)
    const noSpeechProb = softmaxAt(sotLogits, this.noSpeech)

    const ids = []
    let logprobSum = 0
    for (let step = 0; step < maxTokens; step++) {
      const last = out.logits.data.subarray((out.logits.dims[1] - 1) * vocab, out.logits.dims[1] * vocab)
      // Text tokens only (plus end of text): suppress special and timestamp tokens.
      let best = this.eot
      let bestV = last[this.eot]
      for (let k = 0; k < this.eot; k++) {
        if (last[k] > bestV) {
          bestV = last[k]
          best = k
        }
      }
      logprobSum += bestV - logSumExp(last)
      if (best === this.eot) break
      ids.push(best)
      // Stop runaway repetition (a known Whisper failure on silence or noise).
      if (ids.length >= 24 && repeating(ids)) break
      selfK = out.out_n_layer_self_k_cache
      selfV = out.out_n_layer_self_v_cache
      if (offset >= this.nTextCtx - 1) break
      out = await this.decoderStep([best], selfK, selfV, crossK, crossV, offset)
      offset += 1
    }
    return {
      text: this.detokenize(ids).trim(),
      language: lang,
      avgLogprob: ids.length ? logprobSum / (ids.length + 1) : 0,
      noSpeechProb,
      tokens: ids.length,
    }
  }

  detokenize(ids) {
    const parts = ids.map((id) => base64Bytes(this.tokens[id] || ''))
    const total = parts.reduce((n, p) => n + p.length, 0)
    const bytes = new Uint8Array(total)
    let o = 0
    for (const p of parts) {
      bytes.set(p, o)
      o += p.length
    }
    return new TextDecoder().decode(bytes)
  }
}

function logSumExp(v) {
  let m = -Infinity
  for (let i = 0; i < v.length; i++) if (v[i] > m) m = v[i]
  let s = 0
  for (let i = 0; i < v.length; i++) s += Math.exp(v[i] - m)
  return m + Math.log(s)
}
function softmaxAt(v, idx) {
  if (!(idx >= 0 && idx < v.length)) return 0
  return Math.exp(v[idx] - logSumExp(v))
}
function repeating(ids) {
  for (const n of [1, 2, 3, 4, 6, 8]) {
    const reps = Math.floor(24 / n)
    const tail = ids.slice(-n)
    let ok = true
    for (let r = 1; r < reps && ok; r++) {
      for (let j = 0; j < n; j++) {
        if (ids[ids.length - 1 - r * n - (n - 1 - j)] !== tail[j]) {
          ok = false
          break
        }
      }
    }
    if (ok) return true
  }
  return false
}

// ---------- Voice activity detection ----------

/** Silero VAD (sherpa-onnx export: inputs x[1,512], h, c). Returns speech probability per 32 ms window. */
export class LocalVad {
  static async create(ort, bytes, options = {}) {
    const session = await ort.InferenceSession.create(bytes, { executionProviders: options.executionProviders || ['wasm'] })
    return new LocalVad(ort, session)
  }

  constructor(ort, session) {
    this.ort = ort
    this.session = session
  }

  async probabilities(samples) {
    const { Tensor } = this.ort
    const win = 512
    let h = new Tensor('float32', new Float32Array(128), [2, 1, 64])
    let c = new Tensor('float32', new Float32Array(128), [2, 1, 64])
    const probs = new Float32Array(Math.floor(samples.length / win))
    for (let i = 0; i < probs.length; i++) {
      const x = new Tensor('float32', samples.slice(i * win, (i + 1) * win), [1, win])
      const out = await this.session.run({ x, h, c })
      probs[i] = out.prob.data[0]
      h = out.new_h
      c = out.new_c
    }
    return { probs, windowMs: (win / SAMPLE_RATE) * 1000 }
  }
}

/** Energy fallback when no VAD model is installed: speech where short-term RMS clears an adaptive floor. */
export function energyProbabilities(samples) {
  const win = 512
  const n = Math.floor(samples.length / win)
  const rms = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let j = 0; j < win; j++) {
      const v = samples[i * win + j]
      s += v * v
    }
    rms[i] = Math.sqrt(s / win)
  }
  const sorted = [...rms].sort((a, b) => a - b)
  const floor = sorted[Math.floor(sorted.length * 0.2)] || 0
  const probs = rms.map((r) => (r > Math.max(floor * 3, 0.004) ? 1 : 0))
  return { probs, windowMs: (win / SAMPLE_RATE) * 1000 }
}

/**
 * Turn window probabilities into speech regions no longer than maxMs, so each fits one Whisper window.
 * Long regions are cut at their quietest point near the limit.
 */
export function speechRegions({ probs, windowMs }, { threshold = 0.5, minSilenceMs = 500, minSpeechMs = 250, padMs = 200, maxMs = 28000, totalMs } = {}) {
  const regions = []
  let start = -1
  let silence = 0
  const silenceWin = Math.ceil(minSilenceMs / windowMs)
  for (let i = 0; i <= probs.length; i++) {
    const speech = i < probs.length && probs[i] >= threshold
    if (speech) {
      if (start < 0) start = i
      silence = 0
    } else if (start >= 0) {
      silence += 1
      if (silence >= silenceWin || i === probs.length) {
        const end = i - silence + 1
        if ((end - start) * windowMs >= minSpeechMs) regions.push([start * windowMs, end * windowMs])
        start = -1
        silence = 0
      }
    }
  }
  const limit = totalMs ?? probs.length * windowMs
  const out = []
  for (const [s0, e0] of regions) {
    let s = Math.max(0, s0 - padMs)
    const e = Math.min(limit, e0 + padMs)
    while (e - s > maxMs) {
      // Cut at the lowest-probability window in the last quarter of the allowed span.
      const from = Math.floor((s + maxMs * 0.75) / windowMs)
      const to = Math.floor((s + maxMs) / windowMs)
      let cut = to
      let low = Infinity
      for (let w = from; w < to && w < probs.length; w++) {
        if (probs[w] < low) {
          low = probs[w]
          cut = w
        }
      }
      out.push([s, cut * windowMs])
      s = cut * windowMs
    }
    out.push([s, e])
  }
  return out
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Canonicalise business vocabulary (people, companies, projects, custom terms)
 * in locally decoded Whisper segments when whole words match case-insensitively.
 */
export function applyVocabularyTerms(text, terms) {
  const input = String(text || '')
  if (!input || !Array.isArray(terms) || !terms.length) return input
  const cleaned = [...new Set(terms.map((t) => String(t || '').trim()).filter((t) => t.length >= 2 && t.length <= 80))]
    .sort((a, b) => b.length - a.length)
  let out = input
  for (const term of cleaned) {
    if (!/^[A-Za-z0-9][A-Za-z0-9 .,'&-]*[A-Za-z0-9]$/.test(term)) continue
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, 'gi')
    out = out.replace(pattern, () => term)
  }
  return out
}

/**
 * Transcribe one channel of a recording into Aillium transcript segments
 * (contract aillium.meeting-transcript/1). Speaker is the channel label; diarisation runs separately.
 */
export async function transcribeChannel(whisper, samples, { channel = 'MIXED', speaker = 'Speaker 1', vad = null, language = 'en', vocabulary = null, idPrefix = 's', onProgress, signal } = {}) {
  const totalMs = (samples.length / SAMPLE_RATE) * 1000
  const probs = vad ? await vad.probabilities(samples) : energyProbabilities(samples)
  const regions = speechRegions(probs, { totalMs })
  const segments = []
  for (let r = 0; r < regions.length; r++) {
    if (signal?.aborted) throw new Error('Transcription cancelled')
    const [startMs, endMs] = regions[r]
    const chunk = samples.subarray(Math.floor((startMs / 1000) * SAMPLE_RATE), Math.ceil((endMs / 1000) * SAMPLE_RATE))
    const res = await whisper.transcribeWindow(chunk, { language })
    onProgress?.({ done: r + 1, total: regions.length, audioMs: endMs, totalMs })
    if (!res.text || (res.noSpeechProb > 0.6 && res.avgLogprob < -1)) continue
    const confidence = Math.max(0, Math.min(1, Math.exp(res.avgLogprob)))
    const flags = []
    if (confidence < 0.5) flags.push('LOW_CONFIDENCE')
    segments.push({
      id: `${idPrefix}${String(r).padStart(5, '0')}`,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      speaker,
      channel,
      text: vocabulary?.length ? applyVocabularyTerms(res.text, vocabulary) : res.text,
      confidence: Number(confidence.toFixed(3)),
      ...(flags.length ? { flags } : {}),
    })
  }
  return segments
}
