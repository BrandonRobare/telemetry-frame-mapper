// What the runs of a flight and the scene builds of a drive have in common on Reconstruct.
import { useEffect, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { StatusBadge, type StateKind } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Icon } from '../../shared/components/Icon'
import { formatDuration } from '../../shared/jobs/status'
import type { RunStep } from './runSteps'

export function Steps({ steps }: { steps: RunStep[] }) {
  return (
    <section aria-label="Steps">
      <div className="fm-head"><h2>Steps</h2></div>
      <ol className="fm-steps">
        {steps.map(({ name, text, state }, i) => (
          <li key={name} data-state={state}>
            {state === 'pending' ? <span className="fm-step-number" aria-hidden="true">{i + 1}</span> : <Icon name={state === 'done' ? 'check' : 'right'} />}
            <span>{name}</span>{' '}
            <span>{text}</span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** The time since `since`. It draws itself again every second. */
export function TimeSoFar({ since }: { since: string }) {
  const [, setNow] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setNow((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return formatDuration(since, null)
}

export function Cancel({ label, what, stays, path, off, refresh }: {
  label: string
  what: string
  stays: string
  path: string
  off: boolean
  refresh: QueryKey[]
}) {
  const qc = useQueryClient()
  const [asking, setAsking] = useState(false)
  const cancel = useMutation({
    mutationFn: () => post(path),
    onSettled: () => Promise.all(refresh.map((queryKey) => qc.invalidateQueries({ queryKey }))),
  })
  return (
    <>
      <Button variant="ghost" disabled={off || cancel.isPending} onClick={() => setAsking(true)}>{label}</Button>
      {cancel.error && <p role="alert" className="fm-error">{cancel.error.message}</p>}
      <ConfirmDialog
        open={asking}
        title={`Cancel ${what}?`}
        description={`What it has done so far is lost. ${stays}`}
        confirmLabel={label}
        cancelLabel="Keep running"
        danger
        onCancel={() => setAsking(false)}
        onConfirm={() => { setAsking(false); cancel.mutate() }}
      />
    </>
  )
}

const show = (section: HTMLElement | null) => section?.scrollIntoView?.({ block: 'nearest' })

/** The right side: one that is over, and the way to the others. */
export function Finished<T extends { id: number }>({ title, all, first, name, badge, children }: {
  title: string
  all: T[]
  /** The one shown until another is chosen. */
  first: T
  name: (one: T) => string
  badge: (one: T) => { label: string; kind: StateKind }
  children: (one: T) => ReactNode
}) {
  const [chosen, setChosen] = useState<number | null>(null)
  const one = all.find(({ id }) => id === chosen) ?? first
  return (
    <aside className="fm-about" aria-label={title}>
      <section key={one.id} className="fm-stack" aria-label={name(one)} ref={chosen === null ? undefined : show}>
        <div className="fm-head">
          <h2>{name(one)}</h2>
          <StatusBadge {...badge(one)} />
        </div>
        {children(one)}
      </section>
      {all.length > 1 && (
        <section aria-label={title}>
          <div className="fm-head"><h2>{title}</h2></div>
          {all.map((other) => (
            <button key={other.id} type="button" className="fm-option fm-run-choice" aria-pressed={other.id === one.id} onClick={() => setChosen(other.id)}>
              <span>{name(other)}</span>{' '}
              <StatusBadge {...badge(other)} />
            </button>
          ))}
        </section>
      )}
    </aside>
  )
}
