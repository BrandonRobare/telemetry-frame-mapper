import ReadError from '../../shared/components/ReadError'
import { useState } from 'react'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { del, get, post } from '../../shared/api/client'
import type { BackupScheduleStatus, StorageStats, StorageFileItem, StorageFileList, PolicyResult } from '../../types/api'
import { formatBytes } from './formatBytes'
import { Caution, StatusBadge } from '../../shared/components/Badge'
import TabHeader from '../../shared/components/TabHeader'
import { Button } from '../../shared/components/Button'
import { useToast } from '../../shared/hooks/useToast'
import ConfirmDialog from '../../shared/components/ConfirmDialog'

function useStorageSummary() {
  return useQuery<StorageStats>({
    queryKey: ['storage-summary'],
    queryFn: () => get<StorageStats>('/storage/summary'),
    refetchInterval: 60_000,
    staleTime: 30_000,
  })
}

function useBackupSchedule() {
  return useQuery<BackupScheduleStatus>({
    queryKey: ['backup-schedule'],
    queryFn: () => get<BackupScheduleStatus>('/storage/backup-schedule'),
    refetchInterval: 60_000,
  })
}

const DIRECTORIES = ['imports', 'processed', 'exports'] as const
type Directory = (typeof DIRECTORIES)[number]

function useStorageFiles(directory: Directory) {
  return useQuery<StorageFileList>({
    queryKey: ['storage-files', directory],
    queryFn: () => get<StorageFileList>(`/storage/files?directory=${directory}`),
  })
}

// ---- Lifecycle Policy Panel ----

interface PolicyRuleInput {
  target: string
  age_days: number | null
  disk_pct: number | null
}

const TARGETS = [
  { value: 'raw_frames', label: 'Original photos' },
  { value: 'colmap_intermediates', label: 'COLMAP feature databases (finished runs only)' },
  { value: 'reconstruction_artifacts', label: 'Reconstruction Artifacts (splats, meshes, LAS)' },
]

const emptyRule: PolicyRuleInput = { target: '', age_days: null, disk_pct: null }

function PolicyConfirmation({ result }: { result: PolicyResult }) {
  return (
    <div style={{ maxHeight: '50vh', overflowY: 'auto', overflowWrap: 'anywhere' }}>
      {['delete', 'archive'].map((action) => {
        const items = result.candidates.filter((item) => item.action === action)
        if (!items.length) return null
        const sessions = items.filter((item) => item.session_id != null)
        const others = items.length - sessions.length
        const verb = action === 'delete' ? 'Delete' : 'Move'
        return (
          <div key={action}>
            {sessions.length > 0 && (
              <>
                {verb} the original photos of {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'}?
                <ul className="list-disc pl-5">
                  {sessions.map((item) => (
                    <li key={item.path}>{item.session_name} (#{item.session_id})</li>
                  ))}
                </ul>
              </>
            )}
            {others > 0 && <div>{verb} {others} {others === 1 ? 'item' : 'items'} from finished runs?</div>}
            {action === 'delete'
              ? <strong>Deletion cannot be undone.</strong>
              : <div>Files move to exports/storage_archive. Moving frees no space if exports is on the same disk.</div>}
          </div>
        )
      })}
      <div>Total size: {formatBytes(result.summary.total_bytes)}</div>
    </div>
  )
}

function LifecyclePolicy() {
  const { addToast } = useToast()
  const qc = useQueryClient()

  const [rules, setRules] = useState([emptyRule])
  const [result, setResult] = useState<PolicyResult | null>(null)
  const [showConfirm, setShowConfirm] = useState(false)

  const policyMutation = useMutation({
    mutationFn: (preview_id: string | undefined) =>
      post<PolicyResult>('/storage/apply-policy', { rules, execute: preview_id !== undefined, preview_id }),
    onMutate: () => setResult(null),
    onSuccess: (data) => {
      setResult(data)
      if (data.executed) {
        const { removed, archived, failed } = data.executed
        addToast(
          `Policy applied: ${removed.length} deleted, ${archived.length} moved, ${failed.length} failed`,
          failed.length ? 'error' : 'success',
        )
        void qc.invalidateQueries({ queryKey: ['storage-summary'] })
        void qc.invalidateQueries({ queryKey: ['storage-files'] })
      }
    },
    onError: (err: Error) => addToast(`Policy error: ${err.message}`, 'error'),
  })

  function addRule() {
    setResult(null)
    setRules((prev) => [...prev, emptyRule])
  }

  function removeRule(index: number) {
    setResult(null)
    setRules((prev) => prev.filter((_, i) => i !== index))
  }

  function updateRule(index: number, patch: Partial<PolicyRuleInput>) {
    setResult(null)
    setRules((prev) =>
      prev.map((r, i) => (i === index ? { ...r, ...patch } : r))
    )
  }

  const ready = rules.every((rule) => rule.target && (
    rule.age_days !== null
      ? Number.isInteger(rule.age_days) && rule.age_days >= 0 && rule.age_days <= 365
      : rule.disk_pct !== null && rule.disk_pct >= 1 && rule.disk_pct <= 99
  ))
  const preview = result?.mode === 'dry-run' && result.candidates.length > 0 ? result : null

  return (
    <section
      className="p-5 flex flex-col gap-4"
      style={{ background: 'var(--surface)', border: '1px solid var(--border)', marginTop: 20 }}
    >
      <div>
        <h2 className="text-base font-semibold" style={{ color: 'var(--text)', margin: 0 }}>
          Lifecycle Policy
        </h2>
        <p className="text-xs mt-1" style={{ color: 'var(--text-muted)', margin: '4px 0 0' }}>
          Define retention rules by age or disk pressure. Dry-run first to preview
          before executing.
        </p>
      </div>

      {rules.map((rule, i) => (
        <fieldset
          key={i}
          disabled={policyMutation.isPending}
          className="flex flex-col gap-2 p-3"
          style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-2 flex-wrap">
            <select
              aria-label={`Rule ${i + 1} target`}
              value={rule.target}
              onChange={(e) => updateRule(i, { target: e.target.value })}
              style={{
                padding: '4px 8px', fontSize: 'var(--text-xs)', borderRadius: 'var(--radius-sm)',
                background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)',
              }}
            >
              <option value="">Choose what to clean up</option>
              {TARGETS.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>

            <label className="text-xs" style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
              <input
                type="radio"
                checked={rule.age_days !== null}
                onChange={() => updateRule(i, { age_days: 30, disk_pct: null })}
              />
              Age (days)
            </label>
            <input
              type="number"
              min={0}
              aria-label="Age in days"
              max={365}
              value={rule.age_days ?? ''}
              disabled={rule.disk_pct !== null}
              onChange={(e) => updateRule(i, { age_days: e.target.value ? Number(e.target.value) : null, disk_pct: null })}
              style={{
                width: 64, padding: '4px 6px', fontSize: 'var(--text-xs)',
                borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)',
                background: 'var(--surface)', color: 'var(--text)',
              }}
            />

            <label className="text-xs" style={{ color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
              <input
                type="radio"
                checked={rule.disk_pct !== null}
                onChange={() => updateRule(i, { age_days: null, disk_pct: 80 })}
              />
              Disk %
            </label>
            <input
              type="number"
              min={1}
              aria-label="Disk usage percentage"
              max={99}
              value={rule.disk_pct ?? ''}
              disabled={rule.age_days !== null}
              onChange={(e) => updateRule(i, { age_days: null, disk_pct: e.target.value ? Number(e.target.value) : null })}
              style={{
                width: 56, padding: '4px 6px', fontSize: 'var(--text-xs)',
                borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)',
                background: 'var(--surface)', color: 'var(--text)',
              }}
            />

            {rules.length > 1 && (
              <Button variant="danger" size="sm" onClick={() => removeRule(i)} style={{ fontSize: 'var(--text-xs)', marginLeft: 'auto' }}>
                Remove
              </Button>
            )}
          </div>
        </fieldset>
      ))}

      <div className="flex items-center gap-2 flex-wrap">
        <Button variant="ghost" size="sm" onClick={addRule} disabled={policyMutation.isPending} style={{ fontSize: 'var(--text-xs)' }}>
          + Add Rule
        </Button>

        <Button
          variant="primary"
          size="sm"
          onClick={() => policyMutation.mutate(undefined)}
          disabled={policyMutation.isPending || !ready}
          style={{ fontSize: 'var(--text-xs)', marginLeft: 'auto' }}
        >
          {policyMutation.isPending ? 'Running...' : 'Dry Run'}
        </Button>

        <Button
          variant="danger"
          size="sm"
          onClick={() => setShowConfirm(true)}
          disabled={policyMutation.isPending || !preview}
          style={{ fontSize: 'var(--text-xs)' }}
        >
          Execute
        </Button>
      </div>

      {policyMutation.isPending && (
        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Evaluating policy...</div>
      )}

      {result && !policyMutation.isPending && (
        <div
          className="p-3 flex flex-col gap-2 text-xs"
          style={{ background: 'var(--surface-2)', border: '1px solid var(--border)' }}
        >
          <div style={{ color: 'var(--text)', fontWeight: 600 }}>
            {result.mode === 'dry-run' ? 'Dry Run Result' : 'Execute Result'}
          </div>
          <div style={{ color: 'var(--text-muted)' }}>
            {result.summary.total_items} candidates · {formatBytes(result.summary.total_bytes)}
            {result.summary.actions && (
              <span> · {Object.entries(result.summary.actions).map(([k, v]) => `${v} ${k === 'archive' ? 'move' : k}`).join(', ')}</span>
            )}
          </div>

          {result.candidates.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-xs)' }}>
              <thead>
                <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
                  <th style={{ padding: '3px 6px', borderBottom: '1px solid var(--border)', fontWeight: 500 }}>Path</th>
                  <th style={{ padding: '3px 6px', borderBottom: '1px solid var(--border)', fontWeight: 500, textAlign: 'right' }}>Size</th>
                  <th style={{ padding: '3px 6px', borderBottom: '1px solid var(--border)', fontWeight: 500 }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {result.candidates.slice(0, 20).map((c, idx) => (
                  <tr key={idx} style={{ borderBottom: '1px solid var(--border)' }}>
                    <td style={{ padding: '3px 6px', color: 'var(--text)', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={c.path}>
                      {c.path}
                    </td>
                    <td style={{ padding: '3px 6px', color: 'var(--text)', textAlign: 'right' }}>
                      {formatBytes(c.bytes)}
                    </td>
                    <td style={{ padding: '3px 6px', color: c.action === 'delete' ? 'var(--danger)' : 'var(--warning)' }}>
                      {c.action === 'archive' ? 'Move' : 'Delete'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {result.candidates.length > 20 && (
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              ...and {result.candidates.length - 20} more candidates
            </div>
          )}

          {result.executed && (
            <div style={{ color: 'var(--success)', marginTop: 4 }}>
              Deleted: {result.executed.removed.length}
              {result.executed.archived.length > 0 && (
                <>
                  <div>Moved: {result.executed.archived.length}</div>
                  <ul style={{ overflowWrap: 'anywhere' }}>
                    {result.executed.archived.map((item) => (
                      <li key={item.path}>{item.archive_path}</li>
                    ))}
                  </ul>
                </>
              )}
              {result.executed.unrecorded?.length > 0 && (
                <span style={{ color: 'var(--danger)' }}>
                  {' '}{result.executed.unrecorded.length} deleted, but the record could not be
                  updated. The next run will repair it.
                </span>
              )}
              {result.executed.failed.length > 0 && (
                <span style={{ color: 'var(--danger)' }}>
                  {' '}Failed: {result.executed.failed.length}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={showConfirm && !!preview}
        title="Confirm cleanup"
        description={preview && <PolicyConfirmation result={preview} />}
        confirmLabel="Execute policy"
        danger
        loading={policyMutation.isPending}
        onCancel={() => setShowConfirm(false)}
        onConfirm={() => {
          setShowConfirm(false)
          if (preview) policyMutation.mutate(preview.preview_id)
        }}
      />
    </section>
  )
}

function BackupSchedule() {
  const { data } = useBackupSchedule()
  if (!data) return null

  const result = data.result?.status
  const resultCopies: Record<string, string> = {
    success: `Last backup succeeded${data.result?.snapshot_id ? ` (${data.result.snapshot_id})` : ''}.`,
    failed: 'Last backup failed. Check the server log and backup configuration.',
    configuration_error: 'Scheduled backup configuration needs attention.',
  }
  const resultCopy = resultCopies[result ?? ''] ?? 'No backup has run since this server started.'

  return (
    <section
      className="p-5 flex flex-col gap-2"
      style={{ background: 'var(--surface)', border: '1px solid var(--border)', marginTop: 20 }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h2 className="text-base font-semibold" style={{ color: 'var(--text)', margin: 0 }}>Scheduled Backup</h2>
          <p className="text-xs mt-1" style={{ color: 'var(--text-muted)', margin: '4px 0 0' }}>
            {data.enabled ? `Daily at ${data.daily_at} (server local time).` : 'Disabled in config.yaml.'}
          </p>
        </div>
        {data.running && <StatusBadge kind="plain" label="Running…" />}
      </div>
      {data.enabled && (
        <>
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Last run: {data.last_run ?? 'Never'}
          </div>
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Next run: {data.next_run ?? 'Not scheduled'}
          </div>
          <div className="text-xs" style={{ color: result === 'failed' ? 'var(--danger)' : 'var(--text-muted)' }}>
            {resultCopy}
          </div>
        </>
      )}
    </section>
  )
}

// ---- File Browser ----

function FileBrowser() {
  const qc = useQueryClient()
  const { addToast } = useToast()
  const [dir, setDir] = useState<Directory>('imports')
  const [deleting, setDeleting] = useState<string | null>(null)
  const [fileToDelete, setFileToDelete] = useState<StorageFileItem | null>(null)
  const { data, isLoading, isLoadingError } = useStorageFiles(dir)

  async function handleDelete(file: StorageFileItem) {
    setDeleting(file.path)
    try {
      await del(`/storage/file?directory=${dir}&filename=${encodeURIComponent(file.name)}`)
      setFileToDelete(null)
    } catch (e) {
      addToast(`Couldn't delete ${file.name}: ${e instanceof Error ? e.message : 'unknown error'}`, 'error')
      return
    } finally {
      setDeleting(null)
    }
    void qc.invalidateQueries({ queryKey: ['storage-files', dir] })
    void qc.invalidateQueries({ queryKey: ['storage-summary'] })
  }

  return (
    <div style={{ marginTop: 20 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        {DIRECTORIES.map((d) => (
          <Button
            type="button"
            variant={dir === d ? 'primary' : 'ghost'}
            size="sm"
            key={d}
            onClick={() => setDir(d)}
            style={{ borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)' }}
          >
            {d}
          </Button>
        ))}
      </div>
      {isLoading ? (
        <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>Loading...</div>
      ) : isLoadingError ? <ReadError /> : (data?.files ?? []).length === 0 ? (
        <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>No files in {dir}.</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-xs)' }}>
          <thead>
            <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
              <th style={{ padding: '4px 8px', borderBottom: '1px solid var(--border)', fontWeight: 500 }}>Name</th>
              <th style={{ padding: '4px 8px', borderBottom: '1px solid var(--border)', fontWeight: 500, textAlign: 'right' }}>Size</th>
              <th style={{ padding: '4px 8px', borderBottom: '1px solid var(--border)', fontWeight: 500, textAlign: 'right' }}>Modified</th>
              <th style={{ padding: '4px 8px', borderBottom: '1px solid var(--border)' }} />
            </tr>
          </thead>
          <tbody>
            {(data?.files ?? []).map((f) => (
              <tr
                key={f.path}
                style={{ borderBottom: '1px solid var(--border)', opacity: deleting === f.path ? 0.4 : 1 }}
              >
                <td style={{ padding: '5px 8px', color: 'var(--text)' }}>{f.name}</td>
                <td style={{ padding: '5px 8px', color: 'var(--text-muted)', textAlign: 'right' }}>
                  {formatBytes(f.size_bytes)}
                </td>
                <td style={{ padding: '5px 8px', color: 'var(--text-muted)', textAlign: 'right' }}>
                  {new Date(f.modified * 1000).toLocaleDateString()}
                </td>
                <td style={{ padding: '5px 8px', textAlign: 'right' }}>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={() => setFileToDelete(f)}
                    loading={deleting === f.path}
                    disabled={deleting !== null}
                    style={{ borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)' }}
                  >
                    Delete
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ConfirmDialog
        open={fileToDelete !== null}
        title="Delete file?"
        description={
          <>
            Delete <strong>{fileToDelete?.name}</strong>? This cannot be undone.
          </>
        }
        confirmLabel="Delete file"
        danger
        loading={fileToDelete !== null && deleting === fileToDelete.path}
        onCancel={() => setFileToDelete(null)}
        onConfirm={() => { if (fileToDelete) void handleDelete(fileToDelete) }}
      />
    </div>
  )
}

// The greys only part the bar; the words under it say which part is which.
const DIR_META: Record<string, { label: string; color: string; description: string }> = {
  imports:   { label: 'Imports',   color: 'var(--text)', description: 'Raw imported session folders' },
  processed: { label: 'Processed', color: 'var(--text-faint)', description: 'Thumbnails and COLMAP workspaces' },
  exports:   { label: 'Exports',   color: 'var(--text-muted)', description: 'WebODM CSV zips and GeoJSON files' },
  data:      { label: 'Data',      color: 'var(--border-strong)', description: 'Database, config files and run logs' },
}

export default function StorageTab() {
  const { data, isLoading, dataUpdatedAt } = useStorageSummary()

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--text-muted)' }}>
        <h1 className="sr-only">Storage</h1>
        Loading storage info...
      </div>
    )
  }

  if (!data) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ color: 'var(--danger)' }}>
        <h1 className="sr-only">Storage</h1>
        <ReadError />
      </div>
    )
  }

  const total = data.total_bytes || 1
  const entries = Object.entries(data.by_type) as [string, number][]

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <TabHeader
        title="Storage"
        description="Disk usage by category; browse and clean up files."
      />
      <div className="flex-1 overflow-y-auto p-6" style={{ color: 'var(--text)' }}>
        <div className="mx-auto" style={{ maxWidth: 600 }}>
          {/* Total */}
          <section
            className="p-5 flex flex-col gap-3"
            style={{ background: 'var(--surface)', border: '1px solid var(--border)', marginBottom: 20 }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <h2 className="text-base font-semibold" style={{ color: 'var(--text)', margin: 0 }}>
                Disk Usage
              </h2>
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Updated {new Date(dataUpdatedAt).toLocaleTimeString()}
              </span>
            </div>
            <p className="text-xl font-semibold" style={{ color: 'var(--text)', margin: 0 }}>
              {formatBytes(data.total_bytes)}
            </p>
            {data.errors.length > 0 && (
              <div role="status" className="text-xs">
                <Caution>Some files could not be read, so these totals are too low:</Caution>
                <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>
                  {data.errors.map(({ location, error }) => (
                    <li key={location}>{location}: {error}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Stacked bar */}
            <div style={{ display: 'flex', height: 10, borderRadius: 5, overflow: 'hidden', gap: 1 }}>
              {entries.map(([key, bytes]) => {
                const pct = (bytes / total) * 100
                const meta = DIR_META[key]
                if (!meta || pct < 0.5) return null
                return (
                  <div
                    key={key}
                    title={`${meta.label}: ${formatBytes(bytes)} (${pct.toFixed(1)}%)`}
                    style={{ width: `${pct}%`, background: meta.color, transition: 'width 0.5s ease' }}
                  />
                )
              })}
            </div>
            <p className="text-xs" style={{ color: 'var(--text-muted)', margin: 0 }}>
              From left to right:{' '}
              {entries
                .filter(([key, bytes]) => DIR_META[key] && (bytes / total) * 100 >= 0.5)
                .map(([key, bytes]) => `${DIR_META[key]!.label} ${((bytes / total) * 100).toFixed(0)}%`)
                .join(', ') || 'nothing yet'}
            </p>
          </section>

          {/* Per-directory breakdown */}
          <section
            className="overflow-hidden"
            style={{ border: '1px solid var(--border)' }}
          >
            {entries.map(([key, bytes], i) => {
              const meta = DIR_META[key] ?? { label: key, description: '' }
              const pct = total > 0 ? (bytes / total) * 100 : 0
              return (
                <div
                  key={key}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 6,
                    padding: '14px 16px',
                    background: 'var(--surface)',
                    borderBottom: i < entries.length - 1 ? '1px solid var(--border)' : 'none',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="text-sm font-medium" style={{ color: 'var(--text)' }}>{meta.label}</span>
                      {meta.description && (
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>{meta.description}</span>
                      )}
                    </div>
                    <span className="text-sm" style={{ color: 'var(--text)' }}>
                      {formatBytes(bytes)}
                    </span>
                  </div>
                  <div style={{ height: 4, borderRadius: 2, background: 'var(--border)', overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%', borderRadius: 2,
                        background: 'var(--accent)',
                        width: `${pct}%`, transition: 'width 0.5s ease',
                      }}
                    />
                  </div>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    {pct.toFixed(1)}% of total
                  </span>
                </div>
              )
            })}
          </section>

          {data.by_session.length > 0 && (
            <section
              className="overflow-hidden"
              style={{ border: '1px solid var(--border)', marginTop: 20 }}
            >
              <div
                style={{
                  padding: '12px 16px',
                  background: 'var(--surface)',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <h2 className="text-base font-semibold" style={{ color: 'var(--text)', margin: 0 }}>
                  Usage by session
                </h2>
                <p className="text-xs" style={{ color: 'var(--text-muted)', margin: '4px 0 0' }}>
                  Processed session folders ranked by disk usage.
                </p>
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 'var(--text-xs)' }}>
                <thead>
                  <tr style={{ color: 'var(--text-muted)', textAlign: 'left' }}>
                    <th style={{ padding: '6px 12px', borderBottom: '1px solid var(--border)', fontWeight: 500 }}>
                      Session
                    </th>
                    <th style={{ padding: '6px 12px', borderBottom: '1px solid var(--border)', fontWeight: 500, textAlign: 'right' }}>
                      Size
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_session
                    .slice()
                    .sort((a, b) => b.bytes - a.bytes)
                    .map((session) => (
                      <tr key={session.session_id} style={{ borderBottom: '1px solid var(--border)' }}>
                        <td style={{ padding: '6px 12px', color: 'var(--text)' }}>
                          Session {session.session_id}
                        </td>
                        <td style={{ padding: '6px 12px', color: 'var(--text)', textAlign: 'right' }}>
                          {formatBytes(session.bytes)}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </section>
          )}

          <BackupSchedule />

          <LifecyclePolicy />

          <FileBrowser />
        </div>
      </div>
    </div>
  )
}
