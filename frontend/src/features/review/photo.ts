import type { QueryClient } from '@tanstack/react-query'
import { apiUrl } from '../../shared/api/client'
import type { Image } from '../../types/api'

// ---- badge colour ----
export const FLAG_BADGE: Record<string, { bg: string; text: string; label: string }> = {
  good:   { bg: 'var(--success-soft)', text: 'var(--success)',   label: 'Good' },
  blurry: { bg: 'var(--warning-soft)', text: 'var(--warning)',   label: 'Blurry' },
  no_gps: { bg: 'var(--tan-soft)',     text: 'var(--tan-text)',  label: 'No GPS' },
  dark:   { bg: 'var(--surface-2)',    text: 'var(--text-muted)', label: 'Dark' },
  bright: { bg: 'var(--surface-2)',    text: 'var(--text-muted)', label: 'Bright' },
  unscored: { bg: 'var(--danger-soft)', text: 'var(--danger)',   label: 'Unscored' },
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
