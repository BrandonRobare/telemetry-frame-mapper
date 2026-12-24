/* Which photos a reconstruction takes, as backend/services/reconstruction/pipeline.py
   decides it: the usable ones, and only the ticked ones once any photo is ticked.
   The quality flag sets `usable` at import and has no say after that. */
interface Photo {
  id: number
  usable?: boolean | null
}

export function runUse({ id, usable }: Photo, ticked: ReadonlySet<number>): { used: boolean; reason?: string } {
  if (!usable) return { used: false, reason: 'it is marked Skip' }
  if (ticked.size > 0 && !ticked.has(id)) {
    return { used: false, reason: 'other photos are ticked For reconstruction and this one is not' }
  }
  return { used: true }
}

export function photosInRun(photos: Photo[], ticked: ReadonlySet<number>): number {
  return photos.filter((photo) => runUse(photo, ticked).used).length
}

export function runSummary(photos: Photo[], ticked: ReadonlySet<number>): string {
  const count = photosInRun(photos, ticked)
  const which = ticked.size > 0 ? 'the ones ticked For reconstruction that are also usable' : 'every one marked usable'
  return `A run will use ${count} photo${count === 1 ? '' : 's'}: ${which}.`
}
