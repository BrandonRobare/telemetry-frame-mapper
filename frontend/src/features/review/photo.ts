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
