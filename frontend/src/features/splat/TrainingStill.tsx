import { useState } from 'react'
import { apiUrl } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'

export default function TrainingStill({ runId, onOpen }: { runId: number; onOpen: () => void }) {
  const [missing, setMissing] = useState(false)
  return (
    <div
      className="flex-1 flex flex-col items-center justify-center gap-3"
      style={{ padding: 16, minHeight: 0, color: 'var(--text)' }}
    >
      {!missing && (
        <img
          src={apiUrl(`/reconstruction/${runId}/thumbnail`)}
          alt={`Still of run #${runId}`}
          onError={() => setMissing(true)}
          style={{ maxWidth: '100%', maxHeight: 512, minHeight: 0, objectFit: 'contain' }}
        />
      )}
      <p style={{ margin: 0, fontSize: 'var(--text-xs)', textAlign: 'center' }}>
        Training is using the GPU, so the 3D scene is not loaded.
      </p>
      <Button variant="ghost" size="sm" onClick={onOpen}>Open the scene anyway</Button>
    </div>
  )
}
