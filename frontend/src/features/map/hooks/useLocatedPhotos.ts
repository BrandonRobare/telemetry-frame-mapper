import type { Image } from '../../../types/api'
import { useImages } from '../../review/useImages'

export function hasPosition<T extends Pick<Image, 'latitude' | 'longitude'>>(
  img: T,
): img is T & { latitude: number; longitude: number } {
  return img.latitude != null && img.longitude != null
}

/** Whether any photo has a position. undefined: no session asked about, or not known yet. */
export function useHasLocatedPhoto(sessionId: number | null): boolean | undefined {
  const { data } = useImages(sessionId)
  return Array.isArray(data) ? data.some(hasPosition) : undefined
}
