import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiUrl, del } from '../../shared/api/client'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { useToast } from '../../shared/hooks/useToast'
import type { Annotation } from '../../types/api'

interface AnnotationsListProps {
  reconstructionId: number
  annotations: Annotation[]
}

export default function AnnotationsList({ reconstructionId, annotations }: AnnotationsListProps) {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const [annotationToDelete, setAnnotationToDelete] = useState<Annotation | null>(null)
  const deleteAnnotation = useMutation({
    mutationFn: (id: number) =>
      del(`/reconstruction/${reconstructionId}/annotations/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['annotations', reconstructionId] }),
    onError: (err: Error) => addToast(err.message || 'Delete failed', 'error'),
    onSettled: () => setAnnotationToDelete(null),
  })

  if (!annotations.length) return null

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
        Annotations ({annotations.length})
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        {annotations.map((ann) => (
          <div
            key={ann.id}
            style={{
              display: 'flex', alignItems: 'center', gap: 4,
              padding: '3px 6px', borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border)', background: 'var(--surface-2)',
            }}
          >
            <span
              style={{
                width: 8, height: 8, borderRadius: 2,
                background: ann.color, flexShrink: 0,
              }}
            />
            <span style={{ flex: 1, fontSize: 10, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {ann.label}
            </span>
            <button
              onClick={() => setAnnotationToDelete(ann)}
              style={{
                background: 'none', border: 'none', cursor: 'pointer',
                color: 'var(--text-muted)', fontSize: 11, padding: '0 2px', lineHeight: 1,
              }}
              aria-label={`Delete annotation ${ann.label}`}
              title={`Delete annotation ${ann.label}`}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <a
        href={apiUrl(`/reconstruction/${reconstructionId}/annotations.geojson`)}
        download={`annotations_${reconstructionId}.geojson`}
        style={{
          display: 'block', marginTop: 6, fontSize: 10,
          color: 'var(--accent-strong)', textDecoration: 'none',
        }}
      >
        ↓ Export GeoJSON
      </a>
      <ConfirmDialog
        open={annotationToDelete !== null}
        title="Delete annotation?"
        description={<>Delete <strong>{annotationToDelete?.label}</strong>? This cannot be undone.</>}
        confirmLabel="Delete annotation"
        danger
        loading={deleteAnnotation.isPending}
        onCancel={() => setAnnotationToDelete(null)}
        onConfirm={() => { if (annotationToDelete) deleteAnnotation.mutate(annotationToDelete.id) }}
      />
    </div>
  )
}
