import { useEffect } from 'react'
import { useSettingsStore } from './features/settings/settingsStore'
import SkipLink from './shared/components/SkipLink'
import ShareViewer from './features/share/ShareViewer'
import MobileQuickCheck from './features/mobile/MobileQuickCheck'
import { isMobileRoute } from './features/mobile/mobileRoute'
import Shell from './shared/navigation/Shell'
import { useJobCompletionNotifications } from './shared/notifications/useJobCompletionNotifications'

/** The app itself. Whoever opens a link gets nothing of it, not even its news. */
function OwnApp() {
  // Job-completion notifications (toast + desktop when tab is hidden), #380.
  useJobCompletionNotifications()
  /* Phone-sized quick-check view (#364) — bypasses the desktop shell. */
  return isMobileRoute(window.location.pathname) ? <MobileQuickCheck /> : <Shell />
}

export default function App() {
  // Carry the in-app "Reduced motion" setting to CSS and to the scene's camera.
  const reducedMotion = useSettingsStore((s) => s.reducedMotion)
  useEffect(() => {
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion))
  }, [reducedMotion])

  return (
    <>
      <SkipLink />
      {window.location.pathname.startsWith('/view/share/') ? <ShareViewer /> : <OwnApp />}
    </>
  )
}
