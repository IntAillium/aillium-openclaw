// Checks the Meet, Teams and Zoom adapters against saved page shapes in a real Chromium.
// Run: node assets/chrome-extension/meetings/tools/adapters-check.mjs  (needs Playwright).
// The fixtures follow each platform's markup as of Dec 2026; when a platform changes its pages,
// save a new fixture from a real call (names replaced) and update the selectors in adapters.js.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

// CommonJS resolution so a globally installed Playwright (NODE_PATH) works too.
const { chromium } = createRequire(import.meta.url)('playwright')
const here = dirname(fileURLToPath(import.meta.url))
const script = readFileSync(join(here, '..', 'adapters.js'), 'utf8')
const cases = [
  ['meet-in-call.html', { hostname: 'meet.google.com', pathname: '/abc-defg-hij' }, { platform: 'GOOGLE_MEET', state: 'IN_CALL', selfName: 'Antz Osei', participants: ['Rhianne Test', 'Pat Guest'], speaking: ['Rhianne Test'], speakingFrom: 'indicator' }],
  ['meet-lobby.html', { hostname: 'meet.google.com', pathname: '/abc-defg-hij' }, { state: 'LOBBY' }],
  ['meet-ended.html', { hostname: 'meet.google.com', pathname: '/abc-defg-hij' }, { state: 'ENDED' }],
  ['meet-in-call.html', { hostname: 'meet.google.com', pathname: '/landing' }, null],
  ['teams-in-call.html', { hostname: 'teams.microsoft.com', pathname: '/v2/' }, { platform: 'TEAMS_WEB', state: 'IN_CALL', selfName: 'Antz Osei', participants: ['Sam Test'], speaking: ['Sam Test'], speakingFrom: 'captions' }],
  ['zoom-in-call.html', { hostname: 'app.zoom.us', pathname: '/wc/123/join' }, { platform: 'ZOOM_WEB', state: 'IN_CALL', title: 'Supplier review', speaking: ['Jordan Test'], participants: ['Jordan Test'] }],
  ['zoom-ended.html', { hostname: 'app.zoom.us', pathname: '/wc/123/join' }, { state: 'ENDED' }],
]

const browser = await chromium.launch()
const page = await browser.newPage()
let failed = 0
for (const [file, loc, want] of cases) {
  await page.setContent(readFileSync(join(here, 'fixtures', file), 'utf8'))
  await page.addScriptTag({ content: script })
  const got = await page.evaluate((l) => globalThis.AilliumMeetingAdapters.detect(document, l), loc)
  try {
    if (want === null) assert.equal(got, null)
    else for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k], v, `${k}`)
    console.log(`ok   ${file} ${loc.hostname}${loc.pathname}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${file}: ${err.message}\n     got ${JSON.stringify(got)}`)
  }
}
await browser.close()
process.exit(failed ? 1 : 0)
