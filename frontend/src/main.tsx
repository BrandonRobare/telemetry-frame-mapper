import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MotionConfig } from 'framer-motion'
import '@fontsource-variable/space-grotesk/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { useMapStore } from './shared/stores/mapStore'

if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).setSession =
    (id: number) => useMapStore.getState().setSession(id)
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
})

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <MotionConfig reducedMotion="user">
        <App />
      </MotionConfig>
    </QueryClientProvider>
  </ErrorBoundary>,
)

// App-shell service worker for the PWA quick-check view (#364). Production-only:
// registering it in dev fights Vite's HMR module graph. The ?v= is what makes a
// release install a new worker with a fresh cache name (#588).
declare const __APP_VERSION__: string
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`/sw.js?v=${__APP_VERSION__}`).catch(() => {
      // Best-effort: the app works fully without it, just without shell caching.
    })
  })
}
