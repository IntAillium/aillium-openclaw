// Model bytes are the same pinned, checksum-verified import used in Bridge's Talk settings.
export const size = 92361116
const digest = 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478'
const key = 'kokoro-82m-q8-1939ad2'
const runtime = new URL('../../vendor/kokoro/', import.meta.url)

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('aillium-bridge-talk', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('weights')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function talkStorage(mode, operation) {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('weights', mode)
      const request = operation(tx.objectStore('weights'), key)
      tx.oncomplete = () => resolve(request.result)
      tx.onerror = tx.onabort = () => reject(tx.error || Error('Model storage operation failed'))
    })
  } finally { db.close() }
}

export async function verifiedTalkFile(file) {
  if (!(file instanceof Blob) || file.size !== size) throw Error('Download and install the pinned Talk model in Aillium Bridge first.')
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
    (b) => b.toString(16).padStart(2, '0')).join('')
  if (hash !== digest) throw Error('Talk model checksum did not match. Download the pinned file again.')
  return file
}

export async function synthesizeLocalTalk(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 400) throw Error('Read up to 400 characters at a time.')
  const file = await verifiedTalkFile(await talkStorage('readonly', (s, id) => s.get(id)))
  let KokoroTTS, env
  try { ({ KokoroTTS, env } = await import(new URL('kokoro.web.js', runtime))) }
  catch { throw Error('This Bridge build does not include the verified Talk runtime.') }
  Object.assign(env.transformers, {
    allowLocalModels: true, allowRemoteModels: false, useBrowserCache: false, useCustomCache: true,
    localModelPath: new URL('./', import.meta.url).href,
    customCache: {
      async match(k) {
        if (k === new URL('kokoro/onnx/model_quantized.onnx', import.meta.url).href) {
          return new Response(file, { headers: { 'Content-Length': String(size) } })
        }
        for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
          if (k === new URL('kokoro/' + name, import.meta.url).href) return fetch(new URL(name, import.meta.url))
        }
      },
      async put() {},
    },
  })
  const wasm = env.transformers.backends.onnx.wasm
  wasm.numThreads = 1
  wasm.proxy = false
  env.wasmPaths = runtime.href
  const voice = await KokoroTTS.from_pretrained('kokoro', { dtype: 'q8', device: 'wasm' })
  try {
    const result = await voice.generate(text, { voice: 'bf_emma' })
    return result.toBlob()
  } finally { await voice.model?.dispose?.() }
}
