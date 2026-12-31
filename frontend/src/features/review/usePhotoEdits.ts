import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { get, patch, post } from '../../shared/api/client'
import { useToast } from '../../shared/hooks/useToast'
import type { Image } from '../../types/api'
import { invalidateUsableCount } from './photo'

type Mark = Partial<Pick<Image, 'flag' | 'usable'>>
type Patch = Mark & { image_ids: number[] }
/** Sends a change; `onError` is for the case that it was not saved. */
type Send = (onError: () => void) => void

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
  const addToast = useToast((s) => s.addToast)
  const [last, setLast] = useState<{ message: string; change: Send; back: Send; undone: boolean } | null>(null)

  const mutationKey = ['photo-edits', sessionId]
  const save = useMutation({
    mutationKey,
    // One after another: two quick changes to a photo arrive in the order they were made.
    scope: { id: `photo-edits-${sessionId}` },
    mutationFn: async ({ patches }: { patches: Patch[]; what: string }) => {
      for (const body of patches) {
        const { updated } = await patch<{ updated: number }>('/images/bulk', body)
        if (updated !== body.image_ids.length) {
          throw new Error(`Only ${updated} of ${body.image_ids.length} photos were changed.`)
        }
      }
    },
    onMutate: async ({ patches }) => {
      await qc.cancelQueries({ queryKey })
      for (const { image_ids, ...mark } of patches) {
        const ids = new Set(image_ids)
        qc.setQueryData<Image[]>(queryKey, (old) => old?.map((im) => (ids.has(im.id) ? { ...im, ...mark } : im)))
      }
    },
    // It stays until it is dismissed: by now the reader may be some photos further.
    onError: (failure, { what }) => addToast(`The change to ${what} was not saved. ${failure.message}`, 'error'),
    onSettled: (_d, _e, { patches }) => {
      if (patches.some((body) => 'usable' in body)) invalidateUsableCount(qc, sessionId)
      // The answer to an earlier change does not hold a later one that is still on its way.
      return qc.isMutating({ mutationKey }) === 1 ? qc.invalidateQueries({ queryKey }) : undefined
    },
  })

  /** There is nothing to take back of a change that was not saved. */
  const forget = (change: Send) => () => setLast((now) => (now?.change === change ? null : now))
  /** Makes a change that can be taken back. */
  function make(message: string, change: Send, back: Send) {
    setLast({ message, change, back, undone: false })
    change(forget(change))
  }

  return {
    make,
    /** `what` names the photos. */
    edit(photos: Image[], mark: Mark, now: string, what: string) {
      if (!photos.length) return
      const send = (patches: Patch[]): Send => (onError) => save.mutate({ patches, what }, { onError })
      make(`${now}: ${what}.`, send([{ ...mark, image_ids: photos.map((p) => p.id) }]), send(patchesBack(photos, mark)))
    },
    /** Takes the last change back, or makes it again. */
    toggle() {
      if (!last) return
      setLast({ ...last, undone: !last.undone })
      const send = last.undone ? last.change : last.back
      send(forget(last.change))
    },
    last,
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
    save: (image_ids: number[], onError: () => void) => save.mutate(image_ids, { onError }),
  }
}
