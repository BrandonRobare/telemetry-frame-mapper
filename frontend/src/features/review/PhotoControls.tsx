import type { CSSProperties } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { patch } from '../../shared/api/client'
import { Icon } from '../../shared/components/Icon'
import { useToast } from '../../shared/hooks/useToast'
import type { Image } from '../../types/api'
import { invalidateUsableCount } from './photo'

/* The two controls a photo has on its card and in the large view. */

export function UsableButton({ img, sessionId, style }: { img: Image; sessionId: number; style?: CSSProperties }) {
  const qc = useQueryClient()
  const addToast = useToast((s) => s.addToast)

  const usableMutation = useMutation({
    mutationFn: ({ id, usable }: { id: number; usable: boolean }) =>
      patch<Image>(`/images/${id}`, { usable }),
    onMutate: async ({ id, usable }) => {
      await qc.cancelQueries({ queryKey: ['images', sessionId] })
      const previous = qc.getQueryData<Image[]>(['images', sessionId])
      qc.setQueryData<Image[]>(['images', sessionId], (old) =>
        old?.map((item) => (item.id === id ? { ...item, usable } : item))
      )
      return { previous }
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) qc.setQueryData(['images', sessionId], context.previous)
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['images', sessionId] })
      invalidateUsableCount(qc, sessionId)
    },
  })

  return (
    <button
      onClick={() => {
        const prev = img.usable ?? false
        usableMutation.mutate(
          { id: img.id, usable: !prev },
          {
            onSuccess: () =>
              addToast(`${img.filename} → ${!prev ? 'Usable' : 'Skip'}`, 'info', {
                label: 'Undo',
                onClick: () => usableMutation.mutate({ id: img.id, usable: prev }),
              }),
          },
        )
      }}
      disabled={usableMutation.isPending}
      style={{
        padding: '3px 0', borderRadius: 'var(--radius-sm)',
        fontSize: 11, fontWeight: 600, border: 'none', cursor: 'pointer',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5,
        background: 'var(--surface-2)',
        color: img.usable ? 'var(--text)' : 'var(--text-muted)',
        opacity: usableMutation.isPending ? 0.6 : 1, fontFamily: 'inherit',
        ...style,
      }}
      aria-pressed={img.usable ?? false}
      title={img.usable ? 'Mark as skip' : 'Mark as usable'}
    >
      <Icon name={img.usable ? 'check' : 'close'} size={14} />
      {img.usable ? 'Usable' : 'Skip'}
    </button>
  )
}

export function ReconstructionTick({
  checked,
  onChange,
  style,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  style?: CSSProperties
}) {
  return (
    <label
      style={{
        display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer',
        fontSize: 11, color: checked ? 'var(--accent-strong)' : 'var(--text-muted)',
        fontFamily: 'inherit',
        ...style,
      }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ accentColor: 'var(--accent)', cursor: 'pointer' }}
      />
      For reconstruction
    </label>
  )
}
