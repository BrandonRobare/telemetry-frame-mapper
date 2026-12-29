import { useImages } from '../review/useImages'
import { locatedCount } from './hooks/useLocatedPhotos'

/** What a map without footprints has to say. Asked only once footprints and the import
    have both settled, so nothing is decided from half an answer. */
export function useMapLocation(sessionId: number | null, ask: boolean) {
  const images = useImages(ask ? sessionId : null)
  const list = ask && !images.isFetching && Array.isArray(images.data) ? images.data : undefined
  return {
    loading: ask && images.isFetching,
    error: ask && images.isLoadingError ? images.error : null,
    photos: list?.length,
    located: list && locatedCount(list),
  }
}
