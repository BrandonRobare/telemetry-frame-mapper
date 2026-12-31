// The defects flagged on a session's photos: reading them, and their words.
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { Defect, DefectCategory, DefectSeverity } from '../../types/api'

export const CATEGORY_LABELS: Record<DefectCategory, string> = {
  crack: 'Crack',
  corrosion: 'Corrosion',
  vegetation: 'Vegetation',
  water_damage: 'Water damage',
  missing_material: 'Missing material',
  other: 'Other',
}

export const SEVERITY_LABELS: Record<DefectSeverity, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
}

/** Human-readable label for a defect category, tolerant of categories not yet in the map. */
export function formatCategoryLabel(category: string): string {
  const known = Object.entries(CATEGORY_LABELS).find(([key]) => key === category)?.[1]
  if (known) return known
  return String(category).replace(/_/g, ' ')
}

/** null asks nothing. */
export function useDefects(sessionId: number | null) {
  return useQuery<Defect[]>({
    queryKey: ['defects', sessionId],
    queryFn: () => get<Defect[]>(`/sessions/${sessionId}/defects`),
    enabled: sessionId !== null,
  })
}
