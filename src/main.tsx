import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import toast from 'react-hot-toast'
import './index.css'
import App from './App.tsx'
import { clearAppCacheAndReload } from './lib/appCache'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Check at most every 30 minutes. Do NOT check/reload on every visibility
// change: switching to another app and back must never discard the operator's
// selected delivery boy or scanned bills.
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000
let updatePromptShown = false

/**
 * Reliable "update now" action.
 *
 * Calling only the workbox updateSW(true) can silently do nothing on some
 * phones: the waiting worker may already be gone, or it never took control, so
 * the page just stays on the old bundle. Clearing the downloaded app shell and
 * navigating with a cache-busting key guarantees the fresh build is fetched.
 *
 * It deliberately preserves localStorage / sessionStorage / IndexedDB, so login,
 * saved bills, drafts and offline records survive.
 */
function reloadForAppUpdate(): void {
  updatePromptShown = false
  toast.dismiss('sw-update-ready')
  toast.loading('Updating app…', { id: 'sw-update-reload' })
  void clearAppCacheAndReload().catch((err) => {
    toast.error(
      err instanceof Error
        ? err.message
        : 'Could not reload the app. Check your connection and try again.',
      { id: 'sw-update-reload' }
    )
  })
}

registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return
    const checkForUpdate = () => {
      registration.update().catch(() => {})
    }
    window.setTimeout(checkForUpdate, 30_000)
    window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS)
  },
  onNeedRefresh() {
    if (updatePromptShown) return
    updatePromptShown = true

    toast(
      (t) => (
        <span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontWeight: 600 }}>New version ready</span>
          <button
            type="button"
            onClick={() => {
              toast.dismiss(t.id)
              updatePromptShown = false
            }}
            style={{
              background: 'transparent',
              color: '#cbd5e1',
              border: '1px solid rgba(255,255,255,0.25)',
              borderRadius: 8,
              padding: '6px 8px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            Later
          </button>
          <button
            type="button"
            onClick={reloadForAppUpdate}
            style={{
              background: '#f59e0b',
              color: '#0f172a',
              border: 0,
              borderRadius: 8,
              padding: '6px 10px',
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            Reload
          </button>
        </span>
      ),
      { duration: Infinity, id: 'sw-update-ready' }
    )
  },
})

// The scanner can detect that the cached bundle calls a retired AI model. The
// explicit Reload button it shows dispatches this event so we replace the old
// app shell and reload with the current bundle.
window.addEventListener('bgcls-app-update-required', reloadForAppUpdate)
