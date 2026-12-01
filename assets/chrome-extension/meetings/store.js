// Local meeting store (IndexedDB). Audio, drafts and models stay in this browser profile.
// Stores:
//   meetings   one record per meeting (metadata, status, transcripts, sync state)
//   chunks     16 kHz Int16 PCM in ~5 s pieces, keyed [meetingId, channel, seq]
//   modelParts downloaded model bytes in ranges, keyed [fileKey, index] (resumable)
//   models     installed model records (verified checksums)
//   kv         small settings

const DB_NAME = 'aillium-meetings'
const DB_VERSION = 1

let dbPromise = null
export function db() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const d = req.result
      if (!d.objectStoreNames.contains('meetings')) d.createObjectStore('meetings', { keyPath: 'id' })
      if (!d.objectStoreNames.contains('chunks')) {
        const s = d.createObjectStore('chunks', { keyPath: ['meetingId', 'channel', 'seq'] })
        s.createIndex('byMeeting', 'meetingId')
      }
      if (!d.objectStoreNames.contains('modelParts')) {
        const s = d.createObjectStore('modelParts', { keyPath: ['fileKey', 'index'] })
        s.createIndex('byFile', 'fileKey')
      }
      if (!d.objectStoreNames.contains('models')) d.createObjectStore('models', { keyPath: 'id' })
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return dbPromise
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('Storage transaction aborted'))
  })
}
function result(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function put(store, value, key) {
  const tx = (await db()).transaction(store, 'readwrite')
  tx.objectStore(store).put(value, key)
  await done(tx)
  return value
}
export async function get(store, key) {
  return result((await db()).transaction(store).objectStore(store).get(key))
}
export async function all(store) {
  return result((await db()).transaction(store).objectStore(store).getAll())
}
export async function del(store, key) {
  const tx = (await db()).transaction(store, 'readwrite')
  tx.objectStore(store).delete(key)
  await done(tx)
}

/** Read-modify-write one meeting inside a single transaction. */
export async function updateMeeting(id, fn) {
  const tx = (await db()).transaction('meetings', 'readwrite')
  const s = tx.objectStore('meetings')
  const current = await result(s.get(id))
  if (!current) throw new Error('Meeting not found on this device')
  const draft = { ...current }
  const next = fn(draft) || draft
  next.updatedAt = new Date().toISOString()
  s.put(next)
  await done(tx)
  notify(next.id)
  return next
}

export async function listMeetings() {
  const rows = await all('meetings')
  return rows.filter((m) => !m.deletedAt).sort((a, b) => String(b.startedAt || b.createdAt).localeCompare(String(a.startedAt || a.createdAt)))
}

export async function appendChunk(meetingId, channel, seq, startMs, pcm16) {
  return put('chunks', { meetingId, channel, seq, startMs, samples: pcm16.length, data: pcm16.buffer.slice(0) })
}

/** All audio for one channel as Float32 at 16 kHz, gaps (interruptions) filled with silence. */
export async function channelAudio(meetingId, channel) {
  const d = await db()
  const rows = await result(d.transaction('chunks').objectStore('chunks').index('byMeeting').getAll(meetingId))
  const mine = rows.filter((r) => r.channel === channel).sort((a, b) => a.seq - b.seq)
  if (!mine.length) return null
  const last = mine[mine.length - 1]
  const total = Math.round((last.startMs / 1000) * 16000) + last.samples
  const out = new Float32Array(total)
  for (const r of mine) {
    const at = Math.round((r.startMs / 1000) * 16000)
    const pcm = new Int16Array(r.data)
    for (let i = 0; i < pcm.length && at + i < total; i++) out[at + i] = pcm[i] / 32768
  }
  return out
}

export async function audioChannels(meetingId) {
  const d = await db()
  const keys = await result(d.transaction('chunks').objectStore('chunks').index('byMeeting').getAllKeys(meetingId))
  return [...new Set(keys.map((k) => k[1]))]
}

export async function audioBytes(meetingId) {
  const d = await db()
  const rows = await result(d.transaction('chunks').objectStore('chunks').index('byMeeting').getAll(meetingId))
  return rows.reduce((n, r) => n + r.data.byteLength, 0)
}

export async function deleteAudio(meetingId) {
  const d = await db()
  const tx = d.transaction('chunks', 'readwrite')
  const idx = tx.objectStore('chunks').index('byMeeting')
  const keys = await result(idx.getAllKeys(meetingId))
  for (const k of keys) tx.objectStore('chunks').delete(k)
  await done(tx)
}

export async function deleteMeeting(id) {
  await deleteAudio(id)
  await del('meetings', id)
  notify(id)
}

export async function setting(key, fallback = null) {
  const v = await get('kv', key)
  return v === undefined ? fallback : v
}
export async function setSetting(key, value) {
  return put('kv', value, key)
}

// Cross-context change notifications (offscreen document, Meetings page, service worker).
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('aillium-meetings') : null
export function notify(meetingId) {
  channel?.postMessage({ type: 'changed', meetingId })
}
export function onChange(fn) {
  channel?.addEventListener('message', (e) => fn(e.data))
}

export function uuid() {
  return crypto.randomUUID()
}
