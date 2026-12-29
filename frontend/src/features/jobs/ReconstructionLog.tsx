import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { LogPanel } from '../../shared/components/LogPanel'
import { useToast } from '../../shared/hooks/useToast'
import { filterReconstructionLogLines } from './logPanel'

/** A run's log. A live one is polled while open; a finished one is read once. */
export function ReconstructionLog({ recId, finished = false }: { recId: number; finished?: boolean }) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const { addToast } = useToast()
  const limit = finished ? 500 : 100
  const { data } = useQuery<{ lines: string[] }>({
    queryKey: ['rec-log', recId, limit],
    queryFn: () => get(`/reconstruction/${recId}/log?limit=${limit}`),
    // A finished run's is fetched up front, to tell "no log" from a closed panel.
    enabled: open || finished,
    refetchInterval: open && !finished ? 2000 : false,
  })
  const lines = data?.lines ?? []
  const filteredLines = filterReconstructionLogLines(lines, filter)
  const hasFilter = filter.trim().length > 0

  async function copyLog() {
    try {
      await navigator.clipboard.writeText(filteredLines.join('\n'))
      addToast(hasFilter ? 'Filtered log copied' : 'Log copied', 'success')
    } catch {
      addToast('Failed to copy log', 'error')
    }
  }

  if (finished && data && lines.length === 0) {
    return <p className="text-xs" style={{ color: 'var(--text-muted)', margin: 0 }}>No log was saved for this run.</p>
  }

  return (
    <LogPanel
      label={`Job #${recId} log`}
      lines={filteredLines}
      total={lines.length}
      emptyText={lines.length === 0 ? 'No log entries yet.' : `No log entries match “${filter}”.`}
      onOpenChange={setOpen}
    >
      <div style={{ display: 'flex', gap: 8, marginTop: 4, alignItems: 'center' }}>
        <input
          aria-label="Filter reconstruction log"
          placeholder="Filter log..."
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          className="fm-control"
          style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-xs)' }}
        />
        <Button size="sm" variant="ghost" onClick={() => { void copyLog() }} disabled={filteredLines.length === 0}>
          Copy {hasFilter ? 'filtered' : 'log'}
        </Button>
      </div>
    </LogPanel>
  )
}
