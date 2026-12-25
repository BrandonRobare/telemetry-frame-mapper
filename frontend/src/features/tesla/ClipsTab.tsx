import { useEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import Progress from '../../shared/components/Progress'
import TabHeader from '../../shared/components/TabHeader'
import { useMapStore } from '../../shared/stores/mapStore'
import DriveSection from './DriveSection'
import { isInspecting, ROLES, teslaCaptureKey, useTeslaCapture, type TeslaCapture } from './useTeslaCapture'

type Group = TeslaCapture['groups'][number]

const PROBLEMS: Record<string, string> = {
  partial_copy: 'Incomplete copy',
  corrupt: 'Not readable',
  unsupported: 'Unsupported format',
  encrypted: 'Encrypted',
  not_probed: 'Not examined',
  timed_out: 'Timed out',
  too_large: 'Too large',
  unreadable: 'Unreadable',
  changed: 'Changed',
}

const STATES: Record<TeslaCapture['inspection_state'], string> = {
  not_inspected: 'These clips have not been inspected yet.',
  pending: 'The inspection is waiting to start.',
  running: 'Inspecting the clips…',
  complete: 'The inspection is done.',
  failed: 'The inspection failed.',
  cancelled: 'The inspection was cancelled.',
  interrupted: 'The inspection was interrupted.',
}

const muted = { color: 'var(--text-muted)' }

/** A state in words, opening to why. A native disclosure, so keys and taps both work. */
function Why({ mark, label, color, children }: { mark: string; label: string; color: string; children: React.ReactNode }) {
  return (
    <details>
      <summary className="cursor-pointer" style={{ color, minHeight: 24, whiteSpace: 'nowrap' }}>
        {`${mark} ${label}`}
      </summary>
      <p className="text-xs" style={{ ...muted, margin: '4px 0 0', minWidth: 160, overflowWrap: 'anywhere' }}>{children}</p>
    </details>
  )
}

function Cell({ group, role }: { group: Group; role: string }) {
  const clip = group.clips.find((c) => c.role === role)
  if (clip?.state === 'usable') return <span style={{ color: 'var(--success)', whiteSpace: 'nowrap' }}>✓ Usable</span>
  if (clip) {
    return (
      <Why mark="!" label={PROBLEMS[clip.state] ?? clip.state} color="var(--warning)">
        {clip.message} File: {clip.name}
      </Why>
    )
  }
  if (group.missing_roles.includes(role)) {
    return (
      <Why mark="✕" label="Missing" color="var(--danger)">
        No file for this camera at this time. A file that was set aside is listed below the table.
      </Why>
    )
  }
  // Only pillar cameras are ever not expected: a four-camera car has none.
  return <span style={{ ...muted, whiteSpace: 'nowrap' }}>– Not recorded</span>
}

function Minutes({ groups }: { groups: Group[] }) {
  const stuck = { position: 'sticky', background: 'var(--surface)' } as const
  return (
    // Scrolls both ways by itself, so the camera names and the time stay in view.
    <div
      role="region"
      aria-label="Scrollable camera table"
      tabIndex={0}
      style={{ overflow: 'auto', maxHeight: '70vh', border: '1px solid var(--border)', background: 'var(--surface)' }}
    >
      <table aria-label="Cameras by minute" className="fm-table">
        <thead>
          <tr>
            <th scope="col" style={{ ...stuck, top: 0, left: 0, zIndex: 2 }}>Time</th>
            {ROLES.map(([role, label]) => (
              <th key={role} scope="col" style={{ ...stuck, top: 0, zIndex: 1 }}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={`${group.folder}/${group.event}/${group.timestamp_text}`}>
              <th scope="row" style={{ ...stuck, left: 0, color: 'var(--text)', verticalAlign: 'top' }}>
                {group.local_time.slice(0, 10)}
                <br />
                {group.local_time.slice(11)}
                {group.folder && <div style={muted}>{group.folder}</div>}
              </th>
              {ROLES.map(([role]) => (
                <td key={role} style={{ verticalAlign: 'top' }}><Cell group={group} role={role} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A Tesla session's recordings: inspect them, and see which cameras can be used when. */
export default function ClipsTab() {
  const sessionId = useMapStore((s) => s.selectedSessionId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const qc = useQueryClient()
  const { data, error, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useTeslaCapture(sessionId)

  // Coming back to the window is how a reconnected drive shows up.
  useEffect(() => {
    const look = () => void refetch()
    window.addEventListener('focus', look)
    return () => window.removeEventListener('focus', look)
  }, [refetch])

  const run = useMutation({
    mutationFn: (path: string) => post(path),
    onSettled: () => qc.invalidateQueries({ queryKey: teslaCaptureKey(sessionId) }),
  })
  // Another session must not show this one's failure.
  const { reset } = run
  useEffect(reset, [sessionId, reset])

  if (sessionId === null) {
    return (
      <EmptyState
        title="No session selected"
        description="Choose a session to see its clips."
        actionLabel="Open Overview"
        onAction={() => setRequestedTab('overview')}
      />
    )
  }

  const found = data?.pages[0]
  const groups = data?.pages.flatMap((page) => page.groups) ?? []
  const busy = isInspecting(found?.inspection_state)
  // The second click of a double click would land on the button that took this one's place.
  const once = (path: string) => (e: React.MouseEvent) => {
    if (e.detail < 2) run.mutate(path)
  }
  const problem = run.error ?? error

  return (
    <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
      <TabHeader title="Clips" description="Which recordings of this drive can be used." />
      <div className="flex-1 overflow-y-auto p-4 text-sm" style={{ color: 'var(--text)' }}>
        <p className="text-xs" style={{ ...muted, marginTop: 0 }}>
          This says whether the clips can be used. It does not say whether this computer can build a
          scene; see Reconstruct for that.
        </p>

        {problem && <p role="alert" style={{ color: 'var(--danger)' }}>{problem.message}</p>}
        {!found && !error && <p style={muted}>Loading clips…</p>}

        {found && (
          <>
            <p role="status">{STATES[found.inspection_state]}</p>
            {found.inspection_state !== 'cancelled' && found.inspection_error && (
              <p style={{ color: 'var(--danger)' }}>{found.inspection_error}</p>
            )}
            {busy && <Progress label="Inspection progress" />}
            {!found.media_available && (
              <p style={{ color: 'var(--warning)' }}>
                The drive or folder with these recordings is not connected.
                {found.manifest_state === 'ready' && ' What was found last time is shown below.'}
              </p>
            )}
            {found.manifest_state === 'inspect_again' && (
              <p style={{ color: 'var(--warning)' }}>
                The last result was stored by another version of the app and cannot be read. Inspect
                the clips again.
              </p>
            )}
            <div className="flex gap-2 flex-wrap" style={{ margin: '8px 0 16px' }}>
              {busy ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={run.isPending}
                  onClick={once(`/jobs/queue/${found.inspection_job_id}/cancel`)}
                >
                  Cancel inspection
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={run.isPending || !found.media_available}
                  onClick={once(`/sessions/${sessionId}/tesla/inspect`)}
                >
                  {found.inspection_state === 'not_inspected' ? 'Inspect' : 'Inspect again'}
                </Button>
              )}
            </div>

            {found.manifest_state === 'ready' && (
              <>
                <p>
                  {`Minutes: ${found.total_groups} · Complete: ${found.complete_groups} · With missing cameras: ${found.incomplete_groups} · Set-aside files: ${found.quarantine.length}`}
                </p>
                {found.encrypted_folder && (
                  <p style={{ color: 'var(--warning)' }}>
                    There is an encrypted folder. View or decrypt it in the car that recorded it, or
                    at dashcam.tesla.com, then select the result.
                  </p>
                )}
                <DriveSection
                  key={sessionId}
                  sessionId={sessionId}
                  inspected={found.digest}
                  canMeasure={found.media_available && !busy}
                />
                {groups.length > 0 ? <Minutes groups={groups} /> : <p style={muted}>No clips were found.</p>}
                {hasNextPage && (
                  <div className="flex items-center gap-2 flex-wrap" style={{ marginTop: 8 }}>
                    <Button variant="ghost" size="sm" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                      Show more
                    </Button>
                    <span className="text-xs" style={muted}>{groups.length} of {found.total_groups} minutes shown</span>
                  </div>
                )}
                {found.quarantine.length > 0 && (
                  <section style={{ marginTop: 20 }}>
                    <h2 className="text-sm font-semibold">Set-aside files</h2>
                    <ul style={{ paddingLeft: 18, margin: 0 }}>
                      {found.quarantine.map((file) => (
                        <li key={file.clip_id} style={{ overflowWrap: 'anywhere', marginBottom: 6 }}>
                          <span>{file.name}</span>
                          <div className="text-xs" style={muted}>{file.message}</div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
