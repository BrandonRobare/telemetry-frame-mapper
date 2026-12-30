import { useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { patch } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Field } from '../../shared/components/Field'
import type { Session } from '../../types/api'
import { parseTagInput } from './sessionTags'

interface Draft { notes: string; tags: string }

/* What has been typed and not saved, so that a look at another screen does not lose it.
   The import time tells a session from a deleted one that had its number. */
const drafts = new Map<string, Draft>()

function typed(form: HTMLFormElement): Draft {
  const fields = new FormData(form)
  return { notes: String(fields.get('notes')), tags: String(fields.get('tags')) }
}

/** What people wrote about a session, and its tags. To read first; "Edit" changes them.
    Give it the session's ID as key, so that a draft does not move to another session. */
export default function SessionNotes({ session }: { session: Session }) {
  const queryClient = useQueryClient()
  const draftKey = `${session.id} ${session.imported_at}`
  const draft = drafts.get(draftKey)
  const [editing, setEditing] = useState<false | 'opened' | 'restored'>(draft ? 'restored' : false)
  const edit = useRef<HTMLButtonElement>(null)
  const { notes, tags = [] } = session

  const close = () => {
    drafts.delete(draftKey)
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
        <Button ref={edit} variant="quiet" aria-expanded={editing !== false} aria-label="Edit notes and tags" onClick={() => setEditing(editing ? false : 'opened')}>Edit</Button>
      </div>
      {editing ? (
        <form
          className="flex flex-col gap-3"
          onChange={(event) => drafts.set(draftKey, typed(event.currentTarget))}
          onSubmit={(event) => {
            event.preventDefault()
            const { notes: written, tags: listed } = typed(event.currentTarget)
            save.mutate({ notes: written, tags: parseTagInput(listed) })
          }}
        >
          <Field label="Notes">{(control) => <textarea {...control} name="notes" rows={4} autoFocus={editing === 'opened'} defaultValue={draft?.notes ?? notes ?? ''} />}</Field>
          <Field label="Tags" hint="With commas between them.">{(control) => <input {...control} name="tags" defaultValue={draft?.tags ?? tags.join(', ')} />}</Field>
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
