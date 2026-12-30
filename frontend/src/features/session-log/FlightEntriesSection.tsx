import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { del, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Field } from '../../shared/components/Field'
import { Icon } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { Table } from '../../shared/components/Table'
import { useToast } from '../../shared/hooks/useToast'
import type { FlightEntry } from '../../types/api'
import { chargeText, formatDurationS, parseFlightEntryForm, useFlightEntries } from './flightEntries'

/** Names the battery a delete button acts on. */
function entryLabel(entry: FlightEntry): string {
  return entry.battery_id
    ? `battery ${entry.battery_id}`
    : `flight recorded ${new Date(entry.created_at).toLocaleString()}`
}

/** The batteries flown in a session, and a form for another one. */
export default function FlightEntriesSection({ sessionId }: { sessionId: number }) {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const { data: entries, isLoadingError } = useFlightEntries(sessionId)
  const [adding, setAdding] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [entryToDelete, setEntryToDelete] = useState<FlightEntry | null>(null)
  const add = useRef<HTMLButtonElement>(null)

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['flight-entries', sessionId] })
  const close = () => {
    setAdding(false)
    setFormError(null)
    add.current?.focus()
  }

  const createEntry = useMutation({
    mutationFn: (payload: unknown) => post<FlightEntry>(`/sessions/${sessionId}/flight-entries`, payload),
    onSuccess: () => {
      close()
      void invalidate()
    },
    onError: (err: Error) => setFormError(err.message),
  })

  const deleteEntry = useMutation({
    mutationFn: (entryId: number) => del(`/sessions/${sessionId}/flight-entries/${entryId}`),
    onSuccess: invalidate,
    onError: (err: Error) => addToast(err.message || 'Delete failed', 'error'),
    onSettled: () => setEntryToDelete(null),
  })

  return (
    <section aria-label="Batteries">
      <div className="fm-head">
        <h2>Batteries</h2>
        <Button ref={add} variant="ghost" aria-expanded={adding} onClick={() => setAdding(!adding)}><Icon name="plus" /> Add battery</Button>
      </div>
      {adding && (
        <form
          className="fm-battery"
          onSubmit={(event) => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            const value = (name: string) => String(form.get(name))
            const result = parseFlightEntryForm({
              batteryId: value('battery'), startPct: value('start'), endPct: value('end'), durationMin: value('time'), notes: value('note'),
            })
            setFormError(result.ok ? null : result.error)
            if (result.ok) createEntry.mutate(result.payload)
          }}
        >
          <Field label="Battery">{(control) => <input {...control} name="battery" autoFocus />}</Field>
          <Field label="Charge at the start, in %">{(control) => <input {...control} name="start" inputMode="decimal" />}</Field>
          <Field label="Charge at the end, in %">{(control) => <input {...control} name="end" inputMode="decimal" />}</Field>
          <Field label="Time in minutes" hint="Leave it empty to take it from the flight log.">{(control) => <input {...control} name="time" inputMode="decimal" />}</Field>
          <Field label="Note">{(control) => <input {...control} name="note" />}</Field>
          {formError && <p role="alert" className="fm-error">{formError}</p>}
          <div className="flex gap-2">
            <Button type="submit" variant="ghost" loading={createEntry.isPending} loadingLabel="Adding…">Add</Button>
            <Button variant="quiet" onClick={close}>Cancel</Button>
          </div>
        </form>
      )}
      {isLoadingError ? <ReadError what="the batteries" /> : entries?.length ? (
        <Table label="Batteries" columns={['Battery', 'Charge', 'Time', '']}>
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td><strong>{entry.battery_id ?? '–'}</strong></td>
              <td>{chargeText(entry)}{entry.notes && <span className="fm-muted">{entry.notes}</span>}</td>
              <td>{formatDurationS(entry.duration_s)}</td>
              <td>
                <Button variant="quiet" className="fm-square" aria-label={`Delete ${entryLabel(entry)}`} onClick={() => setEntryToDelete(entry)}>
                  <Icon name="close" />
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      ) : entries && !adding && <p className="fm-muted">No batteries noted yet.</p>}

      <ConfirmDialog
        open={entryToDelete !== null}
        title="Delete battery?"
        description={<>Delete the entry for <strong>{entryToDelete && entryLabel(entryToDelete)}</strong>? This cannot be undone.</>}
        confirmLabel="Delete entry"
        danger
        loading={deleteEntry.isPending}
        onCancel={() => setEntryToDelete(null)}
        onConfirm={() => { if (entryToDelete) deleteEntry.mutate(entryToDelete.id) }}
      />
    </section>
  )
}
