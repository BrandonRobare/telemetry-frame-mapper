import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { Progress } from '../../shared/components/Progress'
import { useToast } from '../../shared/hooks/useToast'
import type { SystemResources, SystemTool } from '../../types/api'

function Load({ name, value, children }: { name: string; value: number; children: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
      {/* It repeats the number. */}
      <div aria-hidden="true"><Progress label={name} value={value} /></div>
    </div>
  )
}

const TRAINERS = ['gsplat', 'msplat']

/** Said of a program that is missing. */
const NEEDED: Partial<Record<string, string>> = {
  ffmpeg: 'Needed for dashcam clips and for photos from videos.',
  exiftool: 'Needed for photos from videos.',
  colmap: 'Needed for every run: it works out where each photo was taken.',
  torch: 'Needed to train 3D scenes and for semantic labels.',
  gsplat: 'Needed to train 3D scenes.',
  msplat: 'Needed to train 3D scenes.',
  sugar: 'Needed only to export meshes.',
  transformers: 'Needed only for semantic labels.',
}

/** A Mac trains with msplat, and has no use for what needs an NVIDIA card. */
const canUse = (key: string, kind: SystemResources['accelerator']['kind']) =>
  kind === 'metal' ? !['torch', 'gsplat', 'sugar', 'transformers'].includes(key) : key !== 'msplat'

function Program({ tool }: { tool: SystemTool }) {
  const { addToast } = useToast()
  const command = Object.values(tool.install_commands)[0]
  // "gsplat is not installed" says no more than "Missing".
  const error = tool.error?.endsWith('is not installed') ? null : tool.error
  return (
    <li data-missing={!tool.available || undefined}>
      <Icon name={tool.available ? 'check' : 'warn'} />
      <span>{tool.label}{TRAINERS.includes(tool.key) && ', for training'}</span>
      <span title={[tool.version, tool.path].filter(Boolean).join('\n') || undefined}>
        {tool.available ? tool.version?.match(/\d+(\.\d+)+/)?.[0] ?? 'Found' : 'Missing'}
      </span>
      {!tool.available && <p>{[NEEDED[tool.key], error, tool.install_hint].filter(Boolean).join(' ')}</p>}
      {!tool.available && command && (
        <p>
          <code>{command}</code>
          <Button
            variant="quiet"
            aria-label={`Copy the command for ${tool.label}`}
            onClick={() => {
              navigator.clipboard.writeText(command).then(
                () => addToast('Command copied', 'success'),
                () => addToast('Could not copy the command', 'error'),
              )
            }}
          >
            <Icon name="copy" />
            Copy command
          </Button>
        </p>
      )}
    </li>
  )
}

/** How busy this computer is, and which of the programs the app needs it has. */
export default function ThisComputer() {
  const { data } = useQuery<SystemResources>({
    queryKey: ['system-resources'],
    queryFn: () => get<SystemResources>('/system/resources'),
    refetchInterval: 3000,
  })
  if (!data) return <aside className="fm-about" aria-label="This computer" />
  const { accelerator } = data
  return (
    <aside className="fm-about" aria-label="This computer">
      <section>
        <div className="fm-head"><h2>This computer</h2></div>
        <dl className="fm-loads">
          <Load name="Processor" value={data.cpu_pct}>{`${data.cpu_pct.toFixed(0)}%`}</Load>
          <Load name="Memory" value={(100 * data.ram_used_gb) / data.ram_total_gb}>
            {`${data.ram_used_gb.toFixed(0)} of ${data.ram_total_gb.toFixed(0)} GB`}
          </Load>
          {data.gpu_pct != null && <Load name="Graphics card" value={data.gpu_pct}>{`${data.gpu_pct.toFixed(0)}%`}</Load>}
          {data.vram_used_gb != null && data.vram_total_gb != null && (
            <Load name="Graphics memory" value={(100 * data.vram_used_gb) / data.vram_total_gb}>
              {`${data.vram_used_gb.toFixed(1)} of ${data.vram_total_gb.toFixed(0)} GB`}
            </Load>
          )}
          <Load name="Disk" value={(100 * data.disk_used_gb) / data.disk_total_gb}>
            {`${data.disk_used_gb.toFixed(0)} of ${data.disk_total_gb.toFixed(0)} GB used`}
          </Load>
        </dl>
        <p className="fm-muted">
          {data.remote_worker_enabled ? 'Runs go to your remote worker.'
            : accelerator.splat_backend_available ? `3D scenes are trained on: ${accelerator.description}.`
              : 'Runs end with camera positions: no splat trainer was found for a 3D scene.'}
        </p>
      </section>
      <section aria-label="Programs the app needs">
        <div className="fm-head"><h2>Programs the app needs</h2></div>
        <ul className="fm-programs">
          {data.tools.filter((tool) => tool.available || canUse(tool.key, accelerator.kind)).map((tool) => <Program key={tool.key} tool={tool} />)}
        </ul>
      </section>
    </aside>
  )
}
