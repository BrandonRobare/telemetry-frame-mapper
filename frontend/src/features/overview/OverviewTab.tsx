import ReadError from '../../shared/components/ReadError'
import { useMapStore } from '../../shared/stores/mapStore'
import { useQuickReport } from '../map/hooks/useQuickReport'
import { usePipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import BestResultCard from './BestResultCard'
import PipelineOverview from './PipelineOverview'
import RapidQACard from './RapidQACard'
import ReconstructionLogo3D from '../hero/ReconstructionLogo3D'
import LogoMark from '../../shared/components/LogoMark'
import CornerTicks from '../../shared/components/CornerTicks'
import Button from '../../shared/components/Button'
import { RECONSTRUCTION_ACTIVITY_LABELS } from '../../shared/jobs/status'

interface Props {
  onImport?: () => void
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div
      style={{
        background: 'var(--surface-2)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-md)',
        padding: '10px 14px',
      }}
    >
      <div className="text-xs" style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-display)' }}>{label}</div>
      <div className="font-semibold" style={{ fontFamily: 'var(--font-mono)', fontSize: 18, color: 'var(--accent-strong)', marginTop: 2 }}>
        {value}
      </div>
    </div>
  )
}

// Old rows can hold a status that is no longer in use.
function runLabel(latest: { status: string } | null | undefined): string {
  if (!latest) return latest === null ? 'none' : '—'
  return (RECONSTRUCTION_ACTIVITY_LABELS as Record<string, string>)[latest.status] ?? latest.status.replace('running_', '')
}

export default function OverviewTab({ onImport }: Props) {
  const selectedSessionId = useMapStore((s) => s.selectedSessionId)
  const { data: quickReport, isLoadingError: reportFailed } = useQuickReport(selectedSessionId)
  const status = usePipelineStatus(selectedSessionId)
  const { session, coverage, latest, states } = status
  if (!session && status.readFailed) return <ReadError />
  const covPct = coverage?.coverage_pct ?? null

  return (
    <div className="flex-1 overflow-y-auto" style={{ background: 'var(--bg)' }}>
      <div className="fm-overview-shell" style={{ maxWidth: 920, margin: '0 auto', padding: '24px 24px 48px' }}>
        <h1 className="sr-only">Overview</h1>
        {(status.readFailed || reportFailed) && <ReadError />}
        {/* The banner introduces the app; with a session open, its result comes first. */}
        {selectedSessionId === null && (
          <div
            className="fm-overview-hero tg-topo-backdrop relative overflow-hidden mb-5"
            style={{ height: 250, border: '1px solid var(--border-strong)' }}
          >
            <CornerTicks size={10} inset={5} label="no session" />
            <ReconstructionLogo3D stageStates={states} className="absolute inset-0 w-full h-full" />
            <div className="fm-overview-copy absolute" style={{ left: 26, top: 26, maxWidth: 360 }}>
              <div className="flex items-center gap-2">
                <LogoMark size={26} />
                <span style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 20, color: 'var(--text)' }}>
                  Telemetry Frame Mapper
                </span>
              </div>
              <p className="mt-2" style={{ fontSize: 13, color: 'var(--text-muted)', lineHeight: 1.55 }}>
                A capture becomes a measurable, explorable 3D site. One pipeline, end to end.
              </p>
            </div>
          </div>
        )}

        <BestResultCard status={status} />

        {/* Rapid QA card */}
        {quickReport && (
          <div className="mt-5">
            {/* The report's advice is about the frames; otherwise the session's state has the say. */}
            <RapidQACard
              report={quickReport}
              nextStep={status.state === 'needs_review' ? undefined : status.nextAction.label}
              overlap={status.source !== 'tesla'}
            />
          </div>
        )}

        {/* The pipeline */}
        <div className="mt-5" style={{ padding: '20px 22px', background: 'var(--surface)', border: '1px solid var(--border)' }}>
          <div className="flex items-baseline justify-between mb-4">
            <h2 style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 16, color: 'var(--text)', margin: 0 }}>
              The pipeline
            </h2>
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>
              {session ? `Session · ${session.name}` : selectedSessionId === null ? 'No session yet' : 'Loading session…'}
            </span>
          </div>
          {/* Keyed so the described stage follows the session and its progress. */}
          <PipelineOverview key={`${selectedSessionId}-${status.stage}`} stageStates={states} stageList={status.stageList} source={status.source} variant="full" onImport={onImport} />
        </div>

        {/* Session summary or import CTA */}
        {session ? (
          <div
            className="mt-5 grid gap-3"
            style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}
          >
            {status.source !== 'tesla' && (
              <>
                <Stat label="Frames" value={session.photo_count} />
                <Stat label="Usable" value={session.usable_count} />
                <Stat label="Coverage" value={covPct !== null ? `${covPct.toFixed(0)}%` : '—'} />
              </>
            )}
            <Stat label="Reconstruction" value={runLabel(latest)} />
          </div>
        ) : selectedSessionId === null && (
          <div
            className="fm-overview-cta mt-5 flex items-center justify-between gap-4"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', padding: '18px 20px' }}
          >
            <div>
              <div style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 14, color: 'var(--text)' }}>
                Start with a capture
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
                Import a DJI video + frames to light up the pipeline.
              </div>
            </div>
            <div className="fm-overview-cta-actions flex items-center gap-3 shrink-0">
              <Button onClick={onImport}>Import a capture</Button>
              <span style={{ fontSize: 11, color: 'var(--text-faint)', fontFamily: 'var(--font-mono)' }}>.jpg frames in a folder</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
