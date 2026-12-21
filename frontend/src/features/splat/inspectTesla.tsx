import { createRoot } from 'react-dom/client'
import TeslaSceneInspector from './TeslaSceneInspector'

const root = createRoot(document.getElementById('root')!)
const controller = new AbortController()
fetch('/scene.json', { signal: controller.signal })
  .then((response) => {
    if (!response.ok) throw new Error()
    return response.json()
  })
  .then((manifest) => {
    if (!controller.signal.aborted) root.render(<TeslaSceneInspector manifest={manifest} />)
  })
  .catch(() => {
    if (!controller.signal.aborted) root.render(<p role="alert">Could not read the local snapshot manifest.</p>)
  })

window.addEventListener('pagehide', (event) => {
  if (event.persisted) return
  controller.abort()
  root.unmount()
})
