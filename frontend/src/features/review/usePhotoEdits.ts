import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { get, patch, post } from '../../shared/api/client'
import type { Image } from '../../types/api'
import { invalidateUsableCount } from './photo'

type Mark = Partial<Pick<Image, 'flag' | 'usable'>>
type Patch = Mark & { image_ids: number[] }

/** One request per earlier value, so that each photo gets its own mark back. */
function patchesBack(photos: Image[], change: Mark): Patch[] {
  const field = 'usable' in change ? 'usable' : 'flag'
  const groups = new Map<Image[typeof field], number[]>()
  for (const photo of photos) groups.set(photo[field], [...(groups.get(photo[field]) ?? []), photo.id])
  return [...groups].map(([value, image_ids]) => ({ image_ids, [field]: value }))
}

/** Changes the mark of photos, shows it at once, and can take the last change back and make it again. */
export function usePhotoEdits(sessionId: number) {
  const qc = useQueryClient()
  const queryKey = ['images', sessionId]
  const [last, setLast] = useState<{ message: string; change: Patch[]; back: Patch[]; undone: boolean } | null>(null)

  const mutationKey = ['photo-edits', sessionId]
  const save = useMutation({
    mutationKey,
    // One after another: two quick changes to a photo arrive in the order they were made.
    scope: { id: `photo-edits-${sessionId}` },
    mutationFn: async (patches: Patch[]) => {
      for (const body of patches) {
        const { updated } = await patch<{ updated: number }>('/images/bulk', body)
        if (updated !== body.image_ids.length) {
          throw new Error(`Only ${updated} of ${body.image_ids.length} photos were changed.`)
        }
      }
    },
    onMutate: async (patches) => {
      await qc.cancelQueries({ queryKey })
      for (const { image_ids, ...mark } of patches) {
        const ids = new Set(image_ids)
        qc.setQueryData<Image[]>(queryKey, (old) => old?.map((im) => (ids.has(im.id) ? { ...im, ...mark } : im)))
      }
    },
    onError: () => setLast(null),
    onSettled: (_d, _e, patches) => {
      if (patches.some((body) => 'usable' in body)) invalidateUsableCount(qc, sessionId)
      // The answer to an earlier change does not hold a later one that is still on its way.
      return qc.isMutating({ mutationKey }) === 1 ? qc.invalidateQueries({ queryKey }) : undefined
    },
  })

  return {
    edit(photos: Image[], change: Mark, message: string) {
      if (!photos.length) return
      const patches = [{ ...change, image_ids: photos.map((p) => p.id) }]
      setLast({ message, change: patches, back: patchesBack(photos, change), undone: false })
      save.mutate(patches)
    },
    /** Takes the last change back, or makes it again. */
    toggle() {
      if (!last) return
      setLast({ ...last, undone: !last.undone })
      save.mutate(last.undone ? last.change : last.back)
    },
    last,
    error: save.error,
  }
}

/** The ticks "For reconstruction". Once there is one, a run takes only ticked photos. */
export function useTicks(sessionId: number) {
  const qc = useQueryClient()
  const queryKey = ['frame-selection', sessionId]
  const { data, isLoadingError } = useQuery<{ image_ids: number[] }>({
    queryKey,
    queryFn: () => get(`/reconstruction/frame-selection/${sessionId}`),
  })
  const mutationKey = ['ticks', sessionId]
  const save = useMutation({
    mutationKey,
    scope: { id: `ticks-${sessionId}` },
    mutationFn: (image_ids: number[]) =>
      post<void>('/reconstruction/frame-selection', { session_id: sessionId, image_ids }),
    onMutate: async (image_ids) => {
      await qc.cancelQueries({ queryKey })
      qc.setQueryData(queryKey, { image_ids })
    },
    onSettled: () => {
      return qc.isMutating({ mutationKey }) === 1 ? qc.invalidateQueries({ queryKey }) : undefined
    },
  })
  return {
    ticked: data?.image_ids,
    failed: isLoadingError,
    error: save.error,
    tick(ids: number[], on: boolean) {
      const now = new Set(qc.getQueryData<{ image_ids: number[] }>(queryKey)?.image_ids)
      for (const id of ids) {
        if (on) now.add(id)
        else now.delete(id)
      }
      save.mutate([...now])
    },
  }
}
