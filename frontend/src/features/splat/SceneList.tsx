import { useState } from 'react'
import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiUrl, del } from '../../shared/api/client'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { useToast } from '../../shared/hooks/useToast'

export interface SceneEntry {
  id: number
  name: string
  detail?: string
  color?: string
}

const rowButton = {
  background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)',
  fontSize: 'var(--text-xs)', padding: '0 2px', lineHeight: 1,
} as const

/** Saved things in a scene, as text: show one, delete one, export them all. */
export default function SceneList({ title, noun, entries, path, queryKey, onShow, exports, children }: {
  title: string
  /** "annotation" or "measurement", for the buttons and the dialog. */
  noun: string
  entries: SceneEntry[]
  /** Where a DELETE for one of them goes. */
  path: (id: number) => string
  queryKey: unknown[]
  onShow?: (id: number) => void
  exports: { href: string; download: string; text: string }[]
  children?: ReactNode
}) {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const [doomed, setDoomed] = useState<SceneEntry | null>(null)
  const remove = useMutation({
    mutationFn: (id: number) => del(path(id)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: (err: Error) => addToast(err.message || 'Delete failed', 'error'),
    onSettled: () => setDoomed(null),
  })

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
        {title} ({entries.length})
      </div>
      {children}
      <ul aria-label={title} style={{ display: 'flex', flexDirection: 'column', gap: 3, listStyle: 'none', margin: 0, padding: 0 }}>
        {entries.map((entry) => (
          <li
            key={entry.id}
            style={{
              display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4,
              padding: '3px 6px', borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border)', background: 'var(--surface-2)',
            }}
          >
            {entry.color && <span style={{ width: 8, height: 8, borderRadius: 2, background: entry.color, flexShrink: 0 }} />}
            <span style={{ flex: 1, fontSize: 'var(--text-xs)', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {entry.name}
            </span>
            {onShow && (
              <button type="button" style={rowButton} aria-label={`Show ${entry.name} in the scene`} onClick={() => onShow(entry.id)}>
                Show
              </button>
            )}
            <button
              type="button"
              style={rowButton}
              onClick={() => setDoomed(entry)}
              aria-label={`Delete ${noun} ${entry.name}`}
              title={`Delete ${noun} ${entry.name}`}
            >
              ×
            </button>
            {entry.detail && (
              <span style={{ flexBasis: '100%', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{entry.detail}</span>
            )}
          </li>
        ))}
      </ul>
      {entries.length > 0 && exports.map(({ href, download, text }) => (
        <a
          key={href}
          href={apiUrl(href)}
          download={download}
          style={{ display: 'block', marginTop: 6, fontSize: 'var(--text-xs)', color: 'var(--accent-strong)', textDecoration: 'none' }}
        >
          {text}
        </a>
      ))}
      <ConfirmDialog
        open={doomed !== null}
        title={`Delete ${noun}?`}
        description={<>Delete <strong>{doomed?.name}</strong>? This cannot be undone.</>}
        confirmLabel={`Delete ${noun}`}
        danger
        loading={remove.isPending}
        onCancel={() => setDoomed(null)}
        onConfirm={() => { if (doomed) remove.mutate(doomed.id) }}
      />
    </div>
  )
}
