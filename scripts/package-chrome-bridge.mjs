#!/usr/bin/env node
// Packages assets/chrome-extension into dist/chrome-bridge/aillium-bridge-chrome.zip
// with ONNX Runtime Web bundled for local-first Meetings transcription.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extDir = join(rootDir, 'assets', 'chrome-extension');
const outDir = join(rootDir, 'dist', 'chrome-bridge');
const zipName = 'aillium-bridge-chrome.zip';
const manifestOutName = 'aillium-bridge-manifest.json';

// 1. Fetch pinned ONNX Runtime Web assets if not already present.
execFileSync(process.execPath, [join(extDir, 'meetings', 'tools', 'fetch-runtime.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

const manifestPath = join(extDir, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
if (!manifest.version || !manifest.name) {
  throw new Error('assets/chrome-extension/manifest.json is missing name or version');
}

for (const iconPath of Object.values(manifest.icons ?? {})) {
  const full = join(extDir, String(iconPath));
  if (!existsSync(full)) {
    throw new Error(`Missing extension icon referenced in manifest.json: ${iconPath}`);
  }
}

const ortCheck = join(extDir, 'vendor', 'onnxruntime-web', 'ort.wasm.min.mjs');
if (!existsSync(ortCheck)) {
  throw new Error(`Missing ONNX Runtime Web runtime file: ${ortCheck}`);
}

// 2. Stage clean aillium-bridge/ directory excluding dev/test files and any local bridge-config.json.
const stageRoot = mkdtempSync(join(tmpdir(), 'aillium-bridge-pkg-'));
const stageDir = join(stageRoot, 'aillium-bridge');

function shouldCopy(src) {
  const rel = src.slice(extDir.length).replace(/^\/+/, '');
  if (!rel) return true;
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (base === '.DS_Store' || base === 'bridge-config.json') return false;
  if (parts[0] === 'meetings' && parts[1] === 'tools') return false;
  if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(base)) return false;
  return true;
}

try {
  cpSync(extDir, stageDir, { recursive: true, filter: shouldCopy });

  // Verify no stray config or empty staging.
  const entries = readdirSync(stageDir);
  if (!entries.includes('manifest.json')) {
    throw new Error('Staged directory does not contain manifest.json');
  }

  mkdirSync(outDir, { recursive: true });
  const zipPath = join(outDir, zipName);
  rmSync(zipPath, { force: true });

  execFileSync('zip', ['-r', '-q', '-X', zipPath, 'aillium-bridge'], {
    cwd: stageRoot,
    stdio: 'inherit',
  });

  // Verify zip archive integrity.
  execFileSync('unzip', ['-tq', zipPath], { stdio: 'inherit' });

  const zipBytes = readFileSync(zipPath);
  const sha256 = createHash('sha256').update(zipBytes).digest('hex');
  const sizeBytes = statSync(zipPath).size;
  const releaseManifest = {
    name: manifest.name,
    version: manifest.version,
    fileName: zipName,
    sha256,
    sizeBytes,
    builtAt: new Date().toISOString(),
  };

  writeFileSync(join(outDir, manifestOutName), JSON.stringify(releaseManifest, null, 2) + '\n', 'utf8');
  console.log(`Packaged ${manifest.name} v${manifest.version}: ${zipPath} (${sizeBytes} bytes, sha256=${sha256})`);
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
