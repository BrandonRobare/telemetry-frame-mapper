import ReadError from '../components/ReadError'
import { useCallback, useEffect, useState, lazy, Suspense } from 'react'
import { ErrorBoundary } from '../../ErrorBoundary'
import ImportModal from '../../features/import/ImportModal'
import { useSettingsStore } from '../../features/settings/settingsStore'
import { ToastStack } from '../components/ToastStack'
import type { CaptureSource } from '../pipeline/stages'
import { usePipelineStatus } from '../pipeline/usePipelineStatus'
import { useSessionSource } from '../pipeline/useSessionSource'
import { useMapStore } from '../stores/mapStore'
import { ScreenLoading, ViewLoading } from './ScreenLoading'
import { PLACES, SCREENS, availableScreen, isScreenId, screenFromUrl, writeScreenToUrl, type ScreenId } from './screens'
import { TopBar } from './TopBar'
import { restoreSelection, useSelection } from './useSelection'
import ViewSection from './ViewSection'

// Screen modules load on demand (#594): a static import pulled the 230 kB `maps`
// chunk onto /mobile and the share viewer, neither of which renders a map.
const OverviewTab = lazy(() => import('../../features/overview/OverviewTab'))
const GpsSyncTab = lazy(() => import('../../features/gps-sync/GpsSyncTab'))
const ClipsTab = lazy(() => import('../../features/tesla/ClipsTab'))
const ReviewTab = lazy(() => import('../../features/review/ReviewTab'))
const ExportTab = lazy(() => import('../../features/export/ExportTab'))
const PlanTab = lazy(() => import('../../features/plan/PlanTab'))
const SessionLogTab = lazy(() => import('../../features/session-log/SessionLogTab'))
const ChecklistTab = lazy(() => import('../../features/checklist/ChecklistTab'))
const ReconstructSection = lazy(() => import('../../features/reconstruct/ReconstructSection'))
const JobsTab = lazy(() => import('../../features/jobs/JobsTab'))
const CompareTab = lazy(() => import('../../features/compare/CompareTab'))
const SettingsTab = lazy(() => import('../../features/settings/SettingsTab'))
const ProjectsPage = lazy(() => import('../../features/sessions/ProjectsPage'))

function renderScreen(screen: ScreenId, source: CaptureSource | undefined, openImport: (kind: CaptureSource) => void) {
  const onImport = () => openImport('drone')
  switch (screen) {
    case 'overview': return <OverviewTab onImport={openImport} />
    case 'splat':
    case 'map':
    case 'side-by-side':
    case 'route': return <ViewSection screen={screen} onImport={onImport} />
    case 'gps-sync': return <GpsSyncTab />
    case 'review': return source === 'tesla' ? <ClipsTab /> : <ReviewTab />
    case 'plan': return <PlanTab />
    case 'export': return <ExportTab />
    case 'session-log': return <SessionLogTab />
    case 'checklist': return <ChecklistTab />
    case 'reconstruct': return <ReconstructSection />
    case 'jobs': return <JobsTab />
    case 'compare': return <CompareTab />
    case 'settings':
    case 'storage': return <SettingsTab storage={screen === 'storage'} />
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
  const [importing, setImporting] = useState<CaptureSource | null>(null)
  // Per-field selectors: a bare `useMapStore()` re-rendered the app on every store write (#664).
  const requestedTab = useMapStore((s) => s.requestedTab)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setLastActiveTab = useSettingsStore((s) => s.setLastActiveTab)
  const status = usePipelineStatus(sessionId)
  const selection = useSelection()
  const findingSession = isSessionScreen(screen) && sessionId === null && selection.loading
  const readFailed = (findingSession && selection.failed) || (isSessionScreen(screen) && status.sessionFailed)
  const source = useSessionSource()
  // A link or a saved screen can name one the session's source does not have.
  // Until the source is known the screen stays as asked, so its address is not rewritten.
  const shown = source === undefined || status.sessionFailed ? screen : availableScreen(screen, status.source)

  const select = useCallback((next: ScreenId) => {
    setScreen(next)
    setLastActiveTab(next)
    writeScreenToUrl(next)
    // In a low window the page scrolls, and a new screen starts at its top.
    document.documentElement.scrollTop = 0
  }, [setLastActiveTab])

  // Keep the screen linkable: reflect it in the address (which also rewrites an old
  // `?tab=` link) and follow back/forward.
  useEffect(() => {
    writeScreenToUrl(screen)
    const onPop = () => {
      const fromUrl = screenFromUrl()
      if (fromUrl) setScreen(fromUrl)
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

  // View's panels share one frame, and Settings and Storage another, so switching between
  // them does not remount it.
  const { place } = SCREENS[shown]
  const frame = place === 'view' || place === 'settings' ? place : shown
  const loading = place === 'view' ? <ViewLoading /> : <ScreenLoading />

  return (
    <div className="fm-app">
      <TopBar screen={shown} status={status} findingSession={sessionId === null && selection.loading} onSelect={select} onImport={() => setImporting('drone')} />

      <main id="main" tabIndex={-1}>
        {/*
          Per-screen boundary (#649): a throw in one screen degrades to an inline
          panel instead of blanking the app. Keyed by screen, so switching away
          discards a caught error. Not by session: that would remount every
          screen on every session change, dropping scroll, form and panel state.
        */}
        <ErrorBoundary key={frame} inline>
          {/* Inside the keyed boundary (#594), so a chunk-load failure stays in it. */}
          <Suspense fallback={loading}>
            {/* A session screen waits for the source, so it asks only for what that has. */}
            {readFailed ? <ReadError /> : findingSession || (source === undefined && isSessionScreen(shown))
              ? loading
              : renderScreen(shown, source, setImporting)}
          </Suspense>
        </ErrorBoundary>
      </main>
      <ToastStack />
      {importing && <ImportModal kind={importing} onClose={() => setImporting(null)} />}
    </div>
  )
}
