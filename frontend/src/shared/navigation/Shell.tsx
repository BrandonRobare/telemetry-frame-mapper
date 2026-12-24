import { useCallback, useEffect, useState, lazy, Suspense } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ErrorBoundary } from '../../ErrorBoundary'
import ImportModal from '../../features/import/ImportModal'
import { useSettingsStore } from '../../features/settings/settingsStore'
import { SkeletonCard } from '../components/Skeleton'
import { ToastStack } from '../components/ToastStack'
import { fade, tabTransition } from '../motion'
import { usePipelineStatus } from '../pipeline/usePipelineStatus'
import { useMapStore } from '../stores/mapStore'
import { PanelSwitch } from './PanelSwitch'
import { PLACES, SCREENS, availableScreen, isScreenId, screenFromUrl, writeScreenToUrl, type ScreenId } from './screens'
import { SessionHeader } from './SessionHeader'
import { TopBar } from './TopBar'
import { restoreSelection, useSelection } from './useSelection'

// Screen modules load on demand (#594): a static import pulled the 230 kB `maps`
// chunk onto /mobile and the share viewer, neither of which renders a map.
const OverviewTab = lazy(() => import('../../features/overview/OverviewTab'))
const MapTab = lazy(() => import('../../features/map/MapTab'))
const GpsSyncTab = lazy(() => import('../../features/gps-sync/GpsSyncTab'))
const ReviewTab = lazy(() => import('../../features/review/ReviewTab'))
const ExportTab = lazy(() => import('../../features/export/ExportTab'))
const PlanTab = lazy(() => import('../../features/plan/PlanTab'))
const SessionLogTab = lazy(() => import('../../features/session-log/SessionLogTab'))
const ChecklistTab = lazy(() => import('../../features/checklist/ChecklistTab'))
const ReconstructSection = lazy(() => import('../../features/reconstruct/ReconstructSection'))
const JobsTab = lazy(() => import('../../features/jobs/JobsTab'))
const StorageTab = lazy(() => import('../../features/storage/StorageTab'))
const SplatViewerTab = lazy(() => import('../../features/splat/SplatViewerTab'))
const CompareTab = lazy(() => import('../../features/compare/CompareTab'))
const SettingsTab = lazy(() => import('../../features/settings/SettingsTab'))
const ProjectsPage = lazy(() => import('../../features/sessions/ProjectsPage'))

/* Announced, not silent: a screen reader hears the screen is loading rather than
   landing in an empty region while the chunk arrives. */
function ScreenLoading() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="flex flex-1 p-4">
      <span className="sr-only">Loading tab…</span>
      <SkeletonCard style={{ flex: 1 }} />
    </div>
  )
}

function renderScreen(screen: ScreenId, onImport: () => void) {
  switch (screen) {
    case 'overview': return <OverviewTab onImport={onImport} />
    case 'map': return <MapTab onImport={onImport} />
    case 'gps-sync': return <GpsSyncTab />
    case 'review': return <ReviewTab />
    case 'plan': return <PlanTab />
    case 'export': return <ExportTab />
    case 'session-log': return <SessionLogTab />
    case 'checklist': return <ChecklistTab />
    case 'reconstruct': return <ReconstructSection />
    case 'jobs': return <JobsTab />
    case 'storage': return <StorageTab />
    case 'splat': return <SplatViewerTab />
    case 'compare': return <CompareTab />
    case 'settings': return <SettingsTab />
    case 'projects': return <ProjectsPage onImport={onImport} />
  }
}

function initialScreen(): ScreenId {
  const { defaultTab, lastActiveTab } = useSettingsStore.getState()
  const saved: unknown = lastActiveTab ?? defaultTab
  return screenFromUrl() ?? (isScreenId(saved) ? saved : 'overview')
}

const isSessionScreen = (screen: ScreenId) => PLACES[SCREENS[screen].place].session

/** The desktop app: navigation, the selected session and the open screen. */
export default function Shell() {
  // Before anything reads the store, so no "pick the newest" rule runs first.
  useState(restoreSelection)
  const [screen, setScreen] = useState(initialScreen)
  const [sessionScreen, setSessionScreen] = useState<ScreenId>(() => (isSessionScreen(screen) ? screen : 'overview'))
  const [showImport, setShowImport] = useState(false)
  // Per-field selectors: a bare `useMapStore()` re-rendered the app on every store write (#664).
  const requestedTab = useMapStore((s) => s.requestedTab)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setLastActiveTab = useSettingsStore((s) => s.setLastActiveTab)
  const status = usePipelineStatus(sessionId)
  useSelection()
  // A link or a saved screen can name one the session's source does not have.
  const shown = availableScreen(screen, status.source)

  const show = useCallback((next: ScreenId) => {
    setScreen(next)
    if (isSessionScreen(next)) setSessionScreen(next)
  }, [])

  const select = useCallback((next: ScreenId) => {
    show(next)
    setLastActiveTab(next)
    writeScreenToUrl(next)
  }, [show, setLastActiveTab])

  // Keep the screen linkable: reflect it in the address (which also rewrites an old
  // `?tab=` link) and follow back/forward.
  useEffect(() => {
    writeScreenToUrl(screen)
    const onPop = () => {
      const fromUrl = screenFromUrl()
      if (fromUrl) show(fromUrl)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
    // Mount-only: later address writes go through `select`.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-running on screen would repeat select's write
  }, [])

  useEffect(() => {
    if (!isScreenId(requestedTab)) return
    queueMicrotask(() => {
      select(requestedTab)
      setRequestedTab(null)
    })
  }, [requestedTab, select, setRequestedTab])

  useEffect(() => {
    if (shown !== screen) writeScreenToUrl(shown)
  }, [shown, screen])

  const openImport = () => setShowImport(true)

  return (
    <div className="fm-app flex flex-col" style={{ height: '100vh', background: 'var(--bg)' }}>
      <TopBar screen={shown} sessionScreen={sessionScreen} status={status} onSelect={select} onImport={openImport} />
      {isSessionScreen(shown) && (
        <SessionHeader screen={shown} status={status} onSelect={select} onImport={openImport} />
      )}

      <main id="main" tabIndex={-1} className="flex flex-col flex-1 min-h-0 overflow-hidden">
        <PanelSwitch screen={shown} source={status.source} onSelect={select} />
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={shown}
            className="flex flex-1 min-h-0 overflow-hidden"
            variants={fade}
            initial="initial"
            animate="animate"
            exit="exit"
            transition={tabTransition}
          >
            {/*
              Per-screen boundary (#649): a throw in one screen degrades to an inline
              panel instead of blanking the app. Keyed by screen, so switching away
              discards a caught error. Not by session: that would remount every
              screen on every session change, dropping scroll, form and panel state.
            */}
            <ErrorBoundary key={shown} inline>
              {/* Inside the keyed boundary (#594), so a chunk-load failure stays in it. */}
              <Suspense fallback={<ScreenLoading />}>{renderScreen(shown, openImport)}</Suspense>
            </ErrorBoundary>
          </motion.div>
        </AnimatePresence>
      </main>
      <ToastStack />
      <ImportModal open={showImport} onClose={() => setShowImport(false)} />
    </div>
  )
}
