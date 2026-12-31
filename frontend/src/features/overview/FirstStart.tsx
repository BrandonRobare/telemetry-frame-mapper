import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import LogoMark from '../../shared/components/LogoMark'
import type { CaptureSource } from '../../shared/pipeline/stages'
import { useMapStore } from '../../shared/stores/mapStore'
import type { SystemResources } from '../../types/api'
import { useSystemResources } from '../splat/queries'

const STEPS = [
  ['Import', 'Pictures are copied and checked.'],
  ['Review', 'You leave out what is blurry.'],
  ['Align', 'The app finds where each one was taken.'],
  ['Train', 'It builds the 3D scene.'],
  ['View', 'You look around, measure and mark.'],
  ['Export', 'You take files, a report or a link.'],
] as const

const inWords = (names: string[]) => new Intl.ListFormat('en-GB').format(names)

/** Whether the programs that nearly every session needs were found. */
function Programs({ tools: { tools, accelerator, remote_worker_enabled: remote } }: { tools: SystemResources }) {
  const setRequestedTab = useMapStore((s) => s.setRequestedTab)
  const needed = tools
    .filter(({ key }) => (key === 'colmap' && !remote) || key === 'ffmpeg' || key === 'exiftool')
    .map(({ label, available }) => ({ label, available }))
  // A remote worker brings its own COLMAP and trainer.
  if (!remote) needed.push({ label: 'the trainer', available: accelerator.splat_backend_available })
  const missing = needed.filter((program) => !program.available)
  return (
    <p className="fm-found">
      <Icon name={missing.length ? 'warn' : 'check'} />
      <span>
        {missing.length ? `Missing: ${inWords(missing.map((p) => p.label))}.` : `Ready: ${inWords(needed.map((p) => p.label))} were found.`}
      </span>
      {missing.length > 0 && <Button variant="quiet" onClick={() => setRequestedTab('jobs')}>What for, and how to install</Button>}
    </p>
  )
}

/** The first thing a new install shows. */
export default function FirstStart({ onImport }: { onImport?: (kind: CaptureSource) => void }) {
  const { data: tools } = useSystemResources()
  return (
    <div className="fm-start">
      <p className="fm-name"><LogoMark size={36} />Telemetry Frame Mapper</p>
      <h1>Start with a folder of pictures</h1>
      <p className="fm-muted">
        Pictures and scenes stay on the computer that runs this app{tools?.remote_worker_enabled && ' and on your remote worker'}.
        {' '}Nothing is uploaded to a service.
      </p>
      <div className="fm-ways">
        <section>
          <Icon name="grid" size={28} />
          <h2>Drone photos</h2>
          <p>JPEG photos of one flight. The app reads the position from each file.</p>
          <Button onClick={() => onImport?.('drone')}>Choose a photo folder</Button>
        </section>
        <section>
          <Icon name="film" size={28} />
          <h2>Tesla Dashcam</h2>
          <p>A TeslaCam folder with the clips of all cameras.</p>
          <Button variant="ghost" onClick={() => onImport?.('tesla')}>Choose a clip folder</Button>
        </section>
      </div>
      <h2>What happens then</h2>
      <ol>
        {STEPS.map(([name, text]) => <li key={name}><h3>{name}</h3><p>{text}</p></li>)}
      </ol>
      {tools && <Programs tools={tools} />}
    </div>
  )
}
