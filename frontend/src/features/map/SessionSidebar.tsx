import ReadError from '../../shared/components/ReadError'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Session, CoverageResult, Footprint } from '../../types/api'
import { useMapStore } from '../../shared/stores/mapStore'
import { apiUrl, get } from '../../shared/api/client'
import { useRunCoverage } from '../../shared/api/mutations'
import { Button } from '../../shared/components/Button'
import { Skeleton } from '../../shared/components/Skeleton'
import SessionTagsNotes from '../sessions/SessionTagsNotes'
import FootprintList from './FootprintList'

interface TargetAreaOption { id: number; name: string }


interface Props {
  session: Session | undefined
  coverage: CoverageResult | null | undefined
  frameCount: number
  isLoading?: boolean
  readFailed?: boolean
  footprints?: Footprint[]
  selected?: number | null
  onSelect?: (id: number) => void
}

function StatCard({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <div className="p-2" style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
      <div className="text-xs" style={{ color: 'var(--text-muted)' }}>{label}</div>
      <div
        className="fm-number text-lg"
        style={{ color: color ?? 'var(--text)' }}
      >
        {value}
      </div>
    </div>
  )
}

function SidebarSkeleton() {
  return (
    <aside
      className="fm-session-sidebar shrink-0 flex flex-col gap-3"
      style={{ width: 200, background: 'var(--surface)', borderLeft: '1px solid var(--border)', padding: 12 }}
    >
      <Skeleton width="60%" height={10} />
      <Skeleton width="80%" height={14} />
      <div className="grid grid-cols-2 gap-1.5" style={{ marginTop: 4 }}>
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', padding: 8 }}>
            <Skeleton width="70%" height={8} />
            <div style={{ height: 6 }} />
            <Skeleton width="50%" height={12} />
          </div>
        ))}
      </div>
      <Skeleton width="100%" height={6} radius="999px" />
      <Skeleton width="100%" height={32} radius="var(--radius-sm)" style={{ marginTop: 'auto' }} />
    </aside>
  )
}

export default function SessionSidebar({
  session, coverage, frameCount, isLoading, readFailed, footprints = [], selected = null, onSelect = () => {},
}: Props) {
  const { sidebarOpen, toggleSidebar } = useMapStore()
  const [targetAreaId, setTargetAreaId] = useState<number | null>(null)
  const runCoverage = useRunCoverage()

  const { data: targetAreas } = useQuery<TargetAreaOption[]>({
    queryKey: ['target-areas'],
    queryFn: () => get<TargetAreaOption[]>('/target-areas/'),
  })

  if (!sidebarOpen) {
    // No explicit width: the 24px WCAG target floor in index.css sizes the rail.
    return (
      <Button variant="quiet" onClick={toggleSidebar} title="Expand sidebar" className="fm-square shrink-0">
        ‹
      </Button>
    )
  }

  if (!readFailed && isLoading && !session) {
    return <SidebarSkeleton />
  }

  if (readFailed || !session) {
    return (
      <aside
        className="fm-session-sidebar shrink-0 flex flex-col items-center justify-center gap-2"
        style={{ width: 200, background: 'var(--surface)', borderLeft: '1px solid var(--border)', padding: 16 }}
      >
        <ReadError />
      </aside>
    )
  }

  const covPct = coverage?.coverage_pct ?? null
  const importedAgo = session.imported_at
    ? new Date(session.imported_at).toLocaleDateString()
    : '—'

  function downloadFile(path: string) {
    window.open(apiUrl(path), '_blank')
  }

  return (
    <aside
      className="fm-session-sidebar shrink-0 flex flex-col overflow-y-auto"
      style={{ width: 200, background: 'var(--surface)', borderLeft: '1px solid var(--border)' }}
    >
      {/* Session header */}
      <div className="p-3" style={{ borderBottom: '1px solid var(--border)' }}>
        <div className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          Session
        </div>
        <div className="text-sm font-semibold" style={{ color: 'var(--text)' }}>{session.name}</div>
        <div className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>Imported {importedAgo}</div>
      </div>

      {footprints.length > 0 && (
        <FootprintList
          key={session.id}
          sessionId={session.id}
          footprints={footprints}
          selected={selected}
          onSelect={onSelect}
        />
      )}

      {/* Stats grid */}
      <div className="p-3" style={{ borderBottom: '1px solid var(--border)' }}>
        <div className="grid grid-cols-2 gap-1.5">
          <StatCard label="Mapped" value={frameCount} />
          <StatCard label="Usable" value={session.usable_count} />
          <StatCard label="Frames" value={session.photo_count} />
          <StatCard label="Coverage" value={covPct !== null ? `${covPct.toFixed(0)}%` : '—'} />
        </div>
      </div>

      {/* Coverage bar */}
      {covPct !== null && (
        <div className="px-3 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
          <div className="flex justify-between text-xs mb-1">
            <span style={{ color: 'var(--text-muted)' }}>Coverage</span>
            <span style={{ color: 'var(--text)' }}>{covPct.toFixed(0)}%</span>
          </div>
          <div className="rounded-full h-1" style={{ background: 'var(--surface-2)' }}>
            <div
              className="h-full rounded-full transition-all duration-700"
              style={{ width: `${covPct}%`, background: 'var(--accent)' }}
            />
          </div>
        </div>
      )}

      {/* Tags + operator notes */}
      <SessionTagsNotes key={session.id} session={session} />

      {/* Quality flags */}
      <div className="px-3 py-2 flex-1" style={{ borderBottom: '1px solid var(--border)' }}>
        <div className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          Quality Flags
        </div>
        <div className="space-y-1">
          <div className="flex justify-between text-xs">
            <span style={{ color: 'var(--text-muted)' }}>Good</span>
            <span style={{ color: 'var(--text)' }}>{session.usable_count}</span>
          </div>
          <div className="flex justify-between text-xs">
            <span style={{ color: 'var(--text-muted)' }}>Blurry/Dark</span>
            <span style={{ color: 'var(--text)' }}>{Math.max(0, session.photo_count - session.usable_count)}</span>
          </div>
        </div>
      </div>

      {/* Downloads */}
      <div className="px-3 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
        <div className="text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
          Downloads
        </div>
        <div className="grid gap-1.5" style={{ gridTemplateColumns: 'max-content 1fr 1fr' }}>
          {(['geojson', 'kml', 'kmz'] as const).map((format) => (
            <Button
              variant="ghost"
              key={`footprints-${format}`}
              onClick={() => downloadFile(`/footprints/export?session_id=${session.id}&format=${format}`)}
              disabled={frameCount === 0}
            >
              FP {format.toUpperCase()}
            </Button>
          ))}
          {(['geojson', 'kml', 'kmz'] as const).map((format) => (
            <Button
              variant="ghost"
              key={`coverage-${format}`}
              onClick={() => downloadFile(`/coverage/results/export?session_id=${session.id}&format=${format}`)}
              disabled={!coverage?.id}
            >
              Cov {format.toUpperCase()}
            </Button>
          ))}
        </div>
        {!isLoading && frameCount === 0 && (
          <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>No footprints to download yet.</p>
        )}
        {!coverage?.id && (
          <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>
            Run coverage analysis below to download coverage.
          </p>
        )}
      </div>

      {/* CTA */}
      {(() => {
        const areas = targetAreas ?? []
        const selectedId = targetAreaId ?? areas[0]?.id ?? null
        const disabled = runCoverage.isPending || selectedId === null
        return (
          <div className="m-3 flex flex-col gap-2">
            {areas.length > 0 ? (
              <select
                aria-label="Target area"
                value={selectedId ?? ''}
                onChange={(e) => setTargetAreaId(e.target.value ? Number(e.target.value) : null)}
              >
                {areas.map((ta) => (
                  <option key={ta.id} value={ta.id}>{ta.name}</option>
                ))}
              </select>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Draw a target area in Plan first.
              </p>
            )}
            <Button
              onClick={() => selectedId !== null && runCoverage.mutate({ sessionId: session.id, targetAreaId: selectedId })}
              disabled={disabled}
            >
              {runCoverage.isPending ? 'Running…' : 'Run coverage analysis'}
            </Button>
          </div>
        )
      })()}
    </aside>
  )
}
