import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import Picture from '../../shared/components/Picture'
import { useMapStore } from '../../shared/stores/mapStore'
import { countOf } from '../../shared/utils/count'
import { skipReason } from '../review/photo'
import type { MapPhoto } from './mapBehaviour'

/** The photo chosen on the map. The arrows lead to every photo, so none needs a mouse. */
export default function PhotoCard({ photos, captions, chosen, elsewhere, onChoose }: {
  /** In the order they were taken. */
  photos: MapPhoto[]
  captions: Map<number, string>
  chosen: MapPhoto | undefined
  /** How many photos have no location. */
  elsewhere: number
  onChoose: (id: number | null) => void
}) {
  const setTargetPhotoId = useMapStore((s) => s.setTargetPhotoId)
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const at = chosen ? photos.indexOf(chosen) : -1
  const name = chosen && (captions.get(chosen.id) ?? chosen.filename)
  const use = chosen && (skipReason(chosen) ?? (chosen.used ? 'Used' : 'Not ticked'))

  const step = (by: 1 | -1, label: string, icon: 'left' | 'arrow') => {
    // Before one is chosen, both lead to the first.
    const to = photos[Math.max(chosen ? at + by : 0, -1)]
    return (
      // aria-disabled, so that the button keeps the focus at either end.
      <Button variant="quiet" className="fm-square" aria-label={label} aria-disabled={!to} onClick={() => to && onChoose(to.id)}>
        <Icon name={icon} />
      </Button>
    )
  }

  return (
    <section aria-label="Photo" className="fm-panel fm-photo-card">
      <header>
        <h2 className={name && 'fm-number'} title={chosen?.filename}>{name ?? 'Choose a photo'}</h2>
        {step(-1, 'Previous photo', 'left')}
        {step(1, 'Next photo', 'arrow')}
        {/* Always there, so that the arrows do not move under the pointer. */}
        <Button
          variant="quiet" className="fm-square" aria-label="Clear the choice"
          aria-disabled={!chosen} onClick={() => onChoose(null)}
        >
          <Icon name="close" />
        </Button>
      </header>
      <p role="status" className="sr-only">{chosen && `Photo ${name}, ${at + 1} of ${photos.length}: ${use}`}</p>
      {chosen ? (
        <>
          <Picture key={chosen.id} src={chosen.thumb_path && `/images/${chosen.id}/thumb`} alt={`Photo ${name}`} />
          <dl className="fm-numbers">
            <div>
              <dt>{chosen.altitude_is_msl ? 'Above sea level' : 'Height'}</dt>
              <dd>{chosen.altitude_m == null ? '–' : `${chosen.altitude_m.toFixed(0)} m`}</dd>
            </div>
            <div>
              <dt>Sharpness</dt>
              <dd>{chosen.sharpness_score?.toFixed(0) ?? '–'}</dd>
            </div>
            <div>
              <dt>In the run</dt>
              <dd>{use}</dd>
            </div>
          </dl>
          <Button
            variant="quiet"
            onClick={() => {
              setTargetPhotoId(chosen.id)
              setRequestedTab('review')
            }}
          >
            Open in Frames
          </Button>
        </>
      ) : (
        <p>
          Press a dot, or go through them with the arrows.
          {elsewhere > 0 && ` ${countOf(elsewhere, 'photo')} without a location ${elsewhere === 1 ? 'is' : 'are'} not on the map.`}
        </p>
      )}
    </section>
  )
}
