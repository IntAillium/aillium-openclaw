// Local Intelligence: the model catalogue from Aillium, checksum-verified resumable downloads, and
// the device-aware model choice. The catalogue lists the same sherpa-onnx exports for Chrome and Illium.

import * as store from './store.js'
import * as api from './api.js'

/** Chrome runs the Whisper family and Silero VAD through ONNX Runtime Web (see local-asr.js). */
export function runsInChrome(entry) {
  return (entry.role === 'asr' && String(entry.id).startsWith('whisper-')) || entry.role === 'vad'
}

/**
 * Prefer Aillium Core's authenticated model proxy when paired so Silero VAD and
 * Whisper weights carry Cross-Origin-Resource-Policy: cross-origin under MV3 COEP,
 * with automatic fallback to the catalogue's direct upstream URL.
 */
export function resolveModelDownloadTargets(entry, file, conn) {
  const directUrl = `${entry.source.baseUrl.replace(/\/$/, '')}/${file.path}`
  if (conn?.paired && conn.pairingCode && conn.api) {
    try {
      const origin = api.validApi(conn.api)
      return [
        {
          url: `${origin}/meetings/device/chrome/models/${encodeURIComponent(entry.id)}/${encodeURIComponent(file.name)}`,
          headers: { Authorization: `AilliumChrome ${conn.pairingCode}` },
          proxied: true,
        },
        { url: directUrl, headers: {}, proxied: false },
      ]
    } catch {
      // Fall back to direct URL if API origin is invalid.
    }
  }
  return [{ url: directUrl, headers: {}, proxied: false }]
}

const PART_BYTES = 8 * 1024 * 1024
const RANK = { BATTERY_SAVER: 0, EFFICIENT: 1, BALANCED: 2, HIGH_ACCURACY: 3, MAXIMUM_ACCURACY: 4 }

export function modelBytes(entry) {
  return entry.files.reduce((n, f) => n + f.bytes, 0)
}

function fileKey(entry, file) {
  return `${entry.id}/${file.path}#${file.sha256}`
}

export async function installed() {
  return store.all('models')
}

export async function isInstalled(id) {
  return Boolean(await store.get('models', id))
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function partsFor(key) {
  const d = await store.db()
  return new Promise((resolve, reject) => {
    const req = d.transaction('modelParts').objectStore('modelParts').index('byFile').getAll(key)
    req.onsuccess = () => resolve(req.result.sort((a, b) => a.index - b.index))
    req.onerror = () => reject(req.error)
  })
}

async function dropParts(key) {
  const parts = await partsFor(key)
  for (const p of parts) await store.del('modelParts', [key, p.index])
}

/**
 * Download one model, resuming from the parts already stored. Each file is checked against the
 * catalogue SHA-256 before the model is marked installed; a mismatch discards the file.
 */
export async function download(entry, { onProgress, signal } = {}) {
  const total = modelBytes(entry)
  const conn = await api.connection().catch(() => ({ paired: false }))
  let doneBytes = 0
  for (const file of entry.files) {
    const key = fileKey(entry, file)
    const targets = resolveModelDownloadTargets(entry, file, conn)
    let targetIndex = 0
    const parts = await partsFor(key)
    let have = parts.reduce((n, p) => n + p.data.byteLength, 0)
    doneBytes += have
    let index = parts.length
    while (have < file.bytes) {
      if (signal?.aborted) throw new DOMException('Download paused', 'AbortError')
      const end = Math.min(file.bytes, have + PART_BYTES) - 1
      let res
      try {
        const active = targets[targetIndex]
        res = await fetch(active.url, {
          headers: { ...active.headers, Range: `bytes=${have}-${end}` },
          signal,
          cache: 'no-store',
        })
        if (targetIndex === 0 && targets.length > 1 && (res.status === 404 || res.status === 502 || res.status === 503)) {
          targetIndex = 1
          continue
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err
        if (targetIndex === 0 && targets.length > 1) {
          targetIndex = 1
          continue
        }
        throw err
      }
      if (res.status !== 206 && !(res.status === 200 && have === 0)) throw new Error(`Download failed (${res.status}) for ${file.name}`)
      const data = await res.arrayBuffer()
      // A server that ignores Range returns the whole file once; store it as a single part.
      await store.put('modelParts', { fileKey: key, index, data })
      index += 1
      have += data.byteLength
      doneBytes += data.byteLength
      onProgress?.({ file: file.name, bytes: doneBytes, total })
      if (res.status === 200) break
    }
    const bytes = await readParts(key)
    if (bytes.byteLength !== file.bytes || (await sha256Hex(bytes)) !== file.sha256) {
      await dropParts(key)
      throw new Error(`Checksum did not match for ${file.name}. The file was discarded; try again.`)
    }
  }
  const record = { id: entry.id, version: entry.version, role: entry.role, profile: entry.profile ?? null, bytes: total, licence: entry.licence, files: entry.files.map((f) => ({ path: f.path, sha256: f.sha256, key: fileKey(entry, f) })), installedAt: new Date().toISOString() }
  await store.put('models', record)
  return record
}

async function readParts(key) {
  const parts = await partsFor(key)
  const total = parts.reduce((n, p) => n + p.data.byteLength, 0)
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(new Uint8Array(p.data), o)
    o += p.data.byteLength
  }
  return out
}

export async function partialBytes(entry) {
  let n = 0
  for (const file of entry.files) n += (await partsFor(fileKey(entry, file))).reduce((s, p) => s + p.data.byteLength, 0)
  return n
}

export async function remove(entry) {
  for (const file of entry.files) await dropParts(fileKey(entry, file))
  await store.del('models', entry.id)
}

/** Bytes of an installed model's file, re-verified so a corrupted profile never feeds the runtime. */
export async function fileBytes(id, pathEndsWith) {
  const rec = await store.get('models', id)
  if (!rec) throw new Error(`Model ${id} is not installed`)
  const f = rec.files.find((x) => x.path.endsWith(pathEndsWith))
  if (!f) throw new Error(`Model ${id} has no ${pathEndsWith}`)
  const bytes = await readParts(f.key)
  if ((await sha256Hex(bytes)) !== f.sha256) throw new Error(`Model ${id} is damaged; delete and download it again.`)
  return bytes
}

export async function deviceCapabilities() {
  const est = (await navigator.storage?.estimate?.().catch(() => null)) || {}
  let battery = null
  try {
    battery = navigator.getBattery ? await navigator.getBattery() : null
  } catch {
    battery = null
  }
  return {
    // navigator.deviceMemory is capped at 8 by Chrome, so treat 8 as "at least 8 GB".
    memoryMb: (navigator.deviceMemory || 4) * 1024,
    cores: navigator.hardwareConcurrency || 2,
    storageMb: est.quota ? Math.floor((est.quota - (est.usage || 0)) / 1048576) : 2048,
    batteryPercent: battery ? Math.round(battery.level * 100) : null,
    charging: battery ? battery.charging : null,
    thermal: null,
    measuredRtf: await store.setting('measuredRtf', null),
    language: navigator.language || 'en-GB',
  }
}

/**
 * Same rule as chooseModel() in Aillium Core (model-catalogue.ts), applied to models this browser can run.
 * live: run during the meeting; deferred: the refinement pass after it.
 */
export function chooseModel(entries, device, requested = 'AUTOMATIC', policyMax = 'MAXIMUM_ACCURACY') {
  const english = !device.language || device.language.toLowerCase().startsWith('en')
  const asr = entries
    .filter((e) => e.role === 'asr' && runsInChrome(e) && e.profile && RANK[e.profile] <= RANK[policyMax])
    .filter((e) => english || e.languages === 'multilingual')
    .filter((e) => modelBytes(e) / 1048576 < device.storageMb * 0.8)
    .sort((a, b) => RANK[a.profile] - RANK[b.profile])
  if (!asr.length) return { live: null, deferred: null, reason: 'No permitted model fits this device.' }
  let ceiling = requested === 'AUTOMATIC' ? 'MAXIMUM_ACCURACY' : requested
  const lowPower = device.batteryPercent != null && device.batteryPercent < 20 && !device.charging
  if (requested === 'AUTOMATIC') {
    if (device.thermal === 'serious' || device.thermal === 'critical' || lowPower) ceiling = 'BATTERY_SAVER'
    else if (device.memoryMb < 3000 || device.cores < 4) ceiling = 'EFFICIENT'
    else if (device.memoryMb < 6000) ceiling = 'BALANCED'
    else if (device.memoryMb < 12000) ceiling = 'HIGH_ACCURACY'
  }
  const fits = asr.filter((e) => RANK[e.profile] <= RANK[ceiling] && e.minMemoryMb <= device.memoryMb * 0.5)
  const best = fits[fits.length - 1] ?? null
  const smallest = asr[0]
  const scale = device.measuredRtf && smallest.benchmark?.rtf ? device.measuredRtf / smallest.benchmark.rtf : null
  const liveOk = (e) => scale != null && e.benchmark?.rtf != null && e.benchmark.rtf * scale < 0.5
  const live = [...fits].reverse().find(liveOk) ?? null
  return {
    live,
    deferred: best,
    reason: live ? null : scale == null ? 'Measure this device first; recording continues and transcription runs after the meeting.' : 'This device is too slow for live transcription with permitted models; it will transcribe after the meeting.',
  }
}
