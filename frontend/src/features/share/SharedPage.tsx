import { useEffect, useRef, useState } from 'react'
import { Button } from '../../shared/components/Button'
import { Icon } from '../../shared/components/Icon'
import { Numbers } from '../../shared/components/Numbers'
import { OpenButton, Over, OverPanel } from '../../shared/components/Over'
import { useOver } from '../../shared/components/useOver'
import { formatDay } from '../../shared/utils/day'
import type { ShareViewerPayload } from '../../types/api'
import { MoveHelp } from '../splat/HowToMove'
import { mountPlyViewer, moveCamera } from '../splat/plyViewer'
import type { SplatViewerHandle } from '../splat/plyViewer'
import { FileLine } from '../splat/RunPanel'
import { useSceneFile } from '../splat/sceneFile'
import type { SceneFile } from '../splat/sceneFile'
import SceneSurface from '../splat/SceneSurface'

const FILES = { splat: '3D scene (PLY)', pointcloud: 'Point cloud (LAS)', mesh_glb: 'Mesh (GLB)', mesh_obj: 'Mesh (OBJ)' } as const

interface Props {
  page: ShareViewerPayload
  title: string
  /** Where the browser finds a path of the server. */
  address: (path: string) => string
  /** The form that was here before had it. */
  takeFocus: boolean
}

/** The title, and the scene in the rest of the window. */
export default function SharedPage({ page, title, address, takeFocus }: Props) {
  const main = useRef<HTMLElement>(null)
  useEffect(() => { if (takeFocus) main.current?.focus() }, [takeFocus])

  const files = (Object.keys(FILES) as (keyof typeof FILES)[]).flatMap((kind) => {
    const path = page.artifacts[kind]
    return path ? [{ kind, href: address(path) }] : []
  })
  return (
    <div className="fm-app">
      <header className="fm-bar fm-shared-bar">
        <div>
          <h1>{title}</h1>
          {page.flown_at && <p>Flown {formatDay(page.flown_at)}</p>}
        </div>
        {files.length > 0 && (
          <>
            <Button variant="primary" popoverTarget="fm-shared-files"><Icon name="download" />Download</Button>
            <div id="fm-shared-files" popover="auto" className="fm-panel fm-shared-files">
              {files.map(({ kind, href }) => (
                <a key={kind} href={href} download className="fm-button" data-variant="quiet">{FILES[kind]}</a>
              ))}
            </div>
          </>
        )}
      </header>
      <main id="main" tabIndex={-1} ref={main} className="fm-view-panel fm-ground" data-theme="dark">
        <SharedScene page={page} address={address} />
      </main>
    </div>
  )
}

function SharedScene({ page, address }: Pick<Props, 'page' | 'address'>) {
  const { splat, splat_preview } = page.artifacts
  const full = splat && address(splat)
  const first = splat_preview ? address(splat_preview) : full
  const root = useRef<HTMLDivElement>(null)
  const viewer = useRef<SplatViewerHandle | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const file = useSceneFile({ preview: first, full }, viewer, state === 'ready')

  useEffect(() => {
    if (!first) return
    const dispose = mountPlyViewer(root.current!, first, {
      onReady(instance) {
        viewer.current = instance
        setState('ready')
      },
      onError: () => setState('failed'),
    })
    return () => {
      dispose()
      viewer.current = null
    }
  }, [first])

  return (
    <>
      {first && state !== 'failed' && <SceneSurface label="3D scene" containerRef={root} viewerRef={viewer} />}
      {state !== 'ready' && (
        <div className="fm-scene-cover">
          {page.picture && <img src={address(page.picture)} alt="" onError={(event) => { event.currentTarget.hidden = true }} />}
          {!first ? <p>There is no 3D scene on this page.</p>
            : state === 'loading' ? <p role="status">Loading the scene…</p>
              : <p role="alert">The scene could not be opened in this browser.{full && ' You can still download it.'}</p>}
        </div>
      )}
      <Over>
        <Panels
          page={page} file={file} scene={!!first}
          onReset={() => {
            if (viewer.current) moveCamera(viewer.current, '0', false)
            root.current?.focus({ preventScroll: true })
          }}
        />
      </Over>
    </>
  )
}

function Panels({ page, file, scene, onReset }: { page: ShareViewerPayload; file: SceneFile; scene: boolean; onReset: () => void }) {
  const { narrow, open, setOpen, close } = useOver()
  const about = scene ? 'About this scene' : 'About the photos'
  const help = <OpenButton name="help" at={narrow ? 'right' : undefined}><Icon name="help" />How to move</OpenButton>
  const reset = <Button variant="quiet" onClick={() => { setOpen(null); onReset() }}><Icon name="undo" />Reset view</Button>
  return (
    <div className="fm-over-side">
      {file.text && (narrow ? help : <div className="fm-panel fm-line">{reset}{help}</div>)}
      {open === 'help' && (
        <OverPanel title="How to move" onClose={close}>
          <MoveHelp />
          {narrow && reset}
        </OverPanel>
      )}
      <div className="fm-over-foot">
        {narrow ? (
          <OpenButton name="about" at="left">
            <span className="fm-run-button">{about}{file.text && <small>{file.text}</small>}</span>
            <Icon name="down" />
          </OpenButton>
        ) : (
          <div className="fm-panel fm-line">
            <OpenButton name="about">{about}<Icon name="down" /></OpenButton>
            <FileLine file={file} />
          </div>
        )}
        {open === 'about' && (
          <OverPanel title={about} onClose={close}>
            {narrow && <FileLine file={file} />}
            <Numbers of={{ Photos: page.frames_used, Placed: page.frames_registered, Made: page.finished_at && formatDay(page.finished_at) }} />
            <Numbers
              columns={2}
              of={{
                Gaussians: page.gaussian_count?.toLocaleString(),
                'Pixel accuracy (PSNR)': page.psnr != null && `${page.psnr.toFixed(1)} dB`,
                'Likeness (SSIM)': page.ssim?.toFixed(2),
              }}
            />
          </OverPanel>
        )}
      </div>
    </div>
  )
}
