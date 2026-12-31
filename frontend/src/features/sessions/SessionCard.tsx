import { StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { Picture } from '../../shared/components/Picture'
import { SOURCES } from '../../shared/navigation/screens'
import { CONDITIONS } from '../../shared/pipeline/stages'
import { formatDay } from '../../shared/utils/day'
import type { ListedSession } from '../../types/api'

interface Props {
  session: ListedSession
  open: boolean
  /** null: ticks are not shown. */
  ticked: boolean | null
  /** Where a search found its words. */
  found: string[]
  onOpen: () => void
  onTick: () => void
  onChange: () => void
}

/** The day its photos were taken, else the day it was imported; what it holds; its tags. */
function details({ taken_at, imported_at, source = 'drone', photo_count, tags = [] }: ListedSession): string {
  const day = taken_at ?? imported_at
  return [
    day && formatDay(day),
    source === 'tesla' ? SOURCES.tesla.badge : photo_count > 0 && `${photo_count} ${photo_count === 1 ? 'photo' : 'photos'}`,
    tags.map((tag) => `#${tag}`).join(' '),
  ].filter(Boolean).join(', ')
}

/** One session: its picture, name and state. The whole card opens it, or ticks it. */
export default function SessionCard({ session, open, ticked, found, onOpen, onTick, onChange }: Props) {
  const content = (
    <>
      <Picture src={session.picture} alt="" className={ticked ?? open ? 'fm-marked' : ''} />
      <strong>{session.name}</strong>
      <StatusBadge {...CONDITIONS[session.state]} />
      {found.map((line) => <span key={line} className="fm-found">{line}</span>)}
      <span className="fm-card-details">{details(session)}</span>
    </>
  )
  return (
    <li className="fm-card">
      {ticked === null ? (
        <>
          <button type="button" aria-current={open ? 'true' : undefined} onClick={onOpen}>{content}</button>
          <Button variant="quiet" className="fm-square" aria-label={`Change ${session.name}`} title="Tags, project, zip file, delete" onClick={onChange}>
            <Icon name="more" />
          </Button>
        </>
      ) : (
        <label>
          <input type="checkbox" checked={ticked} onChange={onTick} />
          {content}
        </label>
      )}
    </li>
  )
}
