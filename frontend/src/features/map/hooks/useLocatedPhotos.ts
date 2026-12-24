import type { Image } from '../../../types/api'
import { useImages } from '../../review/useImages'

export function locatedCount(images: Pick<Image, 'latitude' | 'longitude'>[]): number {
  return images.filter((img) => img.latitude != null && img.longitude != null).length
}

/** Whether any photo has a position. undefined: no session asked about, or not known yet. */
export function useHasLocatedPhoto(sessionId: number | null): boolean | undefined {
  const { data } = useImages(sessionId)
  return Array.isArray(data) ? locatedCount(data) > 0 : undefined
}
