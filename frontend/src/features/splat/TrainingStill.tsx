import { useState } from 'react'
import { apiUrl } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { runTitle } from '../../shared/jobs/status'

export default function TrainingStill({ runId, onOpen }: { runId: number; onOpen: () => void }) {
  const [missing, setMissing] = useState(false)
  return (
    <div className="fm-scene-cover">
      {!missing && (
        <img
          src={apiUrl(`/reconstruction/${runId}/thumbnail`)}
          alt={`Still of ${runTitle(runId).toLowerCase()}`}
          onError={() => setMissing(true)}
          style={{ maxWidth: '100%', maxHeight: 512, minHeight: 0, objectFit: 'contain' }}
        />
      )}
      <p>
        Training is using the GPU, so the 3D scene is not loaded.
      </p>
      <Button variant="ghost" onClick={onOpen}>Open the scene anyway</Button>
    </div>
  )
}
