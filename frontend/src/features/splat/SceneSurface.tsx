import { useId } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { runTitle } from '../../shared/jobs/status'
import { moveCamera } from './plyViewer'
import type { SplatViewerHandle } from './plyViewer'

/** The canvas as one keyboard stop, with a cross in the middle while a tool places points there. */
export default function SceneSurface({ runId, containerRef, viewerRef, placing, onEnter, onLeaveTool }: {
  runId: number
  containerRef: RefObject<HTMLDivElement | null>
  viewerRef: RefObject<SplatViewerHandle | null>
  /** A tool is in use. */
  placing: boolean
  onEnter: () => void
  onLeaveTool: () => void
}) {
  const helpId = useId()

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const viewer = viewerRef.current
    if (event.key === 'Enter' && placing) {
      if (!event.repeat) onEnter()
    } else if (event.key === 'Escape' && placing) {
      onLeaveTool()
    } else if (!viewer || !moveCamera(viewer, event.key, event.shiftKey)) {
      return
    }
    event.preventDefault()
  }

  return (
    <>
      <div
        ref={containerRef}
        className="fm-scene-canvas"
        tabIndex={0}
        role="application"
        aria-label={`3D scene of ${runTitle(runId).toLowerCase()}`}
        aria-describedby={helpId}
        onKeyDown={handleKeyDown}
        onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
      />
      <p id={helpId} className="sr-only">
        Arrow keys orbit, Shift with the arrow keys pans, + and − zoom, and 0 returns to the first
        view. With a tool active, Enter places a point in the middle and Escape leaves the tool.
      </p>
      {placing && <span data-testid="crosshair" aria-hidden="true" className="fm-cross fm-scene-cross">+</span>}
    </>
  )
}
