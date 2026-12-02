import * as store from './store.js'
import * as models from './models.js'
import * as api from './api.js'

const $ = (id) => document.getElementById(id)
const PORTAL = 'https://app.aillium.cloud'

const send = async (type, payload = {}) => {
  const res = await chrome.runtime.sendMessage({ type, ...payload })
  if (!res?.ok) throw new Error(res?.error || 'No response')
  return res
}

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c instanceof Node ? c : String(c))
  return n
}

const ukDate = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')
const clock = (ms) => {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`
}
const mb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.round(b / 1048576)} MB`)

const STATUS = {
  STARTING: ['Starting', ''],
  RECORDING: ['Recording', 'rec'],
  RECORDED_LOCALLY: ['Recorded', ''],
  TRANSCRIBING: ['Transcribing on this computer', 'warn'],
  TRANSCRIBED: ['Transcribed', 'ok'],
  FAILED: ['Failed', 'warn'],
}
const PRIVACY = { PRIVATE: 'Private', STANDARD: 'Standard', RESTRICTED: 'Restricted' }

function banner(text) {
  const b = $('banner')
  b.hidden = !text
  b.textContent = text || ''
}

// ---------- Tabs ----------
function activateTab(tabId) {
  const target = ['meetings', 'local', 'settings'].includes(tabId) ? tabId : 'meetings'
  for (const b of document.querySelectorAll('[role=tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === target))
  }
  for (const t of ['meetings', 'local', 'settings']) {
    $(`tab-${t}`).hidden = t !== target
  }
  if (target === 'local') void renderLocal()
  if (target === 'settings') void renderSettings()
}

for (const btn of document.querySelectorAll('[role=tab]')) {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab))
}

// ---------- Meetings ----------
let selected = null

async function renderRecorder() {
  const state = await send('meetings:page:state').catch(() => ({ recording: null }))
  const box = $('recording-state')
  box.replaceChildren()
  if (state.recording) {
    const m = await store.get('meetings', state.recording.meetingId)
    box.append(
      el('span', { class: 'pill rec' }, state.recording.paused ? 'Paused' : 'Recording'),
      el('b', {}, m?.title || 'Meeting'),
      el('span', { class: 'hint' }, clock(Date.now() - state.recording.startedAt)),
      m?.liveModel ? el('span', { class: 'hint' }, `Live draft: ${m.liveModel}`) : el('span', { class: 'hint' }, m?.liveReason || ''),
      el('button', { onclick: () => send(state.recording.paused ? 'meetings:page:resume' : 'meetings:page:pause').then(refresh) }, state.recording.paused ? 'Resume' : 'Pause'),
      el('button', { onclick: () => send('meetings:page:marker', { kind: 'IMPORTANT' }).then(() => banner('')) }, 'Mark important'),
      el('button', { onclick: () => send('meetings:page:marker', { kind: 'ACTION' }) }, 'Mark action'),
      el('button', { class: 'primary', onclick: () => send('meetings:stopRecording').then(refresh, (e) => banner(e.message)) }, 'Stop'),
    )
  } else box.append(el('span', { class: 'hint' }, 'Not recording.'))
  $('start-mic').disabled = Boolean(state.recording)
}

async function renderList() {
  const list = $('meeting-list')
  const rows = await store.listMeetings()
  list.replaceChildren()
  if (!rows.length) list.append(el('li', {}, el('span', { class: 'hint' }, 'No meetings recorded on this computer yet.')))
  for (const m of rows) {
    const [label, cls] = STATUS[m.status] || [m.status, '']
    list.append(
      el('li', { class: 'clickable', onclick: () => select(m.id) },
        el('div', { class: 'grow' }, el('b', {}, m.title), el('div', { class: 'hint' }, `${ukDate(m.startedAt)} · ${clock(m.durationMs || 0)} · ${PRIVACY[m.privacyMode]}`)),
        m.progress ? el('progress', { max: m.progress.total, value: m.progress.done }) : null,
        el('span', { class: `pill ${cls}` }, label),
        m.remoteId ? el('span', { class: 'pill ok' }, 'In Aillium') : m.syncError ? el('span', { class: 'pill warn' }, 'Waiting to sync') : null,
      ),
    )
  }
}

function segmentsView(segments) {
  const box = el('div', { class: 'transcript' })
  for (const s of segments) {
    const low = (s.flags || []).includes('LOW_CONFIDENCE')
    box.append(el('div', { class: `seg${low ? ' low' : ''}`, title: low ? 'Low confidence: check the recording' : '' }, el('span', { class: 't' }, clock(s.startMs)), el('span', { class: 's' }, s.speaker), el('span', { class: 'x' }, s.text)))
  }
  return box
}

async function select(id) {
  selected = id
  const m = await store.get('meetings', id)
  const box = $('detail')
  if (!m) {
    box.hidden = true
    return
  }
  box.hidden = false
  const bytes = await store.audioBytes(id)
  const installed = (await models.installed()).filter((x) => x.role === 'asr')
  const t = m.refined || m.live
  const modelPick = el('select', { id: 'retranscribe-model' }, installed.map((x) => el('option', { value: x.id }, x.id)))
  box.replaceChildren(
    el('h2', {}, m.title),
    el('dl', { class: 'kv' },
      el('dt', {}, 'Started'), el('dd', {}, ukDate(m.startedAt)),
      el('dt', {}, 'Length'), el('dd', {}, clock(m.durationMs || 0)),
      el('dt', {}, 'Privacy'), el('dd', {}, PRIVACY[m.privacyMode]),
      el('dt', {}, 'Audio on this computer'), el('dd', {}, m.audioDeleted ? 'Deleted' : mb(bytes)),
      el('dt', {}, 'Transcript'), el('dd', {}, m.refined ? `Refined with ${m.refined.model}` : m.live ? `Live draft (${m.live.model}); refined pass pending` : 'Not yet'),
      el('dt', {}, 'Aillium'), el('dd', {}, m.remoteId ? el('a', { href: `${PORTAL}/meetings/${m.remoteId}`, target: '_blank', rel: 'noopener' }, 'Open in Aillium') : m.syncError || 'Not synced'),
      m.interruptions?.length ? [el('dt', {}, 'Gaps'), el('dd', {}, m.interruptions.map((i) => `${clock(i.fromMs)} ${i.reason}`).join('; '))] : null,
      m.transcribeError ? [el('dt', {}, 'Transcription'), el('dd', {}, m.transcribeError)] : null,
    ),
    m.progress ? el('p', { class: 'hint' }, `Transcribing with ${m.progress.model}: ${m.progress.done} of ${m.progress.total} parts`) : null,
    el('div', { class: 'row' },
      installed.length && !m.audioDeleted ? [modelPick, el('button', { disabled: m.status === 'TRANSCRIBING' || m.status === 'RECORDING', onclick: () => send('meetings:page:refine', { meetingId: id, modelId: modelPick.value }).then(refresh, (e) => banner(e.message)) }, m.refined ? 'Transcribe again' : 'Transcribe now')] : null,
      m.status === 'TRANSCRIBING' ? el('button', { onclick: () => send('meetings:page:cancelTranscription', { meetingId: id }) }, 'Cancel') : null,
      el('button', { onclick: () => send('meetings:page:sync', { meetingId: id }).then(refresh, (e) => banner(e.message)) }, 'Sync now'),
      el('button', { disabled: m.privacyMode === 'PRIVATE' || !t, title: m.privacyMode === 'PRIVATE' ? 'Private meetings are never sent to a cloud model' : '', onclick: () => send('meetings:page:analyse', { meetingId: id }).then(() => banner('Aillium is preparing the summary, minutes and actions. They appear in Aillium Meetings.'), (e) => banner(e.message)) }, 'Summarise in Aillium'),
      t ? el('button', { onclick: () => exportText(m, t) }, 'Export transcript') : null,
      !m.audioDeleted && bytes ? el('button', { class: 'danger', onclick: () => deleteAudio(m) }, 'Delete audio') : null,
      el('button', { class: 'danger', onclick: () => deleteMeeting(m) }, 'Delete from this computer'),
    ),
    t ? segmentsView(t.segments) : el('p', { class: 'hint' }, installed.length ? 'No transcript yet.' : 'Install a speech model in Local Intelligence to transcribe this meeting on this computer.'),
  )
}

function exportText(m, t) {
  const lines = [`${m.title}`, `${ukDate(m.startedAt)}`, '', ...t.segments.map((s) => `[${clock(s.startMs)}] ${s.speaker}: ${s.text}`)]
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain' }))
  el('a', { href: url, download: `${m.title.replace(/[^\w -]+/g, '').slice(0, 60) || 'meeting'}.txt` }).click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

async function deleteAudio(m) {
  if (!confirm('Delete the audio for this meeting from this computer? The transcript is kept.')) return
  await store.deleteAudio(m.id)
  await store.updateMeeting(m.id, (x) => {
    x.audioDeleted = true
  })
  await send('meetings:page:sync', { meetingId: m.id }).catch(() => {})
  await refresh()
}

async function deleteMeeting(m) {
  if (!confirm('Delete this meeting, its audio and transcript from this computer? Anything already in Aillium stays there until you delete it in Aillium.')) return
  await store.deleteMeeting(m.id)
  selected = null
  $('detail').hidden = true
  await refresh()
}

$('grant-mic').addEventListener('click', async () => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    for (const tr of s.getTracks()) tr.stop()
    banner('')
    $('grant-mic').textContent = 'Microphone allowed'
    $('grant-mic').disabled = true
  } catch {
    banner('Chrome blocked the microphone for Aillium. Allow it from the address bar icon and try again.')
  }
})

$('start-mic').addEventListener('click', async () => {
  try {
    await send('meetings:startMic', { options: { title: $('mic-title').value.trim() || undefined } })
    banner('')
    await refresh()
  } catch (e) {
    banner(e.message)
  }
})

// ---------- Local Intelligence ----------
const downloads = new Map()

async function renderLocal() {
  const cap = await models.deviceCapabilities()
  const measured = await store.setting('measuredWith', null)
  $('device').replaceChildren(
    ...[
      ['Memory', `${cap.memoryMb >= 8192 ? 'at least ' : ''}${Math.round(cap.memoryMb / 1024)} GB`],
      ['Processor threads', cap.cores],
      ['Free space for models', mb(cap.storageMb * 1048576)],
      ['Battery', cap.batteryPercent == null ? 'Not reported' : `${cap.batteryPercent}%${cap.charging ? ', charging' : ''}`],
      ['Speed', cap.measuredRtf ? `${cap.measuredRtf.toFixed(2)}× real time with ${measured?.model}${measured?.synthetic ? ' (test audio)' : ''}` : 'Not measured yet'],
      ['Parallel processing', self.crossOriginIsolated ? 'On' : 'Off (single thread)'],
    ].flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, String(v))]),
  )
  let cat = await store.setting('catalogue', null)
  try {
    const ctx = await api.context()
    cat = ctx.models
    await store.setSetting('catalogue', cat)
    await store.setSetting('serverPrivacy', ctx.privacyMode)
    await store.setSetting('account', { user: ctx.user, organisation: ctx.organisation })
  } catch (e) {
    if (!cat) {
      $('model-list').replaceChildren(el('li', {}, el('span', { class: 'hint' }, `${e.message} The model list comes from Aillium so your business controls which models are allowed.`)))
      return
    }
  }
  const have = new Map((await models.installed()).map((m) => [m.id, m]))
  const usable = cat.models.filter(models.runsInChrome)
  const choice = models.chooseModel(usable.filter((e) => have.has(e.id)), cap, (await chrome.storage.local.get('meetingsProfile')).meetingsProfile || 'AUTOMATIC', cat.maxProfile)
  $('plan').textContent = choice.deferred
    ? `Live draft: ${choice.live?.id || 'off'}${choice.live ? '' : ` (${choice.reason})`}. After the meeting: ${choice.deferred.id}.`
    : choice.reason
  const list = $('model-list')
  list.replaceChildren()
  for (const e of usable) {
    const inst = have.get(e.id)
    const partial = inst ? 0 : await models.partialBytes(e)
    const dl = downloads.get(e.id)
    list.append(
      el('li', {},
        el('div', { class: 'grow' },
          el('b', {}, e.family || e.id), ' ', el('span', { class: 'hint' }, `${e.role === 'vad' ? 'Speech detection' : (e.profile || '').replace('_', ' ').toLowerCase()} · ${mb(models.modelBytes(e))} · ${e.licence?.name}`),
          el('div', { class: 'hint' }, e.benchmark ? `Test set: ${(e.benchmark.wer * 100).toFixed(1)}% word errors, ${e.benchmark.rtf.toFixed(2)}× real time on a reference CPU` : 'Not benchmarked yet'),
        ),
        dl ? el('progress', { max: dl.total, value: dl.bytes }) : null,
        inst ? el('span', { class: 'pill ok' }, 'Installed') : partial ? el('span', { class: 'pill warn' }, `${mb(partial)} downloaded`) : null,
        inst
          ? el('button', { class: 'danger', onclick: async () => { await models.remove(e); await send('meetings:page:unload').catch(() => {}); void renderLocal() } }, 'Delete')
          : dl
            ? el('button', { onclick: () => dl.ctl.abort() }, 'Pause')
            : el('button', { class: 'primary', onclick: () => startDownload(e) }, partial ? 'Resume' : 'Download'),
      ),
    )
  }
}

function startDownload(entry) {
  const ctl = new AbortController()
  const state = { ctl, bytes: 0, total: models.modelBytes(entry) }
  downloads.set(entry.id, state)
  let last = 0
  models
    .download(entry, {
      signal: ctl.signal,
      onProgress: (p) => {
        state.bytes = p.bytes
        if (Date.now() - last > 1000) {
          last = Date.now()
          void renderLocal()
        }
      },
    })
    .then(() => banner(''), (e) => e.name !== 'AbortError' && banner(e.message))
    .finally(() => {
      downloads.delete(entry.id)
      void renderLocal()
    })
  void renderLocal()
}

$('measure').addEventListener('click', async () => {
  $('measure-out').textContent = 'Measuring…'
  try {
    const r = await send('meetings:page:measure')
    $('measure-out').textContent = `${r.rtf.toFixed(2)}× real time with ${r.model}`
  } catch (e) {
    $('measure-out').textContent = e.message
  }
  void renderLocal()
})

$('quick-setup').addEventListener('click', async () => {
  const btn = $('quick-setup')
  btn.disabled = true
  try {
    $('measure-out').textContent = 'Checking model catalogue…'
    const ctx = await api.context()
    await store.setSetting('catalogue', ctx.models)
    await store.setSetting('serverPrivacy', ctx.privacyMode)
    await store.setSetting('account', { user: ctx.user, organisation: ctx.organisation })
    const usable = ctx.models.models.filter(models.runsInChrome)
    const vadEntry = usable.find((e) => e.role === 'vad')
    const starterAsr =
      usable.find((e) => e.id === 'whisper-tiny') ||
      usable.filter((e) => e.role === 'asr').sort((a, b) => models.modelBytes(a) - models.modelBytes(b))[0]
    for (const entry of [vadEntry, starterAsr].filter(Boolean)) {
      if (await models.isInstalled(entry.id)) continue
      $('measure-out').textContent = `Downloading ${entry.family || entry.id}…`
      await models.download(entry, {
        onProgress: (p) => {
          $('measure-out').textContent = `Downloading ${entry.family || entry.id}: ${mb(p.bytes)} of ${mb(p.total)}…`
        },
      })
      await renderLocal()
    }
    $('measure-out').textContent = 'Measuring device speed…'
    const r = await send('meetings:page:measure')
    $('measure-out').textContent = `Ready to record — ${r.rtf.toFixed(2)}× real time with ${r.model}`
    banner('')
  } catch (e) {
    banner(e.message)
    $('measure-out').textContent = e.message
  } finally {
    btn.disabled = false
    void renderLocal()
  }
})

// ---------- Settings ----------
async function renderSettings() {
  const s = await chrome.storage.local.get(['meetingsPrivacy', 'meetingsProfile', 'meetingsMic', 'meetingsLanguage', 'meetingsRetainDays', 'ailliumApi'])
  $('set-privacy').value = s.meetingsPrivacy || 'STANDARD'
  $('set-profile').value = s.meetingsProfile || 'AUTOMATIC'
  $('set-language').value = s.meetingsLanguage || 'en'
  $('set-mic').checked = s.meetingsMic !== false
  $('set-retain').checked = s.meetingsRetainDays === 30
  $('set-api').value = s.ailliumApi || ''
  const conn = await api.connection()
  const acct = await store.setting('account', null)
  const server = await store.setting('serverPrivacy', null)
  $('account').replaceChildren(
    el('dt', {}, 'Paired'), el('dd', {}, conn.paired ? 'Yes' : 'No, add a pairing code in the extension options'),
    acct ? [el('dt', {}, 'Account'), el('dd', {}, `${acct.user?.name || ''}${acct.organisation ? `, ${acct.organisation}` : ''}`)] : null,
    server ? [el('dt', {}, 'Business minimum privacy'), el('dd', {}, PRIVACY[server])] : null,
  )
}

$('save-settings').addEventListener('click', async () => {
  try {
    const apiValue = $('set-api').value.trim()
    if (apiValue) api.validApi(apiValue)
    await chrome.storage.local.set({
      meetingsPrivacy: $('set-privacy').value,
      meetingsProfile: $('set-profile').value,
      meetingsLanguage: $('set-language').value,
      meetingsMic: $('set-mic').checked,
      meetingsRetainDays: $('set-retain').checked ? 30 : null,
      ailliumApi: apiValue ? api.validApi(apiValue) : '',
    })
    $('settings-out').textContent = 'Saved.'
  } catch (e) {
    $('settings-out').textContent = e.message
  }
})

// ---------- Live refresh ----------
async function refresh() {
  await renderRecorder()
  await renderList()
  if (selected) await select(selected)
}
let pending = false
store.onChange(() => {
  if (pending) return
  pending = true
  setTimeout(() => {
    pending = false
    void refresh()
  }, 500)
})
setInterval(() => void renderRecorder(), 1000)

;(async () => {
  const err = await store.setting('lastError', null)
  const hash = location.hash.replace(/^#/, '')
  if (hash === 'error' && err) banner(err.message)
  if (err) await store.setSetting('lastError', null)
  if (hash === 'local' || hash === 'settings') activateTab(hash)
  void chrome.action.setBadgeText({ text: '' })
  await refresh()
  const state = await send('meetings:page:state').catch(() => ({}))
  if (state.recording) void chrome.action.setBadgeText({ text: 'REC' })
})()
