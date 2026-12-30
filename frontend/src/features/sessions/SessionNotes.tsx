import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { patch } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import type { Session } from '../../types/api'
import { parseTagInput } from './sessionTags'

/** What people wrote about a session, and its tags. To read first; "Edit" changes them.
    Give it the session's ID as key, so that a draft does not move to another session. */
export default function SessionNotes({ session }: { session: Session }) {
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const edit = useRef<HTMLButtonElement>(null)
  const { notes, tags = [] } = session

  const close = () => {
    setEditing(false)
    edit.current?.focus()
  }
  const save = useMutation({
    mutationFn: (body: Pick<Session, 'notes' | 'tags'>) => patch<Session>(`/sessions/${session.id}`, body),
    onSuccess: (saved) => {
      queryClient.setQueryData(['session', session.id], saved)
      void queryClient.invalidateQueries({ queryKey: ['sessions'] })
      close()
    },
  })

  return (
    <section aria-label="Notes and tags">
      <div className="fm-head">
        <h2>Notes and tags</h2>
        <Button ref={edit} variant="quiet" aria-expanded={editing} aria-label="Edit notes and tags" onClick={() => setEditing(!editing)}>Edit</Button>
      </div>
      {editing ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            const form = new FormData(event.currentTarget)
            save.mutate({ notes: String(form.get('notes')), tags: parseTagInput(String(form.get('tags'))) })
          }}
        >
          <Field label="Notes">{(control) => <textarea {...control} name="notes" rows={4} autoFocus defaultValue={notes ?? ''} />}</Field>
          <Field label="Tags" hint="With commas between them.">{(control) => <input {...control} name="tags" defaultValue={tags.join(', ')} />}</Field>
          {save.isError && <p role="alert" style={{ color: 'var(--danger)' }}>Could not save. {save.error.message}</p>}
          <div className="flex gap-2">
            <Button type="submit" variant="ghost" loading={save.isPending} loadingLabel="Saving…">Save</Button>
            <Button variant="quiet" onClick={close}>Cancel</Button>
          </div>
        </form>
      ) : (
        <p style={{ whiteSpace: 'pre-line' }}>
          {notes || (tags.length ? '' : <span className="fm-muted">No notes yet.</span>)}
          {tags.length > 0 && <span className="fm-muted">{notes && ' '}{tags.map((tag) => `#${tag}`).join(' ')}</span>}
        </p>
      )}
    </section>
  )
}
