import { useQuery } from '@tanstack/react-query'
import { get } from '../../../shared/api/client'
import type { components } from '../../../types/api.generated'

export type TargetArea = components['schemas']['TargetAreaOut']

/** The areas drawn in Plan. */
export function useTargetAreas() {
  return useQuery<TargetArea[]>({
    queryKey: ['target-areas'],
    queryFn: () => get<TargetArea[]>('/target-areas/'),
  })
}
