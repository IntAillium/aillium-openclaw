#!/usr/bin/env node
// Fetch the pinned ONNX Runtime Web files that Aillium Meetings uses for on-device transcription,
// verify their SHA-256, and place them in assets/chrome-extension/vendor/onnxruntime-web/.
// Run once before loading the unpacked extension or packaging it:
//   node assets/chrome-extension/meetings/tools/fetch-runtime.mjs
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'

const VERSION = '1.31.1' // MIT, Microsoft. Pinned; update the hashes below together with the version.
const FILES = {
  'ort.wasm.min.mjs': 'c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234',
  'ort-wasm-simd-threaded.wasm': '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  'ort-wasm-simd-threaded.mjs': '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
}
const out = process.env.AILLIUM_ORT_OUT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'vendor', 'onnxruntime-web')
const sha = (b) => createHash('sha256').update(b).digest('hex')

if (Object.entries(FILES).every(([f, h]) => existsSync(join(out, f)) && sha(readFileSync(join(out, f))) === h)) {
  console.log(`ONNX Runtime Web ${VERSION} already present and verified in ${out}`)
  process.exit(0)
}
const work = join(tmpdir(), `aillium-ort-${process.pid}`)
mkdirSync(work, { recursive: true })
execFileSync('npm', ['pack', `onnxruntime-web@${VERSION}`, '--silent', '--pack-destination', work], { stdio: ['ignore', 'pipe', 'inherit'] })
execFileSync('tar', ['-xzf', join(work, `onnxruntime-web-${VERSION}.tgz`), '-C', work])
mkdirSync(out, { recursive: true })
for (const [f, hash] of Object.entries(FILES)) {
  const bytes = readFileSync(join(work, 'package', 'dist', f))
  if (sha(bytes) !== hash) throw new Error(`Checksum mismatch for ${f}; refusing to install it`)
  writeFileSync(join(out, f), bytes)
}
// The npm package ships no LICENSE file; record the licence it declares.
writeFileSync(join(out, 'LICENSE.txt'), `onnxruntime-web ${VERSION}: MIT License, Copyright (c) Microsoft Corporation. https://github.com/microsoft/onnxruntime/blob/main/LICENSE\n`)
console.log(`Installed ONNX Runtime Web ${VERSION} into ${out}`)
