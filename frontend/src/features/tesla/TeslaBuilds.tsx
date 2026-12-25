import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { StatusBadge } from '../../shared/components/Badge'
import Button from '../../shared/components/Button'
import { Table } from '../../shared/components/Table'
import { formatDuration, isLiveJobStatus, reconstructionStatusBadge } from '../../shared/jobs/status'
import { buildStep, useTeslaScenes, type TeslaBuild as Build } from './useTeslaScenes'

/** The step and percent are kept with the scene, not with its job. */
function LiveStep({ build }: { build: Build }) {
  const { data } = useTeslaScenes(build.target_id)
  const scene = data?.find((s) => s.job_id === build.id)
  return <>{scene ? buildStep(scene) : '—'}</>
}

/** The newest scene builds of every Tesla session. */
export default function TeslaBuilds({ builds }: { builds: Build[] }) {
  const qc = useQueryClient()
  const cancel = useMutation({
    mutationFn: (id: number) => post(`/jobs/queue/${id}/cancel`),
    onSettled: () => Promise.all(
      [['tesla-builds'], ['tesla-scenes']].map((queryKey) => qc.invalidateQueries({ queryKey })),
    ),
  })
  if (builds.length === 0) return null
  return (
    <section aria-labelledby="tesla-builds" style={{ marginBottom: 24 }}>
      <h2 id="tesla-builds" className="text-sm font-semibold" style={{ color: 'var(--text)', margin: '0 0 12px' }}>
        Tesla scenes
      </h2>
      <Table label="Tesla scene builds" columns={['Status', 'Session', 'Duration', 'Step / Error', '']}>
        {builds.map((build) => {
          const live = isLiveJobStatus(build.status)
          return (
            <tr key={build.id}>
              <td>
                {build.status === 'running'
                  ? <StatusBadge color="terracotta" label="Building" />
                  : <StatusBadge {...reconstructionStatusBadge(build.status === 'completed' ? 'complete' : build.status)} />}
              </td>
              <td>{build.target_id}</td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {build.started_at ? formatDuration(build.started_at, build.completed_at) : '—'}
              </td>
              <td style={{ color: build.status === 'failed' ? 'var(--danger)' : undefined }}>
                {live ? <LiveStep build={build} /> : build.error_msg ?? '—'}
              </td>
              <td>
                {live && (
                  <Button variant="ghost" size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate(build.id)}>
                    Cancel
                  </Button>
                )}
              </td>
            </tr>
          )
        })}
      </Table>
      {cancel.error && <p role="alert" style={{ color: 'var(--danger)' }}>{cancel.error.message}</p>}
    </section>
  )
}
