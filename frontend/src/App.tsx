import { useEffect } from 'react'
import { MotionGlobalConfig, useReducedMotion } from 'framer-motion'
import { useSettingsStore } from './features/settings/settingsStore'
import SkipLink from './shared/components/SkipLink'
import ShareViewer from './features/share/ShareViewer'
import MobileQuickCheck from './features/mobile/MobileQuickCheck'
import { isMobileRoute } from './features/mobile/mobileRoute'
import Shell from './shared/navigation/Shell'
import { useJobCompletionNotifications } from './shared/notifications/useJobCompletionNotifications'

export default function App() {
  // Job-completion notifications (toast + desktop when tab is hidden), #380.
  useJobCompletionNotifications()

  // Carry the in-app "Reduced motion" setting to CSS (the root attribute) and to
  // framer-motion, which otherwise animates regardless.
  const reducedMotion = useSettingsStore((s) => s.reducedMotion)
  const systemReducedMotion = useReducedMotion()
  useEffect(() => {
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion))
    MotionGlobalConfig.skipAnimations = reducedMotion || !!systemReducedMotion
  }, [reducedMotion, systemReducedMotion])

  return (
    <>
      <SkipLink />
      {/* Public share viewer — strip operator UI entirely. */}
      {window.location.pathname.startsWith('/view/share/') ? (
        <ShareViewer />
      ) : isMobileRoute(window.location.pathname) ? (
        /* Phone-sized quick-check view (#364) — bypasses the desktop shell. */
        <MobileQuickCheck />
      ) : (
        <Shell />
      )}
    </>
  )
}
