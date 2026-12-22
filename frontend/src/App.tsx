import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useMapStore } from './shared/stores/mapStore'
import { useSettingsStore } from './features/settings/settingsStore'
import { ErrorBoundary } from './ErrorBoundary'
import LogoMark from './shared/components/LogoMark'
import { ToastStack } from './shared/components/ToastStack'
import { GlassFilters } from './shared/components/GlassFilters'
import ShareViewer from './features/share/ShareViewer'
import MobileQuickCheck from './features/mobile/MobileQuickCheck'
import { isMobileRoute } from './features/mobile/mobileRoute'
import { SkeletonCard } from './shared/components/Skeleton'

// Tab modules load on demand (#594). Measured before changing anything: the
// static graph pulled the 230 kB `maps` chunk (leaflet, via MapTab/PlanTab/
// CompareTab/MiniLeafletPane) onto /mobile and the share viewer, neither of
// which renders a map. `three`, `@turf` and the splat library were already
// dynamically imported inside their components, so this only defers what the
// tab boundary itself was holding eager.
const OverviewTab = lazy(() => import('./features/overview/OverviewTab'))
const MapTab = lazy(() => import('./features/map/MapTab'))
const GpsSyncTab = lazy(() => import('./features/gps-sync/GpsSyncTab'))
const ReviewTab = lazy(() => import('./features/review/ReviewTab'))
const ExportTab = lazy(() => import('./features/export/ExportTab'))
const PlanTab = lazy(() => import('./features/plan/PlanTab'))
const SessionLogTab = lazy(() => import('./features/session-log/SessionLogTab'))
const ChecklistTab = lazy(() => import('./features/checklist/ChecklistTab'))
const ReconstructTab = lazy(() => import('./features/reconstruct/ReconstructTab'))
const JobsTab = lazy(() => import('./features/jobs/JobsTab'))
const StorageTab = lazy(() => import('./features/storage/StorageTab'))
const SplatViewerTab = lazy(() => import('./features/splat/SplatViewerTab'))
const CompareTab = lazy(() => import('./features/compare/CompareTab'))
const SettingsTab = lazy(() => import('./features/settings/SettingsTab'))
import { StatusHud } from './shared/components/StatusHud'
import { usePipelineStatus } from './shared/pipeline/usePipelineStatus'
import { useJobCompletionNotifications } from './shared/notifications/useJobCompletionNotifications'
import ImportModal from './features/import/ImportModal'
import SessionPicker from './features/sessions/SessionPicker'
import ProjectPicker from './features/sessions/ProjectPicker'
import { splatBloom, reducedFade, bloomTransition, easeOut } from './shared/motion'
import { getUrlParam, setUrlParam } from './shared/hooks/useUrlState'

type Tab =
  | 'overview'
  | 'map'
  | 'gps-sync'
  | 'review'
  | 'plan'
  | 'export'
  | 'session-log'
  | 'checklist'
  | 'reconstruct'
  | 'jobs'
  | 'storage'
  | 'splat'
  | 'compare'
  | 'settings'

// Ordered to follow the pipeline (Overview → … → Export), then auxiliary tools.
// A divider is drawn in the nav where the group changes (Law of Common Region).
const TABS: { id: Tab; label: string; group: 'pipeline' | 'tools' }[] = [
  { id: 'overview', label: 'Overview', group: 'pipeline' },
  { id: 'map', label: 'Map', group: 'pipeline' },
  { id: 'review', label: 'Review', group: 'pipeline' },
  { id: 'reconstruct', label: 'Reconstruct', group: 'pipeline' },
  { id: 'splat', label: 'Splat Viewer', group: 'pipeline' },
  { id: 'export', label: 'Export', group: 'pipeline' },
  { id: 'plan', label: 'Plan', group: 'tools' },
  { id: 'gps-sync', label: 'GPS Sync', group: 'tools' },
  { id: 'jobs', label: 'Jobs', group: 'tools' },
  { id: 'compare', label: 'Compare', group: 'tools' },
  { id: 'storage', label: 'Storage', group: 'tools' },
  { id: 'session-log', label: 'Session Log', group: 'tools' },
  { id: 'checklist', label: 'Field Checklist', group: 'tools' },
  { id: 'settings', label: 'Settings', group: 'tools' },
]

const PIPELINE_TABS = TABS.filter((t) => t.group === 'pipeline')
const TOOL_TABS = TABS.filter((t) => t.group === 'tools')

/* Announced, not silent: a screen reader hears the tab is loading rather than
   landing in an empty region while the chunk arrives. */
function TabLoading() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="flex flex-1 p-4">
      <span className="sr-only">Loading tab…</span>
      <SkeletonCard style={{ flex: 1 }} />
    </div>
  )
}

function renderTab(tab: Tab, onImport: () => void) {
  switch (tab) {
    case 'overview': return <OverviewTab onImport={onImport} />
    case 'map': return <MapTab onImport={onImport} />
    case 'gps-sync': return <GpsSyncTab />
    case 'review': return <ReviewTab />
    case 'plan': return <PlanTab />
    case 'export': return <ExportTab />
    case 'session-log': return <SessionLogTab />
    case 'checklist': return <ChecklistTab />
    case 'reconstruct': return <ReconstructTab />
    case 'jobs': return <JobsTab />
    case 'storage': return <StorageTab />
    case 'splat': return <SplatViewerTab />
    case 'compare': return <CompareTab />
    case 'settings': return <SettingsTab />
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    const { defaultTab, lastActiveTab } = useSettingsStore.getState()
    const initialTab = getUrlParam('tab') ?? lastActiveTab ?? defaultTab
    return TABS.some((t) => t.id === initialTab) ? (initialTab as Tab) : 'overview'
  })
  const [showImport, setShowImport] = useState(false)
  // Per-field selectors, not `useMapStore()` — a bare call selects the whole
  // state object, which is new on every `set`, so any unrelated store write
  // (e.g. setSyncedViewport at orbit rate) re-rendered the entire app (#664).
  const requestedTab = useMapStore((s) => s.requestedTab)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const selectedSessionId = useMapStore((s) => s.selectedSessionId)
  const selectedProjectId = useMapStore((s) => s.selectedProjectId)
  const status = usePipelineStatus(selectedSessionId)
  // Job-completion notifications (toast + desktop when tab is hidden), #380.
  useJobCompletionNotifications()
  const [toolsOpen, setToolsOpen] = useState(false)
  const toolActive = TOOL_TABS.some((t) => t.id === activeTab)
  const toolsBtnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const reducedMotion = useSettingsStore((s) => s.reducedMotion)
  const setLastActiveTab = useSettingsStore((s) => s.setLastActiveTab)

  const selectTab = useCallback((tab: Tab) => {
    setActiveTab(tab)
    setLastActiveTab(tab)
    setUrlParam('tab', tab)
  }, [setLastActiveTab])

  // Keep the active tab linkable: reflect it in the URL and respond to
  // browser back/forward (or a hand-edited ?tab= param).
  useEffect(() => {
    setUrlParam('tab', activeTab)
    const onPop = () => {
      const fromUrl = getUrlParam('tab')
      if (fromUrl && TABS.some((t) => t.id === fromUrl)) setActiveTab(fromUrl as Tab)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
    // Mount-only: subsequent URL writes flow through selectTab.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-running on activeTab would duplicate selectTab's URL write and re-attach popstate
  }, [])

  useEffect(() => {
    if (!requestedTab || !TABS.some((t) => t.id === requestedTab)) return

    queueMicrotask(() => {
      selectTab(requestedTab as Tab)
      setRequestedTab(null)
    })
  }, [requestedTab, selectTab, setRequestedTab])

  // Reflect the in-app "Reduced motion" setting onto the root so CSS (and the
  // glass effects) honor it, not just the OS-level prefers-reduced-motion.
  useEffect(() => {
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion))
  }, [reducedMotion])

  // Focus the first item when the Tools dropdown opens (keyboard menu pattern).
  useEffect(() => {
    if (toolsOpen) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [toolsOpen])

  function onToolsBtnKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setToolsOpen(true) }
    else if (e.key === 'Escape' && toolsOpen) { e.preventDefault(); setToolsOpen(false) }
  }
  function onMenuKeyDown(e: React.KeyboardEvent) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'Escape') { e.preventDefault(); setToolsOpen(false); toolsBtnRef.current?.focus() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(idx + 1, items.length - 1)]?.focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(idx - 1, 0)]?.focus() }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus() }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus() }
    else if (e.key === 'Tab') { setToolsOpen(false) }
  }

  return (
    <>
      {/* Public share viewer — strip operator UI entirely. */}
      {window.location.pathname.startsWith('/view/share/') ? (
        <ShareViewer />
      ) : isMobileRoute(window.location.pathname) ? (
        /* Phone-sized quick-check view (#364) — bypasses the desktop tab shell. */
        <MobileQuickCheck />
      ) : (
    <div className="fm-app flex flex-col" style={{ height: '100vh', background: 'var(--bg)' }}>
      <GlassFilters />
      {/* Nav bar */}
      <nav
        className="fm-top-nav flex items-stretch shrink-0 relative z-20"
        style={{ background: 'var(--surface)', borderBottom: '1px solid var(--border)', height: 44 }}
      >
        {/* Logo — a live pipeline hex meter; click to open Overview */}
        <button
          onClick={() => selectTab('overview')}
          className="fm-brand flex items-center gap-2 shrink-0 cursor-pointer bg-transparent border-none"
          style={{ padding: '0 20px 0 16px' }}
          title="Pipeline status, open Overview"
        >
          <LogoMark stageStates={selectedSessionId !== null ? status.states : undefined} />
          <span className="fm-brand-text text-sm font-semibold whitespace-nowrap" style={{ color: 'var(--text)', fontFamily: 'var(--font-display)', letterSpacing: '0.01em' }}>
            Telemetry Frame Mapper
          </span>
        </button>

        {/* Pipeline tabs — the always-visible spine */}
        <div className="fm-pipeline-nav flex flex-1 items-stretch min-w-0 overflow-x-auto tg-noscrollbar">
          {PIPELINE_TABS.map((tab) => {
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                onClick={() => selectTab(tab.id)}
                className="relative px-3 text-sm cursor-pointer border-none bg-transparent h-full flex items-center whitespace-nowrap"
                style={{
                  color: active ? 'var(--text)' : 'var(--text-muted)',
                  fontFamily: 'var(--font-display)',
                  transition: 'color var(--dur) var(--ease)',
                }}
              >
                <span className="relative" style={{ zIndex: 1 }}>{tab.label}</span>
                {active && (
                  <motion.div
                    layoutId="activeTabPill"
                    className="tg-glass"
                    style={{
                      position: 'absolute',
                      inset: '0 0',
                      borderRadius: 0,
                      zIndex: 0,
                      background: 'var(--splat-soft), color-mix(in srgb, var(--accent-soft) 55%, transparent)',
                      borderColor: 'transparent',
                      boxShadow: 'inset 0 -2px 0 var(--accent)',
                    }}
                    transition={{ duration: 0.3, ease: easeOut }}
                  />
                )}
              </button>
            )
          })}
        </div>

        {/* Tools — secondary tabs behind a dropdown (keeps the spine uncluttered) */}
        <div className="fm-tools-nav relative flex items-stretch shrink-0">
          <div aria-hidden="true" style={{ alignSelf: 'center', width: 1, height: 20, background: 'var(--border)', margin: '0 6px' }} />
          <button
            ref={toolsBtnRef}
            onClick={() => setToolsOpen((o) => !o)}
            onKeyDown={onToolsBtnKeyDown}
            aria-haspopup="menu"
            aria-expanded={toolsOpen}
            className="relative px-3 text-sm cursor-pointer border-none bg-transparent h-full flex items-center gap-1 whitespace-nowrap"
            style={{ color: toolActive ? 'var(--text)' : 'var(--text-muted)', fontFamily: 'var(--font-display)' }}
          >
            <span className="relative" style={{ zIndex: 1 }}>
              {toolActive ? TOOL_TABS.find((t) => t.id === activeTab)?.label : 'Tools'}
            </span>
            <span className="relative" style={{ zIndex: 1, fontSize: 10, opacity: 0.7 }}>▾</span>
            {toolActive && (
              <span
                aria-hidden="true"
                style={{ position: 'absolute', inset: 0, zIndex: 0, background: 'var(--splat-soft), color-mix(in srgb, var(--accent-soft) 55%, transparent)', boxShadow: 'inset 0 -2px 0 var(--accent)' }}
              />
            )}
          </button>
          {toolsOpen && (
            <>
              <div className="fixed inset-0" style={{ zIndex: 30 }} onClick={() => setToolsOpen(false)} />
              <div
                ref={menuRef}
                role="menu"
                onKeyDown={onMenuKeyDown}
                className="fm-tools-menu absolute"
                style={{ top: '100%', left: 6, zIndex: 31, minWidth: 168, background: 'var(--surface)', border: '1px solid var(--border-strong)', boxShadow: 'var(--shadow-2)', padding: 4 }}
              >
                {TOOL_TABS.map((tab) => {
                  const active = activeTab === tab.id
                  return (
                    <button
                      key={tab.id}
                      role="menuitem"
                      onClick={() => { selectTab(tab.id); setToolsOpen(false) }}
                      className="w-full text-left text-sm cursor-pointer border-none flex items-center"
                      style={{
                        padding: '7px 10px',
                        fontFamily: 'var(--font-display)',
                        color: active ? 'var(--accent-strong)' : 'var(--text)',
                        background: active ? 'var(--accent-soft)' : 'transparent',
                      }}
                      onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = 'var(--surface-2)' }}
                      onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent' }}
                    >
                      {tab.label}
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>

        {/* Project picker */}
        <div className="fm-project-slot flex items-center shrink-0" style={{ padding: '0 8px' }}>
          <ProjectPicker />
        </div>

        {/* Session picker */}
        <div className="fm-session-slot flex items-center shrink-0" style={{ padding: '0 8px', borderLeft: '1px solid var(--border)' }}>
          <SessionPicker projectId={selectedProjectId} onImport={() => setShowImport(true)} />
        </div>

        {/* Controls */}
        <div className="fm-import-slot flex items-center gap-2 shrink-0 pr-4">
          <button
            onClick={() => setShowImport(true)}
            className="text-sm cursor-pointer transition-colors duration-150 active:scale-[0.98]"
            style={{
              padding: '5px 14px',
              borderRadius: 'var(--edge)',
              background: 'var(--grad-splat)',
              color: 'var(--on-accent)',
              fontFamily: 'var(--font-display)',
              border: '1px solid var(--accent-hover)',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--grad-splat-hover)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'var(--grad-splat)')}
          >
            + Import
          </button>
        </div>
      </nav>

      {/* Telemetry HUD — persistent pipeline status when a session is loaded */}
      {selectedSessionId !== null && (
        <StatusHud status={status} onGoToTab={(tab) => selectTab(tab as Tab)} />
      )}

      {/* Tab content */}
      <div className="flex flex-1 overflow-hidden">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={activeTab}
            className="flex flex-1 overflow-hidden"
            variants={reducedMotion ? reducedFade : splatBloom}
            initial="initial"
            animate="animate"
            exit="exit"
            transition={reducedMotion ? { duration: 0.12 } : bloomTransition}
          >
            {/*
              Per-tab boundary (#649): a throw in one tab degrades to an inline
              panel instead of blanking the app; the root boundary in main.tsx
              stays the last resort. Keyed by tab so switching away discards a
              caught error rather than stranding the operator on a dead panel —
              the motion.div above is keyed the same, but pinning reset to the
              tab here keeps it from depending on the animation layer.
              Ceiling: this resets on tab switch, not on session switch, so a
              tab that throws on one session's data stays dead until you tab
              away and back. Adding selectedSessionId to the key would fix that
              but remount every tab on every session change, dropping scroll,
              form and panel state — deliberately not worth the trade.
            */}
            <ErrorBoundary key={activeTab} inline>
              {/*
                Suspense sits inside the keyed ErrorBoundary and the
                AnimatePresence motion.div (#594): outside either one, the
                fallback would swap places with the exit animation and a
                chunk-load failure would escape the per-tab boundary.
              */}
              <Suspense fallback={<TabLoading />}>
                {renderTab(activeTab, () => setShowImport(true))}
              </Suspense>
            </ErrorBoundary>
          </motion.div>
        </AnimatePresence>
      </div>
      <ToastStack />
      <ImportModal open={showImport} onClose={() => setShowImport(false)} />
    </div>
      )}
    </>
  )
}
