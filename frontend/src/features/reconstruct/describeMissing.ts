import type { components } from '../../types/api.generated'

type PlacedSession = components['schemas']['PlacedPhotosSession']

/** A block of missing photos leaves a hole in the scene; the same number spread out hardly shows. */
export function describeMissing({ total, placed, longest_gap: gap }: PlacedSession): string {
  const missing = total - placed
  if (total === 0) return 'no photos in this run'
  if (!gap) return `all ${total} photos placed`
  if (placed === 0) return `none of ${total} photos placed`
  const start = `${placed} of ${total} photos placed`
  if (missing === 1) return `${start}. Missing: ${gap.first}.`
  if (gap.count >= 5 || (gap.count >= 3 && gap.count * 2 >= missing)) {
    return `${start}. ${gap.count} in a row are missing, ${gap.first} to ${gap.last}, so that part may be missing from the scene.`
  }
  return `${start}. The missing ones are spread out, at most ${gap.count} in a row.`
}
