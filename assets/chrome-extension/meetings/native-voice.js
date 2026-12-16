import { transcribeNativeVoice } from './pipeline.js'
import { synthesizeLocalTalk } from './talk/runtime.js'

export function encodeVoiceBytes(bytes) {
  let result = ''
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(result)
}

export async function runNativeVoice({ operation, audio, text, allowedAsr }) {
  if (operation === 'hear') {
    if (typeof audio !== 'string' || audio.length > 270000) throw Error('The microphone clip was too long.')
    const bytes = Uint8Array.from(atob(audio), (c) => c.charCodeAt(0))
    // Chrome’s MediaRecorder provides a small local WebM clip. Offline decoding
    // yields 16 kHz mono for the same Whisper pipeline as Bridge settings.
    if (bytes.length < 8 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
      throw Error('This browser did not produce a supported microphone clip.')
    }
    const context = new OfflineAudioContext(1, 1, 16000)
    const decoded = await context.decodeAudioData(bytes.buffer)
    if (decoded.duration > 12 || decoded.duration < 0.18) throw Error('Record a short request, up to ten seconds.')
    const samples = new Float32Array(decoded.length)
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const channel = decoded.getChannelData(c)
      for (let i = 0; i < channel.length; i++) samples[i] += channel[i] / decoded.numberOfChannels
    }
    try {
      const result = await transcribeNativeVoice(samples, allowedAsr)
      return { text: result.slice(0, 3500) }
    } finally {
      samples.fill(0)
    }
  }
  if (operation === 'talk') {
    const wav = await synthesizeLocalTalk(text)
    if (wav.size > 2 * 1024 * 1024) throw Error('This reply is too long to read in one go.')
    return { audio: encodeVoiceBytes(new Uint8Array(await wav.arrayBuffer())) }
  }
  throw Error('Unknown local voice operation.')
}
