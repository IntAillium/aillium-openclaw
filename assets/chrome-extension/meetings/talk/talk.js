const size = 92361116
const digest = 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478'
const key = 'kokoro-82m-q8-1939ad2'
const runtime = new URL('../../vendor/kokoro/', import.meta.url)
const $ = (id) => document.getElementById(id)
let db, pending = false, installed = false, playerUrl
const status = (s) => { $('status').textContent = s }
function controls() {
  $('import-model').disabled = pending
  $('generate').disabled = pending || !installed
  $('delete-model').disabled = pending || !installed
}
function transact(mode, handle) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('weights', mode)
    const req = handle(tx.objectStore('weights'))
    tx.oncomplete = () => resolve(req.result)
    tx.onerror = tx.onabort = () => reject(tx.error || Error('Model storage operation failed'))
  })
}
async function checked(file) {
  if (!(file instanceof Blob) || file.size !== size) throw Error('This is not the pinned Kokoro model file (unexpected size).')
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
    (b) => b.toString(16).padStart(2, '0')).join('')
  if (hash !== digest) throw Error('Model checksum did not match. Download the pinned file again.')
  return file
}
async function action(task) {
  if (pending || !db) return
  pending = true
  controls()
  try { await task() } catch (e) { status(e.message || 'Could not run the local preview.') }
  finally { pending = false; controls() }
}
function clearPlayer() {
  $('audio').pause()
  $('audio').removeAttribute('src')
  $('audio').hidden = true
  if (playerUrl) URL.revokeObjectURL(playerUrl)
  $('save-preview').hidden = true
  $('save-preview').removeAttribute('href')
  playerUrl = undefined
}
$('import-model').addEventListener('change', () => {
  const file = $('import-model').files[0]
  if (!file) return
  void action(async () => {
    try {
      status('Verifying model…')
      await checked(file)
      await transact('readwrite', (s) => s.put(file, key))
      installed = true
      status('Model installed. Ready to generate a local preview.')
    } finally { $('import-model').value = '' }
  })
})
$('delete-model').addEventListener('click', () => void action(async () => {
  await transact('readwrite', (s) => s.delete(key))
  installed = false
  clearPlayer()
  status('Model removed from this browser.')
}))
$('generate').addEventListener('click', () => void action(async () => {
  const text = $('sample').value.trim()
  if (!text || text.length > 220) throw Error('Enter up to 220 characters.')
  clearPlayer()
  status('Loading verified files…')
  const file = await checked(await transact('readonly', (s) => s.get(key)))
  const { KokoroTTS, env } = await import(new URL('kokoro.web.js', runtime))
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
    status('Generating voice on this device…')
    const result = await voice.generate(text, { voice: 'bf_emma' })
    playerUrl = URL.createObjectURL(result.toBlob())
    $('audio').src = playerUrl
    $('audio').hidden = false
    $('save-preview').href = playerUrl
    $('save-preview').hidden = false
    status('Preview generated on this device.')
  } finally { await voice.model?.dispose?.() }
}))
try {
  db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('aillium-bridge-talk', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('weights')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  installed = Boolean(await transact('readonly', (s) => s.getKey(key)))
  status(installed ? 'Model installed.' : 'No model installed.')
  controls()
} catch (e) {
  $('import-model').disabled = true
  status(e.message || 'Local browser storage is unavailable.')
}
