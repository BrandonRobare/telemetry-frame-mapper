import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useQueryClient } from '@tanstack/react-query'
import { useMapStore } from '../../shared/stores/mapStore'
import { useSession } from './hooks/useSession'
import { useFootprints } from './hooks/useFootprints'
import { useCoverageResult } from './hooks/useCoverageResult'
import { useSlopeOverlay } from './hooks/useSlopeOverlay'
import { isLiveImportStatus, useSessionProgress } from '../../shared/api/useSessionProgress'
import LeafletMapView from './LeafletMap'
import LayerControls from './LayerControls'
import SessionSidebar from './SessionSidebar'
import NoLocation from './NoLocation'
import { useMapLocation } from './useMapLocation'

// Code-split: three.js only ships when the no-session hero is shown.
const GlassHero3D = lazy(() => import('../hero/GlassHero3D'))

interface Props {
  onImport?: () => void
  /** Shown beside the scene, which names the page. */
  secondary?: boolean
  follow?: boolean
}

export default function MapTab({ onImport, secondary = false, follow = false }: Props) {
  const { selectedSessionId, sidebarOpen, toggleSidebar, activeLayers } = useMapStore(useShallow((s) => ({
    selectedSessionId: s.selectedSessionId, sidebarOpen: s.sidebarOpen,
    toggleSidebar: s.toggleSidebar, activeLayers: s.activeLayers,
  })))
  const [picked, setPicked] = useState<{ sessionId: number | null; id: number } | null>(null)
  const selected = picked?.sessionId === selectedSessionId ? picked.id : null
  const select = (id: number) => setPicked({ sessionId: selectedSessionId, id })
  const queryClient = useQueryClient()

  const { data: session, isLoading: sessionLoading, isLoadingError: sessionFailed } = useSession(selectedSessionId)
  const { data: importProgress, isLoading: progressLoading } = useSessionProgress(selectedSessionId)
  const isImporting = isLiveImportStatus(importProgress?.status)
  const { data: footprints = [], isLoading, isLoadingError: footprintsFailed, error } = useFootprints(selectedSessionId, {
    live: isImporting,
  })
  const { data: coverage, isLoadingError: coverageFailed } = useCoverageResult(selectedSessionId)
  const slopeOverlay = useSlopeOverlay(selectedSessionId, activeLayers.slope)
  const settled = !isLoading && !footprintsFailed && !progressLoading && !isImporting
  const empty = footprints.length === 0
  const location = useMapLocation(
    selectedSessionId, settled && (empty || (session?.photo_count ?? 0) > footprints.length),
  )
  const outlined = new Set(footprints.map((footprint) => footprint.image_id))
  const points = location.located?.filter((img) => !outlined.has(img.id)) ?? []
  const noLocation = empty && location.located?.length === 0

  // Once the live import settles (done/error), refetch once more so the map
  // reflects the authoritative final footprint/session state, then drop back
  // to the normal (non-polling) fetch policy.
  const wasImporting = useRef(false)
  useEffect(() => {
    if (wasImporting.current && !isImporting) {
      void queryClient.invalidateQueries({ queryKey: ['footprints', selectedSessionId] })
      void queryClient.invalidateQueries({ queryKey: ['session', selectedSessionId] })
      void queryClient.invalidateQueries({ queryKey: ['images', selectedSessionId] })
    }
    wasImporting.current = isImporting
  }, [isImporting, selectedSessionId, queryClient])

  const sidebarWidth = sidebarOpen ? 200 : 20

  // No session yet → the 3D landing hero instead of an empty map.
  const heading = !secondary && <h1 className="sr-only">Map</h1>
  if (!selectedSessionId) {
    return (
      <>
        {heading}
        <Suspense fallback={<div className="tg-topo-backdrop flex-1" />}>
          <GlassHero3D onImport={onImport} />
        </Suspense>
      </>
    )
  }

  return (
    <div className="fm-map-layout flex flex-1 overflow-hidden relative">
      {heading}
      {/* Map + floating controls */}
      <div className="fm-map-canvas relative flex-1 flex flex-col" data-theme={noLocation ? undefined : 'dark'}>
        {isImporting && (
          <div
            className="absolute z-20 flex items-center gap-2 text-xs"
            style={{
              top: 12,
              left: 12,
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-sm)',
              padding: '6px 10px',
              color: 'var(--text)',
            }}
          >
            <span
              aria-hidden
              style={{
                width: 7, height: 7, borderRadius: '50%',
                background: 'var(--accent)',
                display: 'inline-block',
                animation: 'fm-pulse 1.2s var(--ease) infinite',
              }}
            />
            Importing…{' '}
            {importProgress && importProgress.total > 0
              ? `${importProgress.processed}/${importProgress.total} frames mapped`
              : `${footprints.length} frames mapped`}
          </div>
        )}
        {noLocation ? (
          <NoLocation sessionId={selectedSessionId} photos={location.photos ?? 0} />
        ) : (
          <>
            <LeafletMapView
              footprints={footprints}
              points={points}
              coverage={coverage ?? null}
              slopeOverlay={slopeOverlay.data ?? null}
              isLoading={isLoading || (empty && location.loading)}
              error={footprintsFailed ? error : empty ? location.error : null}
              selected={selected}
              onSelect={select}
              follow={follow}
            />
            <LayerControls
              noCoverage={coverage === null}
              slopeError={slopeOverlay.error instanceof Error ? slopeOverlay.error.message : undefined}
            />
            {points.length > 0 && (
              <p
                className="absolute z-[1000] text-xs"
                style={{
                  left: 12, bottom: 12, right: 60, maxWidth: 420, margin: 0, padding: '6px 10px',
                  background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)',
                }}
              >
                {points.length === 1
                  ? '1 photo has a location but no map footprint, so it is drawn as a point.'
                  : `${points.length} photos have a location but no map footprint, so they are drawn as points.`}{' '}
                A footprint needs the height above take-off, which a flight log can add under GPS Sync.
              </p>
            )}
          </>
        )}
      </div>

      {/* Collapse / expand tab — sibling of aside so overflow-y-auto can't clip it */}
      {sidebarOpen && (
        <button
          onClick={toggleSidebar}
          title="Collapse sidebar"
          style={{
            position: 'absolute', right: sidebarWidth, top: '50%',
            transform: 'translateY(-50%)', zIndex: 500,
            /* No width: the 24px WCAG target floor in index.css sizes it. */
            height: 36, cursor: 'pointer',
            background: 'var(--surface)', border: '1px solid var(--border)',
            borderRight: 'none', borderRadius: '4px 0 0 4px',
            color: 'var(--text-muted)', fontSize: 12,
          }}
        >›</button>
      )}

      {/* Sidebar */}
      <SessionSidebar
        session={session}
        coverage={coverage}
        frameCount={footprints.length}
        isLoading={isLoading || sessionLoading}
        readFailed={sessionFailed || footprintsFailed || coverageFailed}
        footprints={footprints}
        selected={selected}
        onSelect={select}
      />
    </div>
  )
}
