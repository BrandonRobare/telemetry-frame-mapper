import { useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { get, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { useToast } from '../../shared/hooks/useToast'
import type { Reconstruction, RestartPlan } from '../../types/api'
import { RunOutcomeNote } from '../reconstruct/RunOutcomeNote'
import { runOutcome } from '../reconstruct/runOutcome'
import { useSystemResources } from '../splat/queries'

/** Start a failed or cancelled run again, or say why that is not possible. */
export function RestartRun({ recId, onStarted }: { recId: number; onStarted: (id: number) => void }) {
  const qc = useQueryClient()
  const { addToast } = useToast()
  // The mutation's pending flag arrives a tick late; a double click must not.
  const sent = useRef(false)
  const { data: plan } = useQuery<RestartPlan>({
    queryKey: ['restart-plan', recId],
    queryFn: () => get(`/reconstruction/${recId}/restart-plan`),
    refetchInterval: 10_000,
  })
  const { data: tools } = useSystemResources()
  const blocked = runOutcome(tools)?.blocked
  const noteId = `restart-${recId}-outcome`
  const start = useMutation({
    mutationFn: () => post<Reconstruction>(`/reconstruction/${recId}/restart`, { confirm: true }),
    onSuccess: (run) => {
      addToast(`Started run #${run.id}`, 'success')
      onStarted(run.id)
      void qc.invalidateQueries({ queryKey: ['jobs'] })
      void qc.invalidateQueries({ queryKey: ['restart-plan'] })
    },
    onError: (err: Error) => {
      sent.current = false
      addToast(err.message || 'Failed to start the run again', 'error')
      void qc.invalidateQueries({ queryKey: ['restart-plan'] })
    },
  })

  if (!plan) return null
  if (!plan.allowed) {
    return <p className="text-xs" style={{ color: 'var(--text-muted)', margin: 0 }}>{plan.reason}</p>
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <Button
        size="sm"
        disabled={blocked || start.isPending || start.isSuccess}
        aria-describedby={blocked ? noteId : undefined}
        onClick={() => {
          if (sent.current) return
          sent.current = true
          start.mutate()
        }}
      >
        Start again
      </Button>
      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
        {plan.photo_count} photos, {plan.preset} preset. Same photos and preset, with your current Settings.
      </span>
      {blocked && <RunOutcomeNote id={noteId} />}
    </div>
  )
}
