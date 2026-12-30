import { useEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Caution, StatusBadge, type StateKind } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import EmptyState from '../../shared/components/EmptyState'
import Progress from '../../shared/components/Progress'
import { countOf } from '../../shared/utils/count'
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
function Why({ label, kind, children }: { label: string; kind: StateKind; children: React.ReactNode }) {
  return (
    <details>
      <summary style={{ whiteSpace: 'nowrap' }}>
        <StatusBadge kind={kind} label={label} />
      </summary>
      <p className="text-xs" style={{ ...muted, margin: '4px 0 0', minWidth: 160, overflowWrap: 'anywhere' }}>{children}</p>
    </details>
  )
}

function Cell({ group, role }: { group: Group; role: string }) {
  const clip = group.clips.find((c) => c.role === role)
  if (clip?.state === 'usable') return <StatusBadge kind="done" label="Usable" />
  if (clip) {
    return (
      <Why label={PROBLEMS[clip.state] ?? clip.state} kind="caution">
        {clip.message} File: {clip.name}
      </Why>
    )
  }
  if (group.missing_roles.includes(role)) {
    return (
      <Why label="Missing" kind="failed">
        No file for this camera at this time. A file that was set aside is listed below the table.
      </Why>
    )
  }
  // Only pillar cameras are ever not expected: a four-camera car has none.
  return <StatusBadge kind="plain" label="Not recorded" />
}

function Minutes({ groups }: { groups: Group[] }) {
  const stuck = { position: 'sticky', background: 'var(--surface)' } as const
  return (
    // Scrolls both ways by itself, so the camera names and the time stay in view.
    <div
      className="fm-panel"
      role="region"
      aria-label="Scrollable camera table"
      tabIndex={0}
      style={{ overflow: 'auto', maxHeight: '70vh' }}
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

/** "4 minutes: 3 complete, 1 with missing cameras. 2 files set aside." */
function summary({ total_groups: all, complete_groups: whole, incomplete_groups: some, quarantine }: TeslaCapture) {
  const kinds = [whole && `${whole} complete`, some && `${some} with missing cameras`].filter(Boolean).join(', ')
  return `${countOf(all, 'minute')}${kinds && `: ${kinds}`}.${quarantine.length ? ` ${countOf(quarantine.length, 'file')} set aside.` : ''}`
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
  const ready = found?.manifest_state === 'ready'


  const inspect = busy ? (
    <Button
      variant="ghost"
      disabled={run.isPending}
      onClick={once(`/jobs/queue/${found!.inspection_job_id}/cancel`)}
    >
      Cancel inspection
    </Button>
  ) : (
    <Button
      variant={ready ? 'quiet' : 'ghost'}
      disabled={run.isPending || !found?.media_available}
      onClick={once(`/sessions/${sessionId}/tesla/inspect`)}
    >
      {found?.inspection_state === 'not_inspected' ? 'Inspect' : 'Inspect again'}
    </Button>
  )
  return (
    <div className="fm-clips">
      <h1 className="sr-only">Clips</h1>
      {problem && <p role="alert" style={{ color: 'var(--danger)' }}>{problem.message}</p>}
      {!found && !error && <p className="fm-muted">Loading clips…</p>}

      {found && (
        <>
          <p role="status" className={found.inspection_state === 'complete' ? 'sr-only' : undefined}>{STATES[found.inspection_state]}</p>
          {found.inspection_state !== 'cancelled' && found.inspection_error && (
            <p style={{ color: 'var(--danger)' }}>{found.inspection_error}</p>
          )}
          {busy && <Progress label="Inspection progress" />}
          {!found.media_available && (
            <Caution>
              The drive or folder with these recordings is not connected.
              {ready && ' What was found last time is shown below, without its pictures.'}
            </Caution>
          )}
          {found.manifest_state === 'inspect_again' && (
            <Caution>
              The last result was stored by another version of the app and cannot be read. Inspect
              the clips again.
            </Caution>
          )}
          {found.encrypted_folder && (
            <Caution>
              There is an encrypted folder. View or decrypt it in the car that recorded it, or
              at dashcam.tesla.com, then select the result.
            </Caution>
          )}
          {!ready && <div>{inspect}</div>}

          {ready && (
            <>
              <DriveSection
                key={sessionId}
                sessionId={sessionId}
                inspected={found.digest}
                connected={found.media_available}
                canMeasure={found.media_available && !busy}
                tools={(
                  <>
                    <p className="fm-muted">{summary(found)}</p>
                    <div className="fm-tools">{inspect}</div>
                  </>
                )}
              />
              <details open={found.total_groups === 0 || undefined}>
                <summary>Files of each minute</summary>
                {groups.length > 0 ? <Minutes groups={groups} /> : <p className="fm-muted">No clips were found.</p>}
                {hasNextPage && (
                  <p>
                    <Button variant="ghost" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
                      Show more
                    </Button>{' '}
                    <span className="fm-muted">{groups.length} of {found.total_groups} minutes shown</span>
                  </p>
                )}
                {found.quarantine.length > 0 && (
                  <>
                    <h2>Set-aside files</h2>
                    <ul>
                      {found.quarantine.map((file) => (
                        <li key={file.clip_id}>
                          {file.name}
                          <div className="fm-muted text-xs">{file.message}</div>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </details>
            </>
          )}
        </>
      )}
    </div>
  )
}
