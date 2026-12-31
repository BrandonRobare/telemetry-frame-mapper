import { Caution } from '../../shared/components/Badge'
import { Fold } from '../../shared/components/Fold'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { countOf } from '../../shared/utils/count'
import { evenly } from '../../shared/utils/evenly'
import type { components } from '../../types/api.generated'
import { describeMissing } from './describeMissing'
import { useDiagnostics } from './queries'

/** Some of the photos in small, evenly apart. */
export function Few({ ids, count = 10 }: { ids: number[]; count?: number }) {
  return (
    <div className="fm-few">
      {evenly(ids, count).map((id) => <Picture key={id} src={`/images/${id}/thumb`} alt="" />)}
    </div>
  )
}

/** Said before Start: photos COLMAP drops for their size without an error, and too many for the memory. */
export function PhotoSizeNotes({ photos, full }: { photos: components['schemas']['PhotoSizesOut']; full: boolean }) {
  return (
    <>
      {photos.left_out > 0 && (
        <Caution role="status">
          {photos.left_out} of {photos.total} photos have another size and will be left out. A run only uses photos
          the size of the first one by name, {photos.kept_filename} ({photos.kept_width} × {photos.kept_height}).
        </Caution>
      )}
      {photos.memory_short && (
        <Caution role="status">
          Too little memory for these pictures. Training needs about {Math.round(photos.memory_short.needed_gb)} GB for
          them alone, and this computer has {Math.round(photos.memory_short.total_gb)} GB for everything. It may become very
          slow or stop. Choose fewer photos in Frames{full && ', or Quick'}.
        </Caution>
      )}
    </>
  )
}

/** Which photos a finished run left out. Nothing if it placed them all. */
export function PlacedPhotos({ runId }: { runId: number }) {
  const { data, isLoadingError } = useDiagnostics(runId)
  if (isLoadingError) return <ReadError what="which photos were placed" />
  if (!data) return null
  if (!data.model_found) {
    return (
      <p>
        This run&apos;s COLMAP folder is not on this computer, so the app cannot say which photos were placed.
        {data.summary?.registered_count != null && ` The run recorded ${data.summary.registered_count} of ${data.summary.frames_used}.`}
      </p>
    )
  }
  const missing = data.unregistered_images
  if (missing.length === 0) return null
  const several = data.sessions.length > 1
  return (
    <div>
      {data.sessions.map((session) => {
        const text = describeMissing(session)
        const line = several ? `${session.name ?? `Session ${session.session_id}`}: ${text}` : text
        return session.placed === 0
          ? <Caution key={session.session_id}>{line}</Caution>
          : <p key={session.session_id}>{line}</p>
      })}
      <Fold title={missing.length === 1 ? 'The photo that was not placed' : `The ${countOf(missing.length, 'photo')} that were not placed`}>
        <ul className="fm-missing">{missing.map((image) => <li key={image.id}>{image.filename}</li>)}</ul>
      </Fold>
    </div>
  )
}
