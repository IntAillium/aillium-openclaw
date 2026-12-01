// Lightweight content script that lets Aillium Portal detect Aillium Bridge
// and automatically pair it on user action without exposing the pairing code.

const CHANNEL = 'aillium-bridge-portal'

function postToPage(payload) {
  window.postMessage(
    {
      channel: CHANNEL,
      direction: 'ext-to-page',
      ...payload,
    },
    window.location.origin,
  )
}

async function handlePageMessage(event) {
  if (event.source !== window) return
  const msg = event.data
  if (!msg || msg.channel !== CHANNEL || msg.direction !== 'page-to-ext') return

  const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined
  const action = msg.action

  if (action === 'ping' || action === 'status') {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'ailliumBridgePortalStatus' })
      postToPage({
        requestId,
        ok: true,
        data: res || { installed: true, version: chrome.runtime.getManifest().version, paired: false, connected: false, stopped: false, tabs: 0 },
      })
    } catch (err) {
      postToPage({
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    return
  }

  if (action === 'pair') {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'ailliumBridgePortalPair',
        pairingCode: msg.pairingCode,
        serverUrl: msg.serverUrl,
        apiUrl: msg.apiUrl,
      })
      if (!res?.ok) {
        postToPage({
          requestId,
          ok: false,
          error: res?.error || 'Could not pair Aillium Bridge.',
        })
        return
      }
      postToPage({
        requestId,
        ok: true,
        data: { connected: Boolean(res.connected), paired: true },
      })
    } catch (err) {
      postToPage({
        requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

window.addEventListener('message', (event) => {
  void handlePageMessage(event)
})

postToPage({
  event: 'ready',
  version: chrome.runtime.getManifest().version,
})
