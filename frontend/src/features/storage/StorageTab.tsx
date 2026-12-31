import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import ReadError from '../../shared/components/ReadError'
import Table from '../../shared/components/Table'
import { formatMoment } from '../../shared/utils/day'
import type { BackupScheduleStatus, ListedSession, StorageStats } from '../../types/api'
import { useSessions } from '../sessions/useSessions'
import CleanUp from './CleanUp'
import { formatBytes } from './formatBytes'
import SingleFiles from './SingleFiles'

// The greys only part the bar. The table under it says which part is which.
const FOLDERS = {
  imports: { label: 'Imports', holds: 'Original photos and clips', grey: 'var(--text)' },
  processed: { label: 'Processed files', holds: 'Small pictures of them, for the screens', grey: 'var(--text-faint)' },
  exports: { label: 'Exports', holds: '3D scenes and the files made from them', grey: 'var(--text-muted)' },
  data: { label: 'App data', holds: 'Database, run logs and working files of runs', grey: 'var(--border-strong)' },
}

const shareOf = (bytes: number, total: number) => {
  const share = (bytes / (total || 1)) * 100
  return bytes > 0 && share < 1 ? 'under 1%' : `${share.toFixed(0)}%`
}

/** Whose small pictures a folder holds. */
function ownerOf(folder: string, sessions: ListedSession[] | undefined): string {
  const session = sessions?.find((s) => String(s.id) === folder)
  if (session) return session.name
  if (folder === 'thumbs') return 'Pictures of scenes'
  return /^\d+$/.test(folder) ? `Session ${folder}${sessions ? ', deleted' : ''}` : folder
}

const BACKUP_RESULTS: Record<string, string> = {
  failed: 'The last backup failed. Look in the log of the server, and at backup in config.yaml.',
  configuration_error: 'A backup cannot be made like this. Look at backup in config.yaml.',
}

function DailyBackup() {
  const { data } = useQuery<BackupScheduleStatus>({
    queryKey: ['backup-schedule'],
    queryFn: () => get<BackupScheduleStatus>('/storage/backup-schedule'),
    refetchInterval: 60_000,
  })
  if (!data) return null
  const { result, last_run, next_run } = data
  const wrong = BACKUP_RESULTS[result?.status ?? '']
  return (
    <section>
      <h2>Daily backup</h2>
      {data.enabled ? (
        <>
          <p>Every day at {data.daily_at}, by the clock of the server.{next_run && ` The next one is on ${formatMoment(next_run)}.`}</p>
          {data.running && <StatusBadge kind="plain" label="Running" />}
          {wrong ? <StatusBadge kind="failed" label={wrong} /> : (
            <p className="fm-muted">
              {result?.status === 'success' && last_run ? `The last one was made on ${formatMoment(last_run)}${result.snapshot_id ? ` (${result.snapshot_id})` : ''}.`
                : 'None was made since the server started.'}
            </p>
          )}
        </>
      ) : <p className="fm-muted">Off. Set it up in config.yaml under backup.</p>}
    </section>
  )
}

/** How much the app keeps, and what can go. A section of Settings. */
export default function StorageTab() {
  const { data, isLoading, dataUpdatedAt } = useQuery<StorageStats>({
    queryKey: ['storage-summary'],
    queryFn: () => get<StorageStats>('/storage/summary'),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
  const { data: sessions } = useSessions('all')

  if (isLoading) return <p role="status">Adding up the files…</p>
  if (!data) return <ReadError />

  const folders = Object.entries(data.by_type) as [keyof typeof FOLDERS, number][]
  const small = data.by_session.filter((one) => one.bytes > 0).sort((a, b) => b.bytes - a.bytes)
  return (
    <>
      <p className="fm-muted">The app keeps {formatBytes(data.total_bytes)}, as of {formatMoment(new Date(dataUpdatedAt).toISOString())}.</p>
      {data.errors.length > 0 && (
        <div role="status">
          <Caution>Some files could not be read, so these totals are too low:</Caution>
          <ul>{data.errors.map(({ location, error }) => <li key={location}>{location}: {error}</li>)}</ul>
        </div>
      )}
      <section>
        <div className="fm-shares" aria-hidden="true">
          {folders.map(([key, bytes]) => bytes > 0 && <span key={key} style={{ flexGrow: bytes, background: FOLDERS[key].grey }} />)}
        </div>
        <Table label="What is kept" columns={['Folder', 'Size', 'Share']}>
          {folders.map(([key, bytes]) => (
            <tr key={key}>
              <td>
                <span className="fm-swatch" style={{ background: FOLDERS[key].grey }} />
                <strong>{FOLDERS[key].label}</strong> <small>{FOLDERS[key].holds}</small>
              </td>
              <td>{formatBytes(bytes)}</td>
              <td>{shareOf(bytes, data.total_bytes)}</td>
            </tr>
          ))}
        </Table>
      </section>
      <CleanUp />
      <SingleFiles />
      {small.length > 0 && (
        <section>
          <h2>Small pictures of each session</h2>
          <p className="fm-muted">Made at import, and counted under Processed files. Original photos and scenes are not in these numbers.</p>
          <Table label="Small pictures of each session" columns={['Session', 'Size']}>
            {small.map(({ session_id, bytes }) => (
              <tr key={session_id}>
                <td>{ownerOf(session_id, sessions)}</td>
                <td>{formatBytes(bytes)}</td>
              </tr>
            ))}
          </Table>
        </section>
      )}
      <DailyBackup />
    </>
  )
}
