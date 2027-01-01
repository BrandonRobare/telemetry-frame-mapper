import { useId, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiUrl, get, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { Progress } from '../../shared/components/Progress'
import { isLiveJobStatus, runTitle } from '../../shared/jobs/status'
import { ALIGNMENT_ONLY_MESSAGE, hasScene } from '../../shared/pipeline/stages'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { downloadBlob } from '../../shared/utils/downloadBlob'
import type { Job, MeshStatus, OrthoStatus } from '../../types/api'
import { useCoverageResult } from '../map/hooks/useCoverageResult'
import { hasPosition, useHasLocatedPhoto } from '../map/hooks/useLocatedPhotos'
import { usePreflightReport, useScorecard } from '../reconstruct/queries'
import { useImages } from '../review/useImages'

/** One kind of file: what it is for, how it stands, and its buttons. */
function Row({ name, about, state, news, problem, children }: {
  name: string
  about: string
  /** How it stands, in a few words. */
  state?: ReactNode
  /** The same for what a press on one of its buttons did, which is also read out. */
  news?: ReactNode
  problem?: string | null
  children?: ReactNode
}) {
  const id = useId()
  return (
    <div className="fm-file" role="group" aria-labelledby={id}>
      <div>
        <strong id={id}>{name}</strong>
        <p>{about}</p>
        {problem && <p role="alert" className="fm-file-problem">{problem}</p>}
      </div>
      <div className="fm-file-do">
        <span>{!news && state}<span role="status">{news}</span></span>
        {children}
      </div>
    </div>
  )
}

function Download({ href, name, children, main }: { href: string; name: string; children: ReactNode; main?: boolean }) {
  return <a className="fm-button" data-variant={main ? 'primary' : undefined} href={apiUrl(href)} download={name}>{children}</a>
}

/** A file that the app makes when asked, which takes a while. */
function MadeRow<S>({ run, name, about, make, path, queryKey, statusPath, read, off, children }: {
  run: Job
  name: string
  about: string
  make: string
  path: string
  queryKey: [string, number]
  statusPath: string
  read: (data: S) => { status?: string | null; error?: string | null }
  /** Why it cannot be made. */
  off: string | null
  /** The downloads, once it is there. */
  children: (data: S) => ReactNode
}) {
  const qc = useQueryClient()
  const { data, isLoadingError } = useQuery<S>({
    queryKey,
    queryFn: () => get<S>(statusPath),
    refetchInterval: (query) => (query.state.data && isLiveJobStatus(read(query.state.data).status) ? 2000 : false),
  })
  const start = useMutation({
    mutationFn: () => post(path),
    // Pending until the new state is there, so that it cannot be started in between.
    onSuccess: () => qc.invalidateQueries({ queryKey }),
  })
  const { status, error } = data ? read(data) : {}
  const making = start.isPending || isLiveJobStatus(status)
  const problem = making ? null
    : start.error?.message ?? (status === 'failed' ? error ?? 'No reason was recorded.' : isLoadingError ? 'The app does not answer. Reload the page.' : null)
  return (
    <Row
      name={name} about={about} problem={problem}
      state={off ?? (data && status !== 'complete' && status !== 'failed' && 'Not made yet')}
      news={making ? 'Being made…' : start.isSuccess && status === 'complete' && 'Ready'}
    >
      {status === 'complete' && !making ? children(data!) : (
        <Button variant="ghost" disabled={!data || making || !!off} onClick={() => start.mutate()}>{make}</Button>
      )}
      {/* No percentage is known. */}
      {making && <Progress label={`${name} of ${runTitle(run.id).toLowerCase()}`} />}
    </Row>
  )
}

function PointCloud({ run, off }: { run: Job; off: string | null }) {
  const potree = useMutation({ mutationFn: () => post<{ output_dir: string }>(`/reconstruction/${run.id}/potree`) })
  return (
    <Row
      name="Point cloud" about="For GIS and CAD programs, or the Potree web viewer."
      state={off} news={potree.data && `The Potree files are in ${potree.data.output_dir}`} problem={potree.error?.message}
    >
      {off ? <Button variant="ghost" disabled>LAS</Button> : <Download href={`/reconstruction/${run.id}/pointcloud`} name={`pointcloud_${run.id}.las`}>LAS</Download>}
      <Button variant="ghost" disabled={!!off} loading={potree.isPending} loadingLabel="Making…" onClick={() => potree.mutate()}>Make Potree files</Button>
    </Row>
  )
}

/** The files made from a run. */
export function RunFiles({ run }: { run: Job }) {
  const { data: card } = useScorecard(run.id, true)
  const scene = hasScene(run)
  const gaussians = card?.density.gaussian_count
  const off = scene ? null : 'Needs a 3D scene'
  return (
    <>
      <Row
        name="3D scene" about={scene ? 'Opens here and in other splat viewers.' : ALIGNMENT_ONLY_MESSAGE}
        state={scene && gaussians != null && `${gaussians.toLocaleString()} Gaussians`}
      >
        {scene && <Download main href={`/reconstruction/${run.id}/splat?lod=full`} name={`splat_${run.id}.ply`}><Icon name="download" />Download PLY</Download>}
      </Row>
      <PointCloud key={run.id} run={run} off={off} />
      <MadeRow<OrthoStatus>
        key={`ortho-${run.id}`}
        run={run} name="Orthomosaic" about="One straight-down picture of the whole area, to scale." make="Make GeoTIFF" off={null}
        path={`/export/reconstructions/${run.id}/orthomosaic`}
        queryKey={['ortho-status', run.id]} statusPath={`/reconstruction/${run.id}/ortho/status`}
        read={(ortho) => ({ status: ortho.ortho_status, error: ortho.ortho_error })}
      >
        {() => <Download href={`/reconstruction/${run.id}/ortho`} name={`orthomosaic_${run.id}.tif`}>GeoTIFF</Download>}
      </MadeRow>
      <MadeRow<MeshStatus>
        key={`mesh-${run.id}`}
        run={run} name="Mesh" about="A solid surface for 3D programs: GLB, OBJ and USD." make="Make mesh" off={off}
        path={`/reconstruction/${run.id}/mesh`}
        queryKey={['mesh-status', run.id]} statusPath={`/reconstruction/${run.id}/mesh/status`}
        read={(mesh) => ({ status: mesh.mesh_status, error: mesh.mesh_error })}
      >
        {(mesh) => (
          <>
            {mesh.mesh_glb_path && <Download href={`/reconstruction/${run.id}/mesh?format=glb`} name={`mesh_${run.id}.glb`}>GLB</Download>}
            {mesh.mesh_obj_path && <Download href={`/reconstruction/${run.id}/mesh?format=obj`} name={`mesh_${run.id}.obj`}>OBJ</Download>}
            {mesh.mesh_mtl_path && <Download href={`/reconstruction/${run.id}/mesh?format=mtl`} name={`mesh_${run.id}.mtl`}>MTL</Download>}
            {mesh.mesh_obj_path && <Download href={`/export/reconstructions/${run.id}/usd`} name={`mesh_${run.id}_usd_handoff.zip`}>USD, with its place</Download>}
          </>
        )}
      </MadeRow>
    </>
  )
}

/** The same rows while there is no finished run, so that one sees what there will be. */
export function NoRunFiles() {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  return (
    <Row name="3D scene, point cloud, orthomosaic and mesh" about="They are made from a finished run, and this session has none yet.">
      <Button variant="ghost" onClick={() => setRequestedTab('reconstruct')}>Open Reconstruct</Button>
    </Row>
  )
}

const FORMATS = ['geojson', 'kml', 'kmz'] as const
const FORMAT_NAMES = { geojson: 'GeoJSON', kml: 'KML', kmz: 'KMZ' }

function GeometryRow({ name, about, path, file, off }: { name: string; about: string; path: string; file: string; off: string | null }) {
  return (
    <Row name={name} about={about} state={off}>
      {FORMATS.map((format) => (off
        ? <Button key={format} variant="ghost" disabled>{FORMAT_NAMES[format]}</Button>
        : <Download key={format} href={`${path}&format=${format}`} name={`${file}.${format}`}>{FORMAT_NAMES[format]}</Download>))}
    </Row>
  )
}

/** The photos' positions as a file, made here from what the photos say. */
function PhotoPositions({ sessionId, off }: { sessionId: number; off: string | null }) {
  const { refetch } = useImages(sessionId)
  const save = useMutation({
    mutationFn: async () => {
      const { data = [], error } = await refetch()
      if (error) throw error
      const placed = data.filter(hasPosition)
      if (placed.length === 0) throw new Error('No photo has a location.')
      const features = placed.map((img) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [img.longitude, img.latitude] },
        properties: { filename: img.filename, altitude_m: img.altitude_m, flag: img.flag, usable: img.usable },
      }))
      downloadBlob(
        new Blob([JSON.stringify({ type: 'FeatureCollection', features }, null, 2)], { type: 'application/geo+json' }),
        `session_${sessionId}_frames.geojson`,
      )
      return placed.length
    },
  })
  return (
    <Row
      name="Photo positions" about="Where each photo was taken." problem={save.error?.message}
      state={off} news={save.data !== undefined && `${countOf(save.data, 'photo')} saved`}
    >
      <Button variant="ghost" disabled={!!off} loading={save.isPending} loadingLabel="Reading…" onClick={() => save.mutate()}>GeoJSON</Button>
    </Row>
  )
}

/** The positions as WebODM reads them: the server makes the file, then the browser fetches it. */
function WebOdm({ sessionId, off }: { sessionId: number; off: string | null }) {
  const href = `/export/webodm-georeferencing-csv/download?session_id=${sessionId}`
  const file = `webodm_georeferencing_csv_${sessionId}.zip`
  const make = useMutation({
    mutationFn: () => post<{ image_count: number }>(`/export/webodm-georeferencing-csv?session_id=${sessionId}`),
    onSuccess: () => {
      const link = document.createElement('a')
      link.href = apiUrl(href)
      link.download = file
      link.click()
    },
  })
  return (
    <Row
      name="WebODM" about="Positions as a table, to place a WebODM project." problem={make.error?.message}
      state={off} news={make.data && `${countOf(make.data.image_count, 'photo')} saved`}
    >
      {/* The download starts by itself. This is for a browser that blocked it. */}
      {make.data && <Download href={href} name={file}>Download again</Download>}
      <Button variant="ghost" disabled={!!off} loading={make.isPending} loadingLabel="Making…" onClick={() => make.mutate()}>CSV, zipped</Button>
    </Row>
  )
}

/** The files made from the photos, with or without a run. */
export function PhotoFiles({ sessionId }: { sessionId: number }) {
  const off = useHasLocatedPhoto(sessionId) === false ? 'No photo has a location' : null
  const { data: report } = usePreflightReport(sessionId)
  const { data: coverage } = useCoverageResult(sessionId)
  // A photo with a location has none if its height above the ground is not known.
  const noGround = off ?? (report?.coverage.footprint_count === 0 ? 'No photo has a footprint' : null)
  const unchecked = coverage === null && !noGround
  return (
    <>
      <PhotoPositions sessionId={sessionId} off={off} />
      <GeometryRow
        name="Footprints" about="The ground each photo shows." off={noGround}
        path={`/footprints/export?session_id=${sessionId}`} file={`session_${sessionId}_footprints`}
      />
      <GeometryRow
        name="Coverage" about={`How often each spot was photographed.${unchecked ? ' Check it on the map in View first.' : ''}`}
        off={noGround ?? (unchecked ? 'Not checked yet' : null)}
        path={`/coverage/results/export?session_id=${sessionId}`} file={`session_${sessionId}_coverage`}
      />
      <WebOdm sessionId={sessionId} off={off} />
    </>
  )
}
