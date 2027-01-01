import { useState } from 'react'
import { Icon } from '../../shared/components/Icon'
import { Button } from '../../shared/components/Button'
import { Progress } from '../../shared/components/Progress'
import BackLine from '../../shared/navigation/BackLine'
import { useChecklistStore } from './checklistStore'
import { computeProgress, groupItems, type ChecklistGroup, type ChecklistItem } from './checklist'

const GROUP_LABELS: Record<ChecklistGroup, string> = {
  'pre-flight': 'Pre-flight',
  'post-flight': 'Post-flight',
}

function ChecklistGroupSection({ group, items }: { group: ChecklistGroup; items: ChecklistItem[] }) {
  const toggle = useChecklistStore((s) => s.toggle)
  const add = useChecklistStore((s) => s.add)
  const remove = useChecklistStore((s) => s.remove)
  const [draft, setDraft] = useState('')
  const progress = computeProgress(items)

  function submitDraft() {
    if (!draft.trim()) return
    add(draft, group)
    setDraft('')
  }

  return (
    <section>
      <div className="fm-head">
        <h2>{GROUP_LABELS[group]}</h2>
        <span className="fm-muted">{progress.completed} of {progress.total}</span>
      </div>
      <Progress label={GROUP_LABELS[group]} value={progress.pct} />

      {items.length === 0 && <p className="fm-muted">Nothing here. Add something below.</p>}
      <ul>
        {items.map((item) => (
          <li key={item.id} className="flex items-center justify-between gap-2">
            <label className="fm-tick">
              <input type="checkbox" checked={item.checked} onChange={() => toggle(item.id)} />
              <span className={item.checked ? 'fm-muted line-through' : undefined}>{item.label}</span>
            </label>
            {item.custom && (
              <Button variant="quiet" className="fm-square" title="Remove item" aria-label={`Remove ${item.label}`} onClick={() => remove(item.id)}>
                <Icon name="close" />
              </Button>
            )}
          </li>
        ))}
      </ul>

      <div className="flex gap-2">
        <input
          className="min-w-0 flex-1"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitDraft()
          }}
          placeholder="Add item…"
          aria-label={`Add ${GROUP_LABELS[group].toLowerCase()} item`}
        />
        <Button variant="ghost" onClick={submitDraft} disabled={!draft.trim()}>
          Add
        </Button>
      </div>
    </section>
  )
}

export default function ChecklistTab() {
  const items = useChecklistStore((s) => s.items)
  const reset = useChecklistStore((s) => s.reset)
  const grouped = groupItems(items)
  const overall = computeProgress(items)

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <BackLine to="plan" title="Checklist">
        <Button variant="ghost" className="ml-auto" onClick={reset} disabled={overall.completed === 0}>
          Reset checks
        </Button>
      </BackLine>
      <div className="fm-main">
        <div className="fm-checklist">
          <ChecklistGroupSection group="pre-flight" items={grouped['pre-flight']} />
          <ChecklistGroupSection group="post-flight" items={grouped['post-flight']} />
          <p className="fm-muted">Saved on this device only.</p>
        </div>
      </div>
    </div>
  )
}
