import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { del } from '../../shared/api/client'
import { StatusBadge } from '../../shared/components/Badge'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Icon } from '../../shared/components/Icon'
import Picture from '../../shared/components/Picture'
import ReadError from '../../shared/components/ReadError'
import { SkeletonRow } from '../../shared/components/Skeleton'
import { useToast } from '../../shared/hooks/useToast'
import type { Defect, DefectSeverity } from '../../types/api'
import { photoNumber } from '../review/photo'
import { formatCategoryLabel, SEVERITY_LABELS, useDefects } from './defects'

/** Names the defect a delete button acts on. */
function defectLabel(defect: Defect): string {
  return `${formatCategoryLabel(defect.category)} defect${defect.note ? `: ${defect.note}` : ''}`
}

/** "Photo 0246. Near the house." */
function describe({ images, note }: Defect): string {
  const photos = images.map((photo) => photoNumber(photo.filename)).join(', ')
  return [photos && `${images.length === 1 ? 'Photo' : 'Photos'} ${photos}.`, note].filter(Boolean).join(' ')
}

/** The defects of a session as pictures: the photo, what it is, and how bad. */
export default function DefectsSection({ sessionId }: { sessionId: number }) {
  const queryClient = useQueryClient()
  const { addToast } = useToast()
  const { data: defects, isLoadingError } = useDefects(sessionId)
  const [defectToDelete, setDefectToDelete] = useState<Defect | null>(null)

  const deleteDefect = useMutation({
    mutationFn: (defectId: number) => del(`/sessions/${sessionId}/defects/${defectId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['defects', sessionId] }),
    onError: (err: Error) => addToast(err.message || 'Delete failed', 'error'),
    onSettled: () => setDefectToDelete(null),
  })

  return (
    <section aria-label="Defects">
      <div className="fm-head"><h2>Defects{!!defects?.length && `, ${defects.length}`}</h2></div>
      {isLoadingError ? <ReadError what="the defects" /> : !defects ? <SkeletonRow /> : (
        <>
          <ul className="fm-defects">
            {defects.map((defect) => {
              const severity = SEVERITY_LABELS[defect.severity as DefectSeverity] ?? defect.severity
              return (
                <li key={defect.id}>
                  <div>
                    {defect.images.map((photo) => <Picture key={photo.id} src={`/images/${photo.id}/thumb`} alt="" />)}
                    {defect.images.length === 0 && <Picture src={null} alt="" />}
                  </div>
                  <div className="fm-head">
                    <h3>{formatCategoryLabel(defect.category)}</h3>
                    {severity && <StatusBadge kind={defect.severity === 'high' ? 'caution' : 'plain'} label={severity} />}
                    <Button variant="quiet" className="fm-square" aria-label={`Delete ${defectLabel(defect)}`} onClick={() => setDefectToDelete(defect)}>
                      <Icon name="close" />
                    </Button>
                  </div>
                  <p className="fm-muted">{describe(defect)}</p>
                </li>
              )
            })}
          </ul>
          <p className="fm-muted">{defects.length === 0 && 'No defects noted. '}Flag a defect on a photo in Frames.</p>
        </>
      )}

      <ConfirmDialog
        open={defectToDelete !== null}
        title="Delete defect?"
        description={<>Delete <strong>{defectToDelete && defectLabel(defectToDelete)}</strong>? This cannot be undone.</>}
        confirmLabel="Delete defect"
        danger
        loading={deleteDefect.isPending}
        onCancel={() => setDefectToDelete(null)}
        onConfirm={() => { if (defectToDelete) deleteDefect.mutate(defectToDelete.id) }}
      />
    </section>
  )
}
