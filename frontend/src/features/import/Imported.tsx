import { Caution } from '../../shared/components/Badge'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { countOf } from '../../shared/utils/count'
import { formatDay } from '../../shared/utils/day'
import { evenly } from '../../shared/utils/evenly'
import type { QuickReport, Session } from '../../types/api'
import { useQuickReport } from '../map/hooks/useQuickReport'
import PhotoCheck from '../overview/PhotoCheck'
import { leftOut } from '../overview/steps'
import { useImages } from '../review/useImages'

function usedText({ total_frames: all, usable_frames: good }: QuickReport, photos: Parameters<typeof leftOut>[1]): string {
  const left = all - good
  if (left === 0) return all === 1 ? 'It is good.' : 'All of them are good.'
  if (good === 0) return 'None of them is used yet. Frames says why, and lets you change it.'
  return `${good} ${good === 1 ? 'is' : 'are'} good. ${leftOut(left, photos)} ${left === 1 ? 'is' : 'are'} skipped, which you can change in Frames.`
}

/** The end of an import: what came in, and what the check found. */
export default function Imported({ session, skipped = 0 }: { session: Session; skipped?: number }) {
  const { data: photos = [], isLoadingError: photosFailed } = useImages(session.id)
  const { data: report, isLoadingError: reportFailed } = useQuickReport(session.id)
  const taken = photos.flatMap(({ timestamp }) => timestamp ?? []).sort()[0]
  return (
    <div className="fm-stack">
      {photos.length > 0 && (
        <div className="fm-few">
          {evenly(photos, 14).map(({ id }) => <Picture key={id} src={`/images/${id}/thumb`} alt="" />)}
        </div>
      )}
      {(photosFailed || reportFailed) && <ReadError what="everything about the new session" />}
      {report && report.total_frames > 0 && <p>{usedText(report, photos)}</p>}
      {skipped > 0 && (
        <Caution>
          {countOf(skipped, 'file')} could not be read and {skipped === 1 ? 'is' : 'are'} left out. The log of the session says why.
        </Caution>
      )}
      {report && report.total_frames > 0 && <PhotoCheck report={report} taken={taken && formatDay(taken)} columns={6} />}
    </div>
  )
}
