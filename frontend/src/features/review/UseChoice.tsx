import { Icon } from '../../shared/components/Icon'
import { countOf } from '../../shared/utils/count'
import type { Image } from '../../types/api'

/** Whether a run may use the photos. With several, the buttons say how many they change. */
export default function UseChoice({ photos, onUse }: { photos: Image[]; onUse: (usable: boolean) => void }) {
  const many = photos.length > 1 && countOf(photos.length, 'photo')
  const choice = (usable: boolean, label: string) => {
    const chosen = photos.every((photo) => !!photo.usable === usable)
    return (
      <button type="button" className="fm-option" aria-pressed={chosen} onClick={() => onUse(usable)}>
        {chosen && <Icon name={usable ? 'check' : 'close'} size={16} />}
        {label}
      </button>
    )
  }
  return (
    <div role="group" aria-label="Use in a run" className="fm-choice">
      {choice(true, many ? `Use ${many}` : 'Used')}
      {choice(false, many ? `Skip ${many}` : 'Skipped')}
    </div>
  )
}
