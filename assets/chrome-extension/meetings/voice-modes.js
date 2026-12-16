// Which meeting voice modes this machine can offer. Only what is installed is reported:
//   Light = a verified Whisper model (hear) + the pinned Kokoro model (talk), both in this browser.
// Normal (local Moshi) is on hold: plain Moshi has no prompt or knowledge input, so it cannot
// speak Illium's answers. Advanced (MoshiRAG) is hosted and decided by the business, not by Bridge.
import { installed } from './models.js'
import { talkStorage } from './talk/runtime.js'

export function summariseVoiceModes({ hear, talk }) {
  return { light: Boolean(hear && talk), detail: { hear: Boolean(hear), talk: Boolean(talk) } }
}

export async function localVoiceModes() {
  const [models, talkKey] = await Promise.all([
    installed().catch(() => []),
    // getKey avoids reading the 92 MB model just to see that it is there.
    talkStorage('readonly', (s, id) => s.getKey(id)).catch(() => undefined),
  ])
  const hear = models.some((m) => m?.role === 'asr' && String(m.id).startsWith('whisper-'))
  return summariseVoiceModes({ hear, talk: talkKey !== undefined })
}
