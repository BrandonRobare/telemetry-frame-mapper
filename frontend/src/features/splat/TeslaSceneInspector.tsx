import { useEffect, useRef, useState } from 'react'
import { mountPlyViewer, type SplatViewerHandle } from './plyViewer'
import { createTeslaScene, prepareSnapshotMesh, type TeslaManifest } from './teslaScene'

export default function TeslaSceneInspector({ manifest }: { manifest: TeslaManifest }) {
  const root = useRef<HTMLDivElement>(null)
  const scene = useRef<ReturnType<typeof createTeslaScene> | null>(null)
  const viewer = useRef<SplatViewerHandle | null>(null)
  const [ready, setReady] = useState(false)
  const [showPath, setShowPath] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const container = root.current!
    const aspect = container.clientWidth / container.clientHeight || 1
    const review = createTeslaScene(manifest, aspect)
    scene.current = review
    const dispose = mountPlyViewer(container, '/snapshot.ply', {
      camera: review.overview,
      revealImmediately: true,
      threeScene: review.threeScene,
      onReady(instance) {
        prepareSnapshotMesh(instance.splatMesh)
        viewer.current = instance
        review.setView(instance, review.overview)
        setReady(true)
      },
      onError: setError,
    })
    return () => {
      review.dispose()
      dispose()
      viewer.current = null
      scene.current = null
    }
  }, [manifest])

  function togglePath(visible: boolean) {
    if (scene.current) scene.current.overlay.visible = visible
    setShowPath(visible)
  }

  function changeView(view: 'overview' | 'front') {
    if (!viewer.current || !scene.current) return
    togglePath(view === 'overview')
    scene.current.setView(viewer.current, scene.current[view])
  }

  const omitted = [...manifest.excluded_layers]
  if (manifest.missing_ground_atlas) omitted.push('ground atlas')

  return (
    <main>
      <header>
        <h1>TeslaCam · Static snapshot</h1>
        <span>{manifest.time_s} s · {manifest.count.toLocaleString()} of {manifest.input_count.toLocaleString()} splats</span>
        <nav aria-label="Camera">
          <label>
            <input type="checkbox" checked={showPath} disabled={!ready}
              onChange={(event) => togglePath(event.target.checked)} /> Camera path
          </label>
          <button disabled={!ready} onClick={() => changeView('overview')}>Overview</button>
          <button disabled={!ready} onClick={() => changeView('front')}>Front camera</button>
        </nav>
      </header>
      <div id="viewer" ref={root} />
      <footer>
        {error ? <strong role="alert">{error}</strong> :
          <span role="status">{ready ? 'Drag to orbit · Scroll to zoom' : 'Loading snapshot…'}</span>}
        {showPath && <span>Amber arrow · Front camera direction</span>}
        {omitted.length > 0 && <span>Omitted · {omitted.join(', ')}</span>}
      </footer>
    </main>
  )
}
