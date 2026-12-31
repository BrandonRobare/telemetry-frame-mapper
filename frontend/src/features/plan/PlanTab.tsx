import type { TargetAreaOut, PlanOut, ValidationOut, SegmentOut } from '../../types/api'
import type { components } from '../../types/api.generated'
import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { apiUrl, post, get } from '../../shared/api/client'
import { useMapStore } from '../../shared/stores/mapStore'
import { useToast } from '../../shared/hooks/useToast'
import { Icon } from '../../shared/components/Icon'
import { Button } from '../../shared/components/Button'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import { Field } from '../../shared/components/Field'
import { Numbers } from '../../shared/components/Numbers'
import { checkBadge } from '../../shared/jobs/status'
import { countOf } from '../../shared/utils/count'
import FlightSettingsPanel, { type FlightSettings } from './FlightSettingsPanel'
import ShutterIntervalPanel from './ShutterIntervalPanel'
import WeatherAdvisorPanel from './WeatherAdvisorPanel'
import PlanMap from './PlanMap'
import { computeCentroid, type CentroidGeometry } from './weatherAdvisor'
import { parseRenderableGeoJSON } from '../../shared/utils/geojson'

const DEFAULT_SETTINGS: FlightSettings = {
  altitudeFt: 200,
  sideOverlapPct: 75,
  forwardOverlapPct: 80,
  terrainFollow: false,
  edgeDistanceM: 0,
}

function fmt(n: number | null | undefined, unit: string, decimals = 0) {
  if (n == null) return '—'
  return `${n.toFixed(decimals)} ${unit}`
}

function coordPair(first: number | undefined, second: number | undefined, digits: number) {
  if (first === undefined || second === undefined) return '—'
  return `${first.toFixed(digits)}, ${second.toFixed(digits)}`
}

function routeGeoJSON(plan: PlanOut | null) {
  const data = parseRenderableGeoJSON(plan?.lanes_geojson)
  if (
    data?.type !== 'GeometryCollection' ||
    !Array.isArray(data.geometries) ||
    !data.geometries.every(g => g.type === 'LineString')
  ) return data

  // Include the joins between each lane's last waypoint and the next lane.
  const lanes = data.geometries as GeoJSON.LineString[]
  const coordinates = lanes.flatMap(lane => lane.coordinates)
  const crossings = (plan?.outside_transits ?? []).flatMap(i => {
    const start = lanes[i]?.coordinates.at(-1)
    const end = lanes[i + 1]?.coordinates[0]
    return start && end ? [[start, end]] : []
  })
  const route: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates },
    }],
  }
  if (crossings.length) {
    route.features.push({
      type: 'Feature',
      properties: { outside: true },
      geometry: { type: 'MultiLineString', coordinates: crossings },
    })
  }
  return route
}

export default function PlanTab() {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const { addToast } = useToast()
  const [settings, setSettings] = useState<FlightSettings>(DEFAULT_SETTINGS)
  const [targetAreaId, setTargetAreaId] = useState<number | null>(null)
  const [plan, setPlan] = useState<PlanOut | null>(null)
  const [planError, setPlanError] = useState<string | null>(null)
  const [gaps, setGaps] = useState<components['schemas']['GapCoverageOut'][]>([])
  const [validation, setValidation] = useState<ValidationOut | null>(null)
  const [segments, setSegments] = useState<SegmentOut[] | null>(null)
  const [coverageRunId, setCoverageRunId] = useState<number | null>(null)  // re-fly source
  const [drawnGeometry, setDrawnGeometry] = useState<CentroidGeometry | null>(null)

  // Step 1: create target area from drawn polygon
  const createArea = useMutation({
    mutationFn: (geomGeoJSON: string) =>
      post<TargetAreaOut>('/target-areas/', {
        name: `Plan Area ${new Date().toLocaleDateString()}`,
        geom_geojson: geomGeoJSON,
      }),
    onSuccess: (area) => {
      setTargetAreaId(area.id)
      setPlan(null)
      setPlanError(null)
      setGaps([])
      setValidation(null)
      setSegments(null)
      addToast('Target area saved', 'success')
    },
    onError: () => addToast('Failed to save target area', 'error'),
  })

  // The previous plan goes too: its files must not be taken for the one just asked for.
  function planFailed(e: Error, fallback: string) {
    const message = e.message || fallback
    setPlan(null)
    setValidation(null)
    setSegments(null)
    setGaps([])
    setPlanError(message)
    addToast(message, 'error')
  }

  // Step 2: generate mission plan
  const generatePlan = useMutation({
    mutationFn: () => {
      if (!targetAreaId) throw new Error('No target area')
      return post<PlanOut>('/plans/generate', {
        target_area_id: targetAreaId,
        altitude_ft: settings.altitudeFt,
        side_overlap_pct: settings.sideOverlapPct / 100,
        forward_overlap_pct: settings.forwardOverlapPct / 100,
        terrain_follow: settings.terrainFollow,
        edge_distance_m: settings.edgeDistanceM ?? undefined,
      })
    },
    onSuccess: (result) => {
      setPlan(result)
      setPlanError(null)
      setGaps([])
      setValidation(null)
      setSegments(null)
      addToast('Mission plan generated', 'success')
    },
    onError: (e: Error) => planFailed(e, 'Plan generation failed'),
  })

  // Validate plan
  const runValidation = useMutation({
    mutationFn: async () => {
      if (!plan) throw new Error('No plan')
      return post<ValidationOut>(`/plans/${plan.id}/validate`)
    },
    onSuccess: (result) => {
      setValidation(result)
      if (!result.valid) {
        addToast('The plan has problems', 'error')
      } else if (result.warnings.length > 0) {
        addToast(`The plan has ${countOf(result.warnings.length, 'warning')}`, 'info')
      } else {
        addToast('No problem found in the plan', 'success')
      }
    },
    onError: (e: Error) => addToast(e.message || 'Validation failed', 'error'),
  })

  // Fetch segments
  const fetchSegments = useMutation({
    mutationFn: async () => {
      if (!plan) throw new Error('No plan')
      return get<SegmentOut[]>(`/plans/${plan.id}/segments`)
    },
    onSuccess: (result) => {
      setSegments(result)
      addToast(`${countOf(result.length, 'battery segment')} found`, 'success')
    },
    onError: (e: Error) => addToast(e.message || 'Failed to fetch segments', 'error'),
  })

  // Re-fly from coverage gaps
  const generateRefly = useMutation({
    mutationFn: (covRunId: number) =>
      post<components['schemas']['GapPlanOut']>('/plans/generate-from-gaps', {
        coverage_run_id: covRunId,
        altitude_ft: settings.altitudeFt,
        side_overlap_pct: settings.sideOverlapPct / 100,
        forward_overlap_pct: settings.forwardOverlapPct / 100,
        terrain_follow: settings.terrainFollow,
        edge_distance_m: settings.edgeDistanceM ?? undefined,
      }),
    onSuccess: (result) => {
      setPlan(result)
      setPlanError(null)
      setGaps(result.gaps ?? [])
      setValidation(null)
      setSegments(null)
      addToast('Re-fly plan generated from gaps', 'success')
    },
    onError: (e: Error) => planFailed(e, 'Re-fly generation failed'),
  })

  const lanesGeoJSON = useMemo(() => routeGeoJSON(plan), [plan])
  const edgeOk = settings.edgeDistanceM != null && settings.edgeDistanceM >= 0
  const isBusy = createArea.isPending || generatePlan.isPending

  function handlePolygonDrawn(geojsonStr: string) {
    try {
      setDrawnGeometry(JSON.parse(geojsonStr) as CentroidGeometry)
    } catch {
      setDrawnGeometry(null)
    }
    createArea.mutate(geojsonStr)
  }

  const weatherCentroid = computeCentroid(drawnGeometry)

  function downloadFile(url: string) {
    window.open(url, '_blank')
  }

  return (
    <div className="fm-plan">
      <h1 className="sr-only">Plan</h1>
      <div className="fm-plan-panel">
        <section className="fm-stack">
          <div className="fm-head">
            <h2>Flight settings</h2>
            <Button variant="quiet" onClick={() => setRequestedTab('checklist')}>Checklist</Button>
          </div>
          <p className="fm-muted">
            {targetAreaId
              ? 'Target area saved. Change the settings if you like, then generate the plan.'
              : 'Draw the target area with the polygon tool, at the top left of the map.'}
          </p>
          <FlightSettingsPanel settings={settings} onChange={setSettings} disabled={isBusy} />
        </section>

        <ShutterIntervalPanel
          altitudeFt={settings.altitudeFt}
          forwardOverlapPct={settings.forwardOverlapPct}
        />

        <WeatherAdvisorPanel
          lat={weatherCentroid?.lat ?? null}
          lon={weatherCentroid?.lon ?? null}
        />

        <section className="fm-stack">
          <h2>Fly the gaps again</h2>
          <Field label="Coverage run ID">
            {(control) => (
              <div className="flex gap-2">
                <input
                  {...control}
                  type="number"
                  className="min-w-0 flex-1"
                  value={coverageRunId ?? ''}
                  onChange={(e) => setCoverageRunId(e.target.value ? Number(e.target.value) : null)}
                />
                <Button
                  variant="ghost"
                  disabled={!coverageRunId || !edgeOk || generateRefly.isPending}
                  onClick={() => coverageRunId && generateRefly.mutate(coverageRunId)}
                >
                  Re-fly
                </Button>
              </div>
            )}
          </Field>
        </section>

        <section className="fm-stack">
          <Button
            style={{ width: '100%' }}
            disabled={!targetAreaId || !edgeOk || isBusy}
            onClick={() => generatePlan.mutate()}
          >
            {generatePlan.isPending ? 'Generating…' : 'Generate plan'}
          </Button>
          {!targetAreaId && <p className="fm-muted">Draw the target area first.</p>}
          {planError && <p role="alert" className="fm-error p-3">{planError}</p>}
        </section>

        {plan && (
          <section className="fm-stack">
            <h2>Plan summary</h2>
            <Numbers columns={2} of={{
              Lanes: plan.lane_count,
              'Total distance': fmt(plan.total_distance_m, 'm'),
              Batteries: plan.batteries_estimated?.toFixed(2),
              Altitude: fmt(plan.altitude_ft, 'ft'),
              'Distance from edge': `${plan.edge_distance_m} m`,
              'Side overlap': plan.side_overlap_pct != null && `${(plan.side_overlap_pct * 100).toFixed(0)}%`,
            }} />

            {plan.terrain_follow && (
              <p>
                <strong>Follows terrain.</strong> Altitudes in the KML and GPX files are metres
                above sea level, not above takeoff. Check how your flight app reads them before
                flying.
              </p>
            )}

            {gaps.length > 0 && (
              <div>
                <h3>Gap coverage by the planned lanes</h3>
                <ul className="fm-findings">
                  {gaps.map(gap => (
                    <li key={gap.gap_index}>
                      Gap {gap.gap_index + 1} ({coordPair(gap.center[1], gap.center[0], 5)}):{' '}
                      {gap.area_m2.toFixed(0)} m², {Math.floor(gap.covered_fraction * 100)}% covered
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {plan.edge_warnings?.length > 0 && (
              <div role="alert">
                {plan.edge_warnings.map(warning => <Caution key={warning}>{warning}.</Caution>)}
              </div>
            )}

            {plan.outside_transits?.length > 0 && (
              <div role="alert">
                <Caution>
                  <strong>
                    Transit outside the survey area
                    {plan.edge_distance_m > 0 && ` or its ${plan.edge_distance_m} m edge distance`}
                  </strong>
                </Caution>
                <p>
                  Review these lane crossings before flight or plan the areas separately:{' '}
                  {plan.outside_transits.map(i => `lane ${i + 1} to ${i + 2}`).join(', ')}.
                </p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <Button variant="ghost" disabled={!plan.kml_path} onClick={() => downloadFile(apiUrl(`/plans/${plan.id}/kml`))}>
                <Icon name="download" />
                KML
              </Button>
              <Button variant="ghost" disabled={!plan.gpx_path} onClick={() => downloadFile(apiUrl(`/plans/${plan.id}/gpx`))}>
                <Icon name="download" />
                GPX
              </Button>
              <Button variant="ghost" loading={runValidation.isPending} onClick={() => runValidation.mutate()}>
                Check plan
              </Button>
              <Button variant="ghost" loading={fetchSegments.isPending} onClick={() => fetchSegments.mutate()}>
                Split by battery
              </Button>
            </div>
          </section>
        )}

        {validation && (
          <section className="fm-stack">
            <div className="fm-head">
              <h2>Check</h2>
              <StatusBadge {...checkBadge(!validation.valid ? 'no' : validation.warnings.length > 0 ? 'caution' : 'yes')} />
            </div>
            {Object.entries({
              Problems: validation.violations, Warnings: validation.warnings, 'Not checked': validation.info ?? [],
            }).map(([name, sentences]) => sentences.length > 0 && (
              <div key={name}>
                <h3>{name}</h3>
                <ul className="fm-findings">{sentences.map((text) => <li key={text}>{text}</li>)}</ul>
              </div>
            ))}
          </section>
        )}

        {segments && segments.length > 0 && (
          <section className="fm-stack">
            <h2>Battery segments ({segments.length})</h2>
            {segments.map((seg) => (
              <div className="fm-box fm-stack p-3" key={seg.index}>
                <h3>Segment {seg.index + 1}, lanes {seg.from_lane + 1} to {seg.to_lane + 1}</h3>
                <Numbers columns={2} of={{
                  Distance: fmt(seg.distance_m, 'm'),
                  'Land at': seg.landing_wpt && coordPair(seg.landing_wpt[0], seg.landing_wpt[1], 4),
                  'Resume at': seg.resume_wpt && coordPair(seg.resume_wpt[0], seg.resume_wpt[1], 4),
                }} />
                <div className="grid grid-cols-2 gap-2">
                  {seg.kml_path && (
                    <Button variant="ghost" onClick={() => downloadFile(apiUrl(`/plans/${plan?.id}/segments/${seg.index}/kml`))}>
                      <Icon name="download" />
                      KML
                    </Button>
                  )}
                  {seg.gpx_path && (
                    <Button variant="ghost" onClick={() => downloadFile(apiUrl(`/plans/${plan?.id}/segments/${seg.index}/gpx`))}>
                      <Icon name="download" />
                      GPX
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </section>
        )}
      </div>

      <div className="fm-plan-map" data-theme="dark">
        <PlanMap lanesGeoJSON={lanesGeoJSON} onPolygonDrawn={handlePolygonDrawn} />
        {isBusy && (
          <div className="absolute inset-0 flex items-center justify-center" style={{ background: 'var(--scrim)', zIndex: 999 }}>
            <span className="fm-panel px-3 py-1">Working…</span>
          </div>
        )}
      </div>
    </div>
  )
}
