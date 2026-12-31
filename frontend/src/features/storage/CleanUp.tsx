import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Choice } from '../../shared/components/Choice'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Field } from '../../shared/components/Field'
import Table from '../../shared/components/Table'
import { countOf } from '../../shared/utils/count'
import { inWords } from '../../shared/utils/inWords'
import type { PolicyResult } from '../../types/api'
import { formatBytes } from './formatBytes'

type Target = 'raw_frames' | 'colmap_intermediates' | 'reconstruction_artifacts'
interface Rule { target: Target | ''; age_days: number | null; disk_pct: number | null }

/* By age the server moves what somebody could miss. By how full the disk is, it deletes: a move frees nothing. */
const TARGETS: Record<Target, { label: string; age: string; disk: string }> = {
  raw_frames: {
    label: 'Original photos',
    age: 'Counted from the import. They move to exports/storage_archive, and the sessions keep working.',
    disk: 'All of them are deleted, whatever their age. Their sessions cannot be run again.',
  },
  colmap_intermediates: {
    label: 'Working files of finished runs (safe to delete)',
    age: 'They are deleted. Nothing needs them after a run.',
    disk: 'All of them are deleted. Nothing needs them after a run.',
  },
  reconstruction_artifacts: {
    label: '3D scenes and files made from them',
    age: 'Counted from the end of the run. They move to exports/storage_archive, and View and Export no longer have them.',
    disk: 'All of them are deleted, whatever their age. Only a new run makes them again.',
  },
}

const NEW_RULE: Rule = { target: '', age_days: null, disk_pct: null }
const isReady = ({ target, age_days, disk_pct }: Rule) => target !== '' && (age_days !== null
  ? Number.isInteger(age_days) && age_days >= 0 && age_days <= 365
  : disk_pct !== null && disk_pct >= 1 && disk_pct <= 99)

function RuleFields({ rule, onChange }: { rule: Rule; onChange: (rule: Rule) => void }) {
  const by = rule.age_days !== null ? 'age' : rule.disk_pct !== null ? 'disk' : null
  const effect = by && rule.target ? TARGETS[rule.target][by] : undefined
  const number = (value: string) => (value === '' ? NaN : Number(value))
  return (
    <>
      <Field label="What">
        {(control) => (
          <select {...control} value={rule.target} onChange={(e) => onChange({ ...rule, target: e.target.value as Target })}>
            <option value="" disabled>Choose</option>
            {Object.entries(TARGETS).map(([key, { label }]) => <option key={key} value={key}>{label}</option>)}
          </select>
        )}
      </Field>
      <Field label="Which of them">
        <Choice
          label="Which of them"
          options={{ age: 'Old ones', disk: 'All, on a full disk' }}
          value={by}
          onChange={(next) => onChange({ ...rule, age_days: next === 'age' ? 30 : null, disk_pct: next === 'disk' ? 80 : null })}
        />
      </Field>
      {by === 'age' && (
        <Field label="Older than (days)" hint={effect}>
          {(control) => (
            <input {...control} type="number" min={0} max={365} value={Number.isNaN(rule.age_days) ? '' : rule.age_days!} onChange={(e) => onChange({ ...rule, age_days: number(e.target.value) })} />
          )}
        </Field>
      )}
      {by === 'disk' && (
        <Field label="If the disk is at least this full (%)" hint={effect}>
          {(control) => (
            <input {...control} type="number" min={1} max={99} value={Number.isNaN(rule.disk_pct) ? '' : rule.disk_pct!} onChange={(e) => onChange({ ...rule, disk_pct: number(e.target.value) })} />
          )}
        </Field>
      )}
    </>
  )
}

type Candidates = PolicyResult['candidates']
const photosOf = (files: Candidates) => files.filter((one) => one.session_id != null)
const inList = ({ candidates }: PolicyResult) => ({
  gone: candidates.filter((one) => one.action === 'delete'),
  moved: candidates.filter((one) => one.action !== 'delete'),
})

/** "the original photos of 2 sessions and 4 files of finished runs" */
function what(files: Candidates): string {
  const photos = photosOf(files).length
  const others = files.length - photos
  return inWords([
    ...(photos ? [`the original photos of ${countOf(photos, 'session')}`] : []),
    ...(others ? [countOf(others, 'file of finished runs', 'files of finished runs')] : []),
  ])
}

/** The button does what the list says: by age most things are moved, not deleted. */
function verb(result: PolicyResult): string {
  const { gone, moved } = inList(result)
  if (!moved.length) return gone.length === photosOf(gone).length ? 'Delete photos' : 'Delete these files'
  return gone.length ? 'Delete and move these files' : 'Move these files'
}

/** The question before it happens: whose photos, how much, and what is lost. */
function question(result: PolicyResult) {
  const { gone, moved } = inList(result)
  const names = (files: Candidates) => photosOf(files).length > 0 && (
    <ul>{photosOf(files).map((one) => <li key={one.path}>{one.session_name}</li>)}</ul>
  )
  const both = gone.length > 0 && moved.length > 0
  return {
    title: both ? `${verb(result)}?` : `${gone.length ? 'Delete' : 'Move'} ${what(result.candidates)}?`,
    description: (
      <div className="fm-question">
        {both && <p>This deletes {what(gone)}:</p>}
        {names(gone)}
        {gone.length > 0 && (
          <p><strong>They cannot be brought back{photosOf(gone).length > 0 && ', and these sessions cannot be run again'}.</strong></p>
        )}
        {both && <p>And it moves {what(moved)}:</p>}
        {names(moved)}
        {moved.length > 0 && <p>They move to exports/storage_archive. That frees no space if exports is on the same disk.</p>}
        <p>{formatBytes(result.summary.total_bytes)} in all.</p>
      </div>
    ),
  }
}

/** What happened to the files, and what did not. */
function Done({ executed }: { executed: NonNullable<PolicyResult['executed']> }) {
  const { archived, failed, unrecorded } = executed
  return (
    <>
      {archived.length > 0 && (
        <>
          <p>They are here now:</p>
          <ul>{archived.map((one) => <li key={one.path}>{one.archive_path}</li>)}</ul>
        </>
      )}
      {unrecorded?.length > 0 && (
        <p>{countOf(unrecorded.length, 'file is', 'files are')} deleted, but the record could not be updated. The next clean-up repairs it.</p>
      )}
      {failed.length > 0 && (
        <>
          <p>These could not be cleared out:</p>
          <ul>{failed.map((one) => <li key={one.path}>{one.path}: {one.reason}</li>)}</ul>
        </>
      )}
    </>
  )
}

/** Deletes or moves what is old. First it only shows what that would be. */
export default function CleanUp() {
  const qc = useQueryClient()
  const [rules, setRules] = useState([NEW_RULE])
  const [asking, setAsking] = useState(false)
  const status = useRef<HTMLParagraphElement>(null)
  const reason = useId()

  const run = useMutation({
    /** With the list that was shown the server does it, and refuses if the files are others now. */
    mutationFn: (shown: PolicyResult | undefined) =>
      post<PolicyResult>('/storage/apply-policy', { rules, execute: !!shown, preview_id: shown?.preview_id }),
    onSuccess: (result) => {
      if (!result.executed) return
      void qc.invalidateQueries({ queryKey: ['storage-summary'] })
      void qc.invalidateQueries({ queryKey: ['storage-files'] })
    },
    onSettled: () => setAsking(false),
  })
  const executed = run.data?.executed
  // The button that asked is gone with the list.
  useEffect(() => { if (executed) status.current?.focus() }, [executed])

  /** A list is about the rules it was made with. */
  const change = (next: Rule[]) => { setRules(next); run.reset() }
  const ready = rules.every(isReady)
  // The question stays open until it is done.
  const result = run.data ?? (run.isPending ? run.variables : undefined)
  const list = result && !executed && result.candidates.length > 0 ? result : null
  const said = !result ? (ready ? '' : 'Choose what, and which of them.')
    : executed ? `${inWords([
        ...(executed.removed.length || !executed.archived.length ? [`${countOf(executed.removed.length, 'item')} deleted`] : []),
        ...(executed.archived.length ? [`${executed.archived.length} moved`] : []),
        ...(executed.failed.length ? [`${executed.failed.length} failed`] : []),
      ])}.`
      : list ? `${countOf(list.summary.total_items, 'item')}, ${formatBytes(list.summary.total_bytes)}` : 'Nothing like this is there.'

  return (
    <section>
      <h2>Clear out old files</h2>
      <p className="fm-muted">Choose what, and how old. You see the list before anything is deleted or moved.</p>
      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault()
          if (ready && !run.isPending) run.mutate(undefined)
        }}
      >
        {rules.map((rule, i) => (
          <fieldset key={i} disabled={run.isPending} className="fm-rule">
            <legend className="sr-only">Rule {i + 1}</legend>
            <RuleFields rule={rule} onChange={(next) => change(rules.map((one, at) => (at === i ? next : one)))} />
            {rules.length > 1 && (
              <Button variant="quiet" aria-label={`Remove rule ${i + 1}`} onClick={() => change(rules.filter((_, at) => at !== i))}>Remove</Button>
            )}
          </fieldset>
        ))}
        <div className="fm-do">
          <Button type="submit" variant="primary" disabled={!ready} loading={run.isPending && !run.variables} loadingLabel="Looking…" aria-describedby={reason}>Show what would go</Button>
          <Button variant="ghost" disabled={run.isPending} onClick={() => change([...rules, NEW_RULE])}>Add a rule</Button>
          <p id={reason} ref={status} tabIndex={-1} role="status">{said}</p>
        </div>
      </form>
      {run.isError && <p role="alert">{run.error.message}</p>}
      {list && (
        <>
          <Table label="What would go" columns={['What', 'Size', 'What happens']}>
            {list.candidates.slice(0, 20).map((one) => (
              <tr key={one.path}>
                <td>{one.session_id != null ? `Original photos of ${one.session_name}` : one.path}</td>
                <td>{formatBytes(one.bytes)}</td>
                <td>{one.action === 'archive' ? 'Is moved' : 'Is deleted'}</td>
              </tr>
            ))}
          </Table>
          {list.candidates.length > 20 && <p className="fm-muted">and {(list.candidates.length - 20).toLocaleString()} more</p>}
          <Button variant="danger" onClick={() => setAsking(true)}>{verb(list)}…</Button>
        </>
      )}
      {executed && <Done executed={executed} />}
      <ConfirmDialog
        open={asking && !!list}
        {...(list ? question(list) : { title: '', description: '' })}
        confirmLabel={list ? verb(list) : ''}
        danger
        loading={run.isPending}
        onCancel={() => setAsking(false)}
        onConfirm={() => { if (list) run.mutate(list) }}
      />
    </section>
  )
}
