import { useMemo, useState } from 'react'
import type { Map as LeafletMap } from 'leaflet'
import EmptyState from '../../shared/components/EmptyState'
import ReadError from '../../shared/components/ReadError'
import { isLiveImportStatus, useSessionProgress } from '../../shared/api/useSessionProgress'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { byTime, captionsById } from '../review/photo'
import { runUse } from '../review/runSelection'
import { useImages } from '../review/useImages'
import { useTicks } from '../review/usePhotoEdits'
import CoveragePanel from './CoveragePanel'
import { useCoverageResult } from './hooks/useCoverageResult'
import { useFootprints } from './hooks/useFootprints'
import { hasPosition } from './hooks/useLocatedPhotos'
import { useSlopeOverlay } from './hooks/useSlopeOverlay'
import { useTargetAreas } from './hooks/useTargetAreas'
import LeafletMapView from './LeafletMap'
import type { MapPhoto } from './mapBehaviour'
import MapPanels from './MapPanels'
import NoLocation from './NoLocation'
import PhotoCard from './PhotoCard'
import SlopePanel from './SlopePanel'

interface Props {
  onImport?: () => void
  /** Shown beside the scene, which names the page. */
  secondary?: boolean
  follow?: boolean
}

export default function MapTab({ onImport, secondary = false, follow = false }: Props) {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  return (
    <>
      {!secondary && <h1 className="sr-only">Map</h1>}
      {sessionId === null ? (
        <EmptyState
          heading="h2"
          title="No session selected"
          description="Pick a session above to see its photos on the map, or import a capture."
          actionLabel="Import a capture"
          onAction={onImport}
        />
      ) : <SessionMap key={sessionId} sessionId={sessionId} follow={follow} />}
    </>
  )
}

const list = <T,>(data: T[] | undefined): T[] => (Array.isArray(data) ? data : [])

function SessionMap({ sessionId, follow }: { sessionId: number; follow: boolean }) {
  const activeLayers = useMapStore((s) => s.activeLayers)
  const [map, setMap] = useState<LeafletMap | null>(null)
  const [chosenId, setChosenId] = useState<number | null>(null)
  const [areaId, setAreaId] = useState<number | null>(null)

  const { data: progress, isLoading: progressLoading } = useSessionProgress(sessionId)
  const importing = isLiveImportStatus(progress?.status)
  const images = useImages(sessionId)
  const outlines = useFootprints(sessionId, { live: importing })
  const { ticked, failed: ticksFailed } = useTicks(sessionId)
  const { data: coverage, isLoadingError: coverageFailed } = useCoverageResult(sessionId)
  const { data: allAreas, isLoadingError: areasFailed } = useTargetAreas()
  const slope = useSlopeOverlay(sessionId, activeLayers.slope)

  const all = images.data
  const captions = useMemo(() => captionsById(list(all)), [all])
  const photos = useMemo(() => {
    const ticks = new Set(ticked)
    return list(all).filter(hasPosition).sort(byTime)
      .map((photo): MapPhoto => ({ ...photo, used: runUse(photo, ticks).used }))
  }, [all, ticked])
  const footprints = useMemo(() => list(outlines.data), [outlines.data])
  const chosen = photos.find((photo) => photo.id === chosenId)

  const areas = list(allAreas)
  const area = areas.find(({ id }) => id === (areaId ?? coverage?.target_area_id)) ?? areas[0]
  const result = coverage && coverage.target_area_id === area?.id ? coverage : null

  const empty = photos.length === 0 && footprints.length === 0
  // Nothing is decided from half an answer.
  const asking = images.isLoading || outlines.isLoading || progressLoading || (empty && images.isFetching)
  const cover = images.isLoadingError || ticksFailed
    ? <ReadError what="the photos" />
    : !importing && (asking
      ? <p role="status">Loading the photos…</p>
      : empty && outlines.isLoadingError && <ReadError what="the footprints" />)
  if (cover) return <div className="fm-ground" data-theme="dark"><div className="fm-scene-cover">{cover}</div></div>
  if (empty && !importing) return <NoLocation sessionId={sessionId} photos={list(all).length} />

  const outlined = new Set(footprints.map((footprint) => footprint.image_id))
  const without = photos.filter((photo) => !outlined.has(photo.id)).length

  return (
    <div className="fm-ground" data-theme="dark">
      <LeafletMapView
        photos={photos}
        footprints={footprints}
        chosen={chosen}
        onChoose={setChosenId}
        importing={importing}
        area={area?.geom_geojson}
        gaps={result?.gap_geojson}
        slope={slope.data}
        follow={follow}
        onMap={setMap}
      />
      <MapPanels
        map={map}
        photoCount={photos.length}
        notice={importing && (
          <span>
            Importing: {progress && progress.total > 0
              ? `${progress.processed} of ${countOf(progress.total, 'photo')}`
              : `${countOf(footprints.length, 'photo')} so far`}
          </span>
        )}
        footprints={outlines.isLoadingError
          ? <ReadError what="the footprints" />
          : without > 0 && !importing && (
            <p>
              {countOf(without, 'photo')} {without === 1 ? 'has' : 'have'} no footprint. It needs the height above
              take-off, which a flight log can add under GPS Sync.
            </p>
          )}
        coverage={coverageFailed || areasFailed ? <ReadError what="the coverage" /> : allAreas && coverage !== undefined && (
          <CoveragePanel
            sessionId={sessionId} areas={areas} area={area} onArea={setAreaId} result={result}
            outlined={footprints.length > 0 || outlines.isLoadingError}
          />
        )}
        slope={slope.runsFailed
          ? <ReadError what="the slope" />
          : <SlopePanel loading={!slope.data && !slope.error} error={slope.error} />}
        card={photos.length > 0 && (
          <PhotoCard
            photos={photos} captions={captions} chosen={chosen}
            elsewhere={list(all).length - photos.length} onChoose={setChosenId}
          />
        )}
      />
    </div>
  )
}
