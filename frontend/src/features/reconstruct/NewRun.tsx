import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import Check from '../../shared/components/Check'
import { Fold } from '../../shared/components/Fold'
import ReadError from '../../shared/components/ReadError'
import { formatDuration, runTitle } from '../../shared/jobs/status'
import { useMapStore } from '../../shared/stores/mapStore'
import { capital } from '../../shared/utils/capital'
import { countOf } from '../../shared/utils/count'
import { percent } from '../../shared/utils/percent'
import type { Job } from '../../types/api'
import { useCoverageResult } from '../map/hooks/useCoverageResult'
import { leftOut } from '../overview/steps'
import { useImages } from '../review/useImages'
import { useFrameSelection } from '../review/useFrameSelection'
import { useSessions } from '../sessions/useSessions'
import { useSettings } from '../settings/api'
import { useSystemResources } from '../splat/queries'
import { usePhotosToUse, usePreflightReport, useTargetAreas, type Preset } from './queries'
import { RunOutcomeNote } from './RunOutcomeNote'
import { runOutcome } from './runOutcome'
import { Few, PhotoSizeNotes } from './RunPhotos'
import { lastLike } from './runSteps'

const PRESETS: Record<Preset, string> = { quick: 'Fewer iterations, faster.', full: 'Best quality, slower.' }

interface Props {
  sessionId: number
  /** This session's runs, the newest first. */
  runs: Job[]
  /** The one that is not finished. A session has one at a time. */
  live: Job | undefined
  onStarted: (id: number) => void
}

/** A run of the open session: the photos it takes, what the check found on them, how it runs, and Start. */
export default function NewRun({ sessionId, runs, live, onStarted }: Props) {
  const qc = useQueryClient()
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const [chosen, setChosen] = useState<Preset | null>(null)
  const [areaId, setAreaId] = useState<number | null>(null)
  const [others, setOthers] = useState<number[]>([])
  const noteId = useId()

  const { data: settings, isError: settingsFailed } = useSettings()
  const preset = chosen ?? (settings?.reconstruction.default_preset as Preset | undefined) ?? (settingsFailed ? 'quick' : undefined)
  const { data: areas } = useTargetAreas()
  const area = areas?.find(({ id }) => id === areaId)
  const sessionIds = [sessionId, ...others]
  const { data: photos, isLoadingError: photosFailed } = usePhotosToUse(sessionIds, areaId, preset)
  const { data: sessions } = useSessions(useMapStore((s) => s.selectedProjectId))
  const { data: report, isLoadingError: checkFailed } = usePreflightReport(sessionId)
  const { data: coverage } = useCoverageResult(sessionId)
  const { data: images = [] } = useImages(sessionId)
  const { data: selection } = useFrameSelection(sessionId)
  const outcome = runOutcome(useSystemResources().data)

  const start = useMutation({
    mutationFn: () => post<{ id: number }>('/reconstruction/start', {
      ...(others.length > 0 ? { session_ids: sessionIds } : { session_id: sessionId }),
      preset,
      ...(areaId !== null && { target_area_id: areaId }),
    }),
    onSuccess: ({ id }) => {
      onStarted(id)
      // Pending until the run is in the list, so that Start cannot be pressed in between.
      return qc.invalidateQueries({ queryKey: ['jobs'] })
    },
  })

  const total = (sessions ?? []).filter((s) => sessionIds.includes(s.id)).reduce((sum, s) => sum + s.photo_count, 0)
  const mergeable = (sessions ?? []).filter((s) => s.id !== sessionId && s.source === 'drone' && s.usable_count > 0)
  const picked = [
    others.length > 0 ? `from ${sessionIds.length} sessions` : selection?.image_ids.length && 'ticked in Frames',
    area && `taken in ${area.name}`,
  ].filter(Boolean).join(', ')
  const skipped = photos ? total - photos.total : 0

  const last = lastLike(runs, preset)
  const reason = live ? `${runTitle(live.id)} is not finished yet.`
    : photos?.total === 0 && !outcome?.blocked ? (area ? 'No photo was taken in this area.' : 'There are no photos to use.')
      : null

  return (
    <div className="fm-parts">
      <section aria-label="Photos">
        {photosFailed && <ReadError what="the photos" />}
        {photos && photos.total > 0 && <Few ids={photos.image_ids} />}
        <div className="flex flex-wrap items-center gap-x-6">
          {photos && (
            <p>
              <strong>
                {skipped > 0 ? `${photos.total} of ${countOf(total, 'photo')}` : countOf(photos.total, 'photo')}{picked ? ',' : '.'}
              </strong>{' '}
              {picked ? `${picked}.` : skipped > 0 && `${leftOut(skipped, images)} ${skipped === 1 ? 'is' : 'are'} skipped.`}
            </p>
          )}
          {/* Its words begin where the line does, also on a line of its own. */}
          <Button variant="quiet" className="-ml-3" onClick={() => setRequestedTab('review')}>Choose in Frames</Button>
        </div>
      </section>

      {checkFailed ? <ReadError what="the check of the photos" /> : !report ? <p role="status">Checking the photos…</p> : (
        <Check
          title="Check before the run"
          result={report.safe_to_reconstruct}
          findings={report.warnings}
          advice={report.safe_to_reconstruct !== 'yes' && report.recommended_action}
          columns={6}
          numbers={{
            GPS: percent(report.gps.completeness_pct),
            Time: percent(report.timestamps.completeness_pct),
            Overlap: percent(report.coverage.estimated_overlap_pct),
            Coverage: percent(coverage?.coverage_pct),
            Gaps: String(report.timestamps.gap_count),
            Duplicates: String(report.timestamps.duplicate_frames),
          }}
        />
      )}

      <section aria-label="How it runs">
        <fieldset className="fm-presets">
          <legend>Quality</legend>
          {(['quick', 'full'] as const).map((name) => {
            const numbers = settings?.reconstruction.presets[name]
            return (
              <label key={name}>
                <input type="radio" name="preset" checked={preset === name} onChange={() => setChosen(name)} />
                <strong>{capital(name)}</strong>{' '}
                <span>{PRESETS[name]}</span>{' '}
                {numbers && <small>{numbers.iterations.toLocaleString()} iterations, up to {numbers.max_gaussians.toLocaleString()} Gaussians</small>}
              </label>
            )
          })}
        </fieldset>
        <div className="fm-run-options">
          <label>
            <span>Area</span>
            <select value={areaId ?? ''} disabled={!areas?.length} onChange={(e) => setAreaId(e.target.value ? Number(e.target.value) : null)}>
              <option value="">All usable photos</option>
              {areas?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          {areas?.length === 0 && <span className="fm-muted">Areas are drawn in Plan.</span>}
          {mergeable.length > 0 && (
            <Fold title="Merge with other sessions">
              <p>For flights over the same place. The new run belongs to this session.{others.length > 0 && ' The check above is about this session only.'}</p>
              <div className="fm-merge">
                {mergeable.map(({ id, name, usable_count }) => (
                  <label key={id}>
                    <input
                      type="checkbox" checked={others.includes(id)}
                      onChange={(e) => setOthers(e.target.checked ? [...others, id] : others.filter((other) => other !== id))}
                    />
                    <span>{name}</span>{' '}
                    <span className="fm-muted">{countOf(usable_count, 'photo')}</span>
                  </label>
                ))}
              </div>
            </Fold>
          )}
        </div>
        {photos && <PhotoSizeNotes photos={photos} full={preset === 'full'} />}
        <div className="fm-start-run">
          <Button
            aria-describedby={noteId}
            disabled={!!reason || !!outcome?.blocked || preset === undefined}
            loading={start.isPending}
            loadingLabel="Starting…"
            // A double click starts one run.
            onClick={(e) => { if (e.detail < 2) start.mutate() }}
          >
            Start run
          </Button>
          {reason ? <span id={noteId}>{reason}</span> : (
            <RunOutcomeNote id={noteId}>
              {last && ` ${runTitle(last.id)} took ${formatDuration(last.started_at!, last.completed_at)}.`}
            </RunOutcomeNote>
          )}
        </div>
        {start.error && <p role="alert" className="fm-error">{start.error.message}</p>}
      </section>
    </div>
  )
}
