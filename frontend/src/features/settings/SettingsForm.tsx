import { useId, useRef, useState } from 'react'
import type { Dispatch, FormEvent, ReactNode, SetStateAction } from 'react'
import { Button } from '../../shared/components/Button'
import { Field, type FieldControlProps } from '../../shared/components/Field'
import { Fold } from '../../shared/components/Fold'
import { inWords } from '../../shared/utils/inWords'
import { useUpdateSettings, type AppSettings } from './api'
import { fieldsOf, isChanged, patchOf, problem, SECTION_IDS, SECTIONS, shown, type Edits, type SectionId, type SettingField } from './fields'

interface Props {
  id: SectionId
  settings: AppSettings
  /** What was changed on any section and is not saved. */
  edits: Edits
  setEdits: Dispatch<SetStateAction<Edits>>
  /** What only this browser keeps. It works at once and needs no Save. */
  own?: ReactNode
  /** The same, of what nothing uses yet. */
  ownUnused?: ReactNode
}

function Control({ field, value, onChange, control }: {
  field: SettingField
  value: string | boolean
  onChange: (value: string | boolean) => void
  control: FieldControlProps
}) {
  if (typeof value === 'boolean') {
    return (
      <label className="fm-tick">
        <input {...control} type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
        On
      </label>
    )
  }
  const props = { ...control, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) }
  if (field.options) {
    return <select {...props}>{Object.entries(field.options).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
  }
  return <input {...props} type={field.kind ?? 'number'} min={field.min} max={field.max} step={field.step} />
}

/** One section of the settings that the server keeps. */
export function SettingsForm({ id, settings, edits, setEdits, own, ownUnused }: Props) {
  const save = useUpdateSettings()
  const [said, setSaid] = useState('')
  const status = useRef<HTMLParagraphElement>(null)
  const reason = useId()
  const { groups, unused } = SECTIONS[id]

  const changed = SECTION_IDS.flatMap((section) => fieldsOf(SECTIONS[section]).map((field) => ({ section, field })))
    .filter(({ field }) => isChanged(settings, field, edits[field.path]))
  const wrong = changed.filter(({ field }) => problem(field, edits[field.path]!))
  const others = [...new Set(changed.filter((c) => c.section !== id).map((c) => SECTIONS[c.section].label))]
  const note = wrong.length
    ? `Check ${inWords(wrong.map((c) => `“${c.field.label}”${c.section === id ? '' : ` in ${SECTIONS[c.section].label}`}`))} first.`
    : others.length ? `This includes your changes in ${inWords(others)}.` : ''

  /** The buttons go with the last change: their focus moves to the words in their place. */
  const done = (text: string) => {
    setSaid(text)
    if (!document.activeElement?.matches('input, select')) status.current?.focus({ preventScroll: true })
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!changed.length || wrong.length || save.isPending) return
    save.mutate(patchOf(changed.map((c) => c.field), edits), {
      onSuccess: () => {
        // Not what was typed since.
        setEdits((now) => Object.fromEntries(Object.entries(now).filter(([path, value]) => value !== edits[path])))
        done('Saved.')
      },
    })
  }

  const row = (field: SettingField) => {
    const value = edits[field.path] ?? shown(settings, field)
    return (
      <Field key={field.path} label={field.label} hint={field.hint} error={problem(field, value) ?? undefined}>
        {(control) => (
          <Control
            field={field}
            value={value}
            control={control}
            onChange={(next) => {
              setSaid('')
              save.reset()
              setEdits((now) => ({ ...now, [field.path]: next }))
            }}
          />
        )}
      </Field>
    )
  }

  return (
    <form noValidate onSubmit={submit}>
      {own && <section>{own}</section>}
      {groups.map(({ title, fields }) => (
        <section key={title ?? id}>
          {title && <h2>{title}</h2>}
          {fields.map(row)}
        </section>
      ))}
      {(unused || ownUnused) && (
        <Fold key={id} title="Not used yet">
          <p className="fm-muted">The app keeps these values, but nothing reads them.</p>
          {ownUnused}
          {unused?.map(row)}
        </Fold>
      )}
      <div className="fm-do fm-save">
        {changed.length > 0 && (
          <>
            <Button type="submit" variant="primary" disabled={wrong.length > 0} loading={save.isPending} loadingLabel="Saving…" aria-describedby={reason}>Save</Button>
            <Button variant="quiet" disabled={save.isPending} onClick={() => { save.reset(); setEdits({}); done('The changes are undone.') }}>Undo changes</Button>
          </>
        )}
        <p id={reason} ref={status} tabIndex={-1} role="status">{note || said}</p>
        {save.isError && <p role="alert">{save.error.message}</p>}
      </div>
    </form>
  )
}

export default SettingsForm
