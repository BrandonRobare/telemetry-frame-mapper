import type { Annotation } from '../../types/api'
import SceneList from './SceneList'

interface AnnotationsListProps {
  reconstructionId: number
  annotations: Annotation[]
  /** Turn the view to one; left out where the scene has no location to place it by. */
  onShow?: (annotation: Annotation) => void
}

export default function AnnotationsList({ reconstructionId, annotations, onShow }: AnnotationsListProps) {
  if (!annotations.length) return null

  return (
    <SceneList
      title="Annotations"
      noun="annotation"
      entries={annotations.map(({ id, label, color }) => ({ id, name: label, color }))}
      path={(id) => `/reconstruction/${reconstructionId}/annotations/${id}`}
      queryKey={['annotations', reconstructionId]}
      onShow={onShow && ((id) => {
        const found = annotations.find((a) => a.id === id)
        if (found) onShow(found)
      })}
      exports={[{
        href: `/reconstruction/${reconstructionId}/annotations.geojson`,
        download: `annotations_${reconstructionId}.geojson`,
        text: '↓ Export GeoJSON',
      }]}
    />
  )
}
