import { useImages } from '../review/useImages'
import { hasPosition } from './hooks/useLocatedPhotos'

/** The photos a map has to place without a footprint. Asked only once footprints and the import
    have both settled, so nothing is decided from half an answer. */
export function useMapLocation(sessionId: number | null, ask: boolean) {
  const images = useImages(ask ? sessionId : null)
  const list = ask && !images.isFetching && Array.isArray(images.data) ? images.data : undefined
  return {
    loading: ask && images.isFetching,
    error: ask && images.isLoadingError ? images.error : null,
    photos: list?.length,
    located: list?.filter(hasPosition),
  }
}
