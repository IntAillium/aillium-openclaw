# Aillium for Chrome

Lets Aillium work in your own Chrome (with your logins) instead of its own browser.

- Aillium opens its tabs in a purple **Aillium** tab group.
- Every page shows whether Aillium is in control, needs a decision, or has let go.
- Final steps (pay, send, submit, delete) wait for your approval in Aillium.
- **Stop**: right-click the toolbar icon, or use the options page. Aillium lets go of every tab and stays
  disconnected until you turn it back on.

## Install (unpacked, for now)

1. Chrome → `chrome://extensions` → turn on Developer mode → Load unpacked → pick this folder.
2. In Aillium, open Settings → Connect Chrome → Create pairing code.
3. Paste the code into the extension's options page and click Save and connect.

The extension connects out to `wss://<aillium runtime>/api/aillium/chrome/connect`. Nothing listens on your
computer.

## Local OpenClaw (advanced)

Leave the pairing code empty to use a local OpenClaw relay (`http://127.0.0.1:18792/`) with the gateway
token, as before.

## Meetings (record and transcribe on this computer)

Aillium for Chrome can record a meeting and transcribe it **on this computer**. Audio never leaves Chrome; only
the transcript text (and only when the meeting's privacy mode allows it) is sent to Aillium.

Before loading the unpacked extension, fetch the pinned speech runtime once (ONNX Runtime Web, MIT, checksum-verified):

```bash
node assets/chrome-extension/meetings/tools/fetch-runtime.mjs
```

- **Online meeting** (Teams, Google Meet, Zoom web, Lark): on the meeting tab, right-click the page and choose
  **Record this meeting with Aillium**, or press `Alt+Shift+M`. The tab stays audible. The tab and your microphone
  are recorded as separate channels.
- **In-person meeting**: right-click the toolbar icon, **Open Aillium Meetings**, then **Record with microphone**.
- **Local Intelligence** lists the speech models your business allows (from Aillium). Downloads resume and every
  file is checked against the published SHA-256 before use. **Measure this device** lets Automatic mode decide
  whether a live draft is possible; otherwise transcription runs after the meeting.
- **Privacy**: Private (transcript stays here, Aillium gets title and times only), Standard, or Restricted
  (personal details removed and confidential parts withheld before any AI sees it). The business can set a stricter
  minimum.
- Recordings survive a Chrome crash: audio is written every few seconds, and an interrupted meeting is kept and
  marked with the gap.
- Delete audio, a meeting, or all models from the Meetings page at any time.

Meetings use the same pairing code as browser control, against `https://api.aillium.cloud` (change it under
Meetings, Settings). If the code is revoked in Aillium, sync stops immediately.

Limits today: Chrome runs the Whisper family only (Parakeet and Moonshine run on Illium and desktop); speakers
inside the tab audio are not separated yet (the tab is "Speaker 2"); vocabulary biasing is not used yet.
