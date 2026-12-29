import type { TargetAreaOut, PlanOut, ValidationOut, SegmentOut } from '../../types/api'
import type { components } from '../../types/api.generated'
import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { apiUrl, post, get } from '../../shared/api/client'
import { useToast } from '../../shared/hooks/useToast'
import { Button } from '../../shared/components/Button'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import TabHeader from '../../shared/components/TabHeader'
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
        addToast('Plan has violations', 'error')
      } else if (result.warnings.length > 0) {
        addToast(`Plan valid with ${result.warnings.length} warning(s)`, 'info')
      } else {
        addToast('Plan validated — no issues', 'success')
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
      addToast(`${result.length} segment(s) found`, 'success')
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
    <div className="flex flex-col flex-1 overflow-hidden">
      <TabHeader
        title="Plan"
        description="Draw a target area and generate a flight plan (KML/GPX)."
      />
      <div className="fm-plan-layout flex flex-1 overflow-hidden">
      {/* Left panel */}
      <div
        className="fm-plan-panel flex flex-col shrink-0 overflow-y-auto"
        style={{
          width: 300,
          padding: 20,
          borderRight: '1px solid var(--border)',
          background: 'var(--surface)',
          gap: 0,
        }}
      >
        {/* Draw hint */}
        <div
          className="text-xs rounded"
          style={{
            padding: '8px 12px',
            marginBottom: 20,
            background: 'var(--accent-soft)',
            border: '1px solid var(--accent-soft)',
            color: 'var(--text-muted)',
          }}
        >
          {targetAreaId
            ? 'Target area saved. Adjust settings and generate plan.'
            : 'Use the polygon tool (top-left of the map) to draw your target area.'}
        </div>

        <FlightSettingsPanel settings={settings} onChange={setSettings} disabled={isBusy} />

        <ShutterIntervalPanel
          altitudeFt={settings.altitudeFt}
          forwardOverlapPct={settings.forwardOverlapPct}
        />

        <WeatherAdvisorPanel
          lat={weatherCentroid?.lat ?? null}
          lon={weatherCentroid?.lon ?? null}
        />

        {/* Re-fly section */}
        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <input
              type="number"
              aria-label="Coverage run ID"
              placeholder="Coverage run ID"
              className="text-xs"
              style={{
                flex: 1,
                padding: '4px 8px',
                border: '1px solid var(--border)',
                background: 'var(--surface-2)',
                color: 'var(--text)',
              }}
              value={coverageRunId ?? ''}
              onChange={(e) => setCoverageRunId(e.target.value ? Number(e.target.value) : null)}
            />
            <Button
              variant="ghost"
              size="sm"
              disabled={!coverageRunId || !edgeOk || generateRefly.isPending}
              onClick={() => coverageRunId && generateRefly.mutate(coverageRunId)}
            >
              Re-fly
            </Button>
          </div>
        </div>

        <div style={{ marginTop: 8 }}>
          <Button
            variant="primary"
            size="sm"
            style={{ width: '100%' }}
            disabled={!targetAreaId || !edgeOk || isBusy}
            onClick={() => generatePlan.mutate()}
          >
            {generatePlan.isPending ? 'Generating…' : 'Generate Plan'}
          </Button>
        </div>

        {planError && (
          <div
            role="alert"
            className="text-xs"
            style={{ marginTop: 12, padding: 8, border: '1px solid var(--danger)', color: 'var(--danger)' }}
          >
            {planError}
          </div>
        )}

        {/* Plan summary */}
        {plan && (
          <div
            style={{
              marginTop: 20,
              padding: '12px 14px',
              background: 'var(--surface-2)',
              border: '1px solid var(--border)',
            }}
          >
            <h4 className="text-xs font-semibold" style={{ color: 'var(--text)', marginBottom: 10 }}>
              Plan Summary
            </h4>
            {[
              ['Lanes', plan.lane_count ?? '—'],
              ['Total distance', fmt(plan.total_distance_m, 'm')],
              [
                'Est. batteries',
                plan.batteries_estimated != null
                  ? plan.batteries_estimated.toFixed(2)
                  : '—',
              ],
              ['Altitude', fmt(plan.altitude_ft, 'ft')],
              ['Distance from edge', `${plan.edge_distance_m} m`],
              [
                'Side overlap',
                plan.side_overlap_pct != null
                  ? `${(plan.side_overlap_pct * 100).toFixed(0)}%`
                  : '—',
              ],
            ].map(([label, value]) => (
              <div key={String(label)} className="flex justify-between text-xs" style={{ marginBottom: 6 }}>
                <span style={{ color: 'var(--text-muted)' }}>{label}</span>
                <span style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{String(value)}</span>
              </div>
            ))}

            {plan.terrain_follow && (
              <p className="text-xs" style={{ color: 'var(--text)', marginBottom: 6 }}>
                <strong>Follows terrain.</strong> Altitudes in the KML and GPX files are metres
                above sea level, not above takeoff. Check how your flight app reads them before
                flying.
              </p>
            )}

            {gaps.length > 0 && (
              <div className="text-xs" style={{ color: 'var(--text)', marginBottom: 6 }}>
                <strong>Gap coverage by the planned lanes</strong>
                <ul>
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
              <div
                role="alert"
                className="text-xs"
                style={{ padding: 8, marginBottom: 6, border: '1px solid var(--border-strong)', color: 'var(--text)' }}
              >
                {plan.edge_warnings.map(warning => <Caution key={warning}>{warning}.</Caution>)}
              </div>
            )}

            {plan.outside_transits?.length > 0 && (
              <div
                role="alert"
                className="text-xs"
                style={{ padding: 8, border: '1px solid var(--border-strong)', color: 'var(--text)' }}
              >
                <Caution>
                  <strong>
                    Transit outside the survey area
                    {plan.edge_distance_m > 0 && ` or its ${plan.edge_distance_m} m edge distance`}
                  </strong>
                </Caution>
                <p>Review these lane crossings before flight or plan the areas separately.</p>
                <p>{plan.outside_transits.map(i => `${i + 1} → ${i + 2}`).join(', ')}</p>
              </div>
            )}

            {/* Action buttons */}
            <div className="flex gap-2" style={{ marginTop: 12, marginBottom: 8 }}>
              <Button
                variant="ghost"
                size="sm"
                style={{ flex: 1 }}
                disabled={!plan.kml_path}
                onClick={() => downloadFile(apiUrl(`/plans/${plan.id}/kml`))}
              >
                KML ↓
              </Button>
              <Button
                variant="ghost"
                size="sm"
                style={{ flex: 1 }}
                disabled={!plan.gpx_path}
                onClick={() => downloadFile(apiUrl(`/plans/${plan.id}/gpx`))}
              >
                GPX ↓
              </Button>
            </div>

            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                style={{ flex: 1 }}
                disabled={!plan.id || runValidation.isPending}
                onClick={() => runValidation.mutate()}
              >
                {runValidation.isPending ? 'Validating…' : 'Validate'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                style={{ flex: 1 }}
                disabled={!plan.id || fetchSegments.isPending}
                onClick={() => fetchSegments.mutate()}
              >
                {fetchSegments.isPending ? 'Loading…' : 'Segments'}
              </Button>
            </div>
          </div>
        )}

        {/* Validation results */}
        {validation && (
          <div
            style={{
              marginTop: 12,
              padding: '12px 14px',
              background: validation.valid ? 'var(--surface-2)' : 'var(--danger-soft)',
              border: `1px solid ${validation.valid ? 'var(--border)' : 'var(--danger-accent)'}`,
            }}
          >
            <h4 className="text-xs font-semibold" style={{ color: 'var(--text)', marginBottom: 10 }}>
              {validation.valid
                ? <StatusBadge kind="done" label="Validation: passed" />
                : <StatusBadge kind="failed" label="Validation: failed" />}
            </h4>
            {validation.violations.length > 0 && (
              <div style={{ marginBottom: 8 }}>
                <span className="text-xs" style={{ color: 'var(--danger)', fontWeight: 600 }}>
                  Violations:
                </span>
                {validation.violations.map((v, i) => (
                  <div key={i} className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    • {v}
                  </div>
                ))}
              </div>
            )}
            {validation.warnings.length > 0 && (
              <div style={{ marginBottom: (validation.info ?? []).length > 0 ? 8 : 0 }}>
                <StatusBadge kind="caution" label="Warnings" />
                {validation.warnings.map((w, i) => (
                  <div key={i} className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    • {w}
                  </div>
                ))}
              </div>
            )}
            {(validation.info ?? []).length > 0 && (
              <div>
                <span className="text-xs" style={{ color: 'var(--text-muted)', fontWeight: 600 }}>
                  Info:
                </span>
                {(validation.info ?? []).map((msg, i) => (
                  <div key={i} className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    • {msg}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Segments */}
        {segments && segments.length > 0 && (
          <div
            style={{
              marginTop: 12,
              padding: '12px 14px',
              background: 'var(--surface-2)',
              border: '1px solid var(--border)',
            }}
          >
            <h4 className="text-xs font-semibold" style={{ color: 'var(--text)', marginBottom: 10 }}>
              Battery Segments ({segments.length})
            </h4>
            {segments.map((seg) => (
              <div
                key={seg.index}
                style={{
                  marginBottom: 10,
                  padding: '8px',
                  border: '1px solid var(--border)',
                  background: 'var(--surface)',
                }}
              >
                <div className="flex justify-between text-xs" style={{ marginBottom: 4 }}>
                  <span style={{ color: 'var(--text-muted)' }}>Segment {seg.index + 1}</span>
                  <span style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
                    Lanes {seg.from_lane + 1}–{seg.to_lane + 1}
                  </span>
                </div>
                <div className="text-xs" style={{ color: 'var(--text-muted)', marginBottom: 6 }}>
                  {fmt(seg.distance_m, 'm')}
                </div>
                {seg.landing_wpt && (
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Land: [{coordPair(seg.landing_wpt[0], seg.landing_wpt[1], 4)}]
                  </div>
                )}
                {seg.resume_wpt && (
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Resume: [{coordPair(seg.resume_wpt[0], seg.resume_wpt[1], 4)}]
                  </div>
                )}
                <div className="flex gap-2" style={{ marginTop: 6 }}>
                  {seg.kml_path && (
                    <Button
                      variant="ghost"
                      size="sm"
                      style={{ flex: 1, fontSize: '0.7rem' }}
                      onClick={() => downloadFile(apiUrl(`/plans/${plan?.id}/segments/${seg.index}/kml`))}
                    >
                      KML ↓
                    </Button>
                  )}
                  {seg.gpx_path && (
                    <Button
                      variant="ghost"
                      size="sm"
                      style={{ flex: 1, fontSize: '0.7rem' }}
                      onClick={() => downloadFile(apiUrl(`/plans/${plan?.id}/segments/${seg.index}/gpx`))}
                    >
                      GPX ↓
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Map */}
      <div className="fm-plan-map flex-1 relative" data-theme="dark">
        <PlanMap lanesGeoJSON={lanesGeoJSON} onPolygonDrawn={handlePolygonDrawn} />
        {isBusy && (
          <div
            className="absolute inset-0 flex items-center justify-center"
            style={{ background: 'var(--scrim)', zIndex: 999 }}
          >
            <span className="text-sm px-3 py-1" style={{ color: 'var(--text)', background: 'var(--surface)' }}>Working…</span>
          </div>
        )}
      </div>
    </div>
    </div>
  )
}