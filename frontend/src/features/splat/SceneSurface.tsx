import { useId } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import { moveCamera } from './plyViewer'
import type { SplatViewerHandle } from './plyViewer'
import type { ActiveTool } from './types'

const OUTLINE_CORNERS: Partial<Record<ActiveTool, number>> = {
  'measure-area': 3, 'measure-profile': 2, 'measure-volume': 3,
}

const overlay = { position: 'absolute', zIndex: 20 } as const
const note = {
  margin: 0, maxWidth: 320, padding: '6px 10px', borderRadius: 'var(--radius-md)',
  background: 'var(--scene-panel)', border: '1px solid var(--scene-border)', fontSize: 11,
} as const

/** The canvas as one keyboard stop, with what a tool needs on top of it. */
export default function SceneSurface({
  runId, containerRef, viewerRef, activeTool, corners, clickNote, announcement,
  onEnter, onFinish, onLeaveTool,
}: {
  runId: number
  containerRef: RefObject<HTMLDivElement | null>
  viewerRef: RefObject<SplatViewerHandle | null>
  activeTool: ActiveTool
  /** Points placed or being placed in the current drawing. */
  corners: number
  clickNote: { kind: string; text: string } | null
  announcement: string | null
  onEnter: () => void
  onFinish: () => void
  onLeaveTool: () => void
}) {
  const helpId = useId()
  const active = activeTool !== 'none'
  const needed = OUTLINE_CORNERS[activeTool]

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const viewer = viewerRef.current
    if (event.key === 'Enter' && active) {
      if (!event.repeat) onEnter()
    } else if (event.key === 'Escape' && active) {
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
        aria-label={`3D scene of run #${runId}`}
        aria-describedby={helpId}
        onKeyDown={handleKeyDown}
        onPointerDown={(e) => e.currentTarget.focus({ preventScroll: true })}
        style={{ width: '100%', height: '100%' }}
      />
      <p id={helpId} className="sr-only">
        Arrow keys orbit, Shift with the arrow keys pans, + and − zoom, and 0 returns to the first
        view. With a tool active, Enter places a point in the middle and Escape leaves the tool.
      </p>
      {active && (
        <span
          data-testid="crosshair"
          aria-hidden="true"
          style={{
            ...overlay, left: '50%', top: '50%', transform: 'translate(-50%, -50%)', pointerEvents: 'none',
            color: 'var(--scene-accent)', fontSize: 22, lineHeight: 1,
          }}
        >
          +
        </span>
      )}
      <div style={{ ...overlay, left: 12, top: 12, pointerEvents: 'none' }}>
        <div role="status" aria-label="Scene messages">
          {clickNote && clickNote.kind !== 'error' && (
            <p style={{ ...note, color: 'var(--scene-text-soft)' }}>{clickNote.text}</p>
          )}
          {!active && announcement && <p className="sr-only">{announcement}</p>}
        </div>
        {clickNote?.kind === 'error' && (
          <p role="alert" style={{ ...note, color: 'var(--scene-danger)' }}>{clickNote.text}</p>
        )}
      </div>
      {needed && (
        <button
          type="button"
          disabled={corners < needed}
          onClick={() => {
            containerRef.current?.focus({ preventScroll: true })
            onFinish()
          }}
          style={{
            ...overlay, ...note, right: 12, top: 12, cursor: corners < needed ? 'not-allowed' : 'pointer',
            color: 'var(--scene-text-soft)', fontFamily: 'inherit', opacity: corners < needed ? 0.6 : 1,
          }}
        >
          Finish
        </button>
      )}
    </>
  )
}
