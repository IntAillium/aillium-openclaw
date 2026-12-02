// AudioWorklet: downmix to mono and resample to 16 kHz, posting ~1 s Float32 blocks to the offscreen
// document. Linear interpolation with a simple moving-average anti-alias step, good enough for ASR.
class AilliumCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ratio = sampleRate / 16000
    this.pos = 0
    this.out = new Float32Array(16000)
    this.n = 0
    this.prev = 0
    this.port.onmessage = (e) => {
      if (e.data === 'flush') this.flush()
    }
  }

  flush() {
    if (this.n) this.port.postMessage(this.out.slice(0, this.n))
    this.n = 0
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || !input.length) return true
    const frames = input[0].length
    const mono = new Float32Array(frames)
    for (const ch of input) for (let i = 0; i < frames; i++) mono[i] += ch[i] / input.length
    // Average neighbouring samples (cheap low-pass) before decimating.
    const k = Math.max(1, Math.round(this.ratio))
    if (k > 1) {
      let acc = 0
      const win = []
      for (let i = 0; i < frames; i++) {
        win.push(mono[i])
        acc += mono[i]
        if (win.length > k) acc -= win.shift()
        mono[i] = acc / win.length
      }
    }
    while (this.pos < frames) {
      const i = Math.floor(this.pos)
      const f = this.pos - i
      const a = mono[i]
      const b = i + 1 < frames ? mono[i + 1] : mono[i]
      this.out[this.n++] = a + (b - a) * f
      if (this.n === this.out.length) this.flush()
      this.pos += this.ratio
    }
    this.pos -= frames
    this.prev = mono[frames - 1]
    return true
  }
}
registerProcessor('aillium-capture', AilliumCapture)
