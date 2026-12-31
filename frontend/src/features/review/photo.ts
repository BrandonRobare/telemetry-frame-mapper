import type { QueryClient } from '@tanstack/react-query'
import { apiUrl } from '../../shared/api/client'
import type { StateKind } from '../../shared/components/Badge'
import type { Image } from '../../types/api'

/** What the check found on a photo, in words. */
export const FLAG_BADGE: Record<string, { label: string; kind: StateKind }> = {
  good: { label: 'Good', kind: 'done' },
  blurry: { label: 'Blurry', kind: 'caution' },
  no_gps: { label: 'No GPS', kind: 'caution' },
  dark: { label: 'Dark', kind: 'caution' },
  bright: { label: 'Bright', kind: 'caution' },
  unscored: { label: 'Unscored', kind: 'failed' },
}

/** "0246" of DJI_0246.JPG or DJI_20261014_0246_V.JPG. A file named another way keeps its name. */
export const photoNumber = (filename: string) => /_(\d{3,5})(?:_[A-Z]+)?\.\w+$/.exec(filename)?.[1] ?? filename

/** What stands below each photo: its number, or else its name without the ending and without the
    letters that all names share. */
export function captions(filenames: string[]): string[] {
  const numbers = filenames.map(photoNumber)
  if (new Set(numbers).size === filenames.length && numbers.every((n, i) => n !== filenames[i])) return numbers
  const stems = filenames.map((name) => name.replace(/\.\w+$/, ''))
  const [first = '', ...others] = stems
  if (!others.length) return stems
  const shared = (from: (name: string, i: number) => string | undefined) => {
    let n = 0
    while (n < first.length && others.every((name) => from(name, n) === from(first, n))) n++
    return n
  }
  // A number is not cut in the middle.
  let start = shared((name, i) => name[i])
  while (/\d/.test(first[start - 1] ?? '')) start--
  let end = shared((name, i) => name[name.length - 1 - i])
  while (/\d/.test(first[first.length - end] ?? '')) end--
  return stems.map((name) => name.slice(start, Math.max(start, name.length - end)) || name)
}

/** The caption of each photo of a session, by its id. */
export function captionsById(photos: Image[]): Map<number, string> {
  const names = captions(photos.map((photo) => photo.filename))
  return new Map(photos.map(({ id }, i) => [id, names[i]!]))
}

/** The order in which they were taken. */
export const byTime = (a: Image, b: Image) => (a.timestamp ?? '9').localeCompare(b.timestamp ?? '9') || a.id - b.id

/** Why a run leaves the photo out, below its picture. */
export function skipReason({ flag, usable }: Pick<Image, 'flag' | 'usable'>): string | null {
  if (usable) return null
  return flag && flag !== 'good' ? `${FLAG_BADGE[flag]?.label ?? flag}, skipped` : 'Skipped'
}

// ---- thumb URL helper ----
// Resolve every thumbnail through the backend endpoint: raw thumb_path
// values may be absolute app-data paths on macOS or collide across
// sessions — both are the endpoint's problem to resolve (#857/#876).
export function thumbUrl(img: Image): string {
  return img.id ? apiUrl(`/images/${img.id}/thumb`) : ''
}

// The usable count, and the preflight verdict on it, are shown outside this tab.
export function invalidateUsableCount(qc: QueryClient, sessionId: number | null) {
  void qc.invalidateQueries({ queryKey: ['sessions'] })
  void qc.invalidateQueries({ queryKey: ['session', sessionId] })
}
