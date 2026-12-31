import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { GeoTransform } from '../../types/api'
import type { SplatViewerHandle } from './plyViewer'
import type { ActiveTool, MeasurePoint } from './types'
import { useRayCast, worldToGps } from './useViewerCoords'
import type { LocatePoint, RayCastResult } from './useViewerCoords'

// Pointer travel between press and release that still counts as a click.
const CLICK_SLOP_PX = 4

interface ClickProgress {
  /** The drawing these clicks belong to. */
  drawing: number
  placing: number
  note: { kind: 'placed' | 'error'; text: string } | null
}

interface PendingAnnotation {
  worldPos: { x: number; y: number; z: number }
  screenPos: { x: number; y: number }
}

/** Clicks on the canvas: placing annotation and measurement points. */
export function useCanvasTools({
  viewerRef, containerRef, viewerReady, activeTool, geoTransform, onMeasurePoint, onMeasureClose,
  onUndoPoint, drawing, locateClick,
}: {
  viewerRef: RefObject<SplatViewerHandle | null>
  containerRef: RefObject<HTMLDivElement | null>
  viewerReady: boolean
  activeTool: ActiveTool
  geoTransform: GeoTransform | undefined
  onMeasurePoint: (pt: MeasurePoint) => void
  onMeasureClose: () => void
  onUndoPoint: () => void
  drawing: number
  locateClick: LocatePoint | null
}) {
  // The keyboard goes through the same handlers as the mouse; they live in the effect below.
  const keys = useRef<{ place(): void; finish(): void; undo(): void } | null>(null)
  const [pendingAnnotation, setPendingAnnotation] = useState<PendingAnnotation | null>(null)
  const { castRay } = useRayCast(viewerRef, containerRef, locateClick)

  // Points are stored in click order after an async ray cast. Closing waits for them,
  // and a cast that outlives its drawing is dropped.
  const pendingCasts = useRef<Promise<void>>(Promise.resolve())
  const castRun = useRef(0)
  const lastClickFailed = useRef(false)
  const [clicks, setClicks] = useState<ClickProgress>({ drawing, placing: 0, note: null })
  function dropPendingCasts() {
    castRun.current += 1
    pendingCasts.current = Promise.resolve()
  }
  useEffect(() => () => {
    dropPendingCasts()
    lastClickFailed.current = false
    // A label typed now would land on a point picked for something else.
    setPendingAnnotation(null)
  }, [activeTool, drawing])

  // The browser also fires `click` after a drag that orbits the view.
  const dragged = useRef(false)
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let down: { x: number; y: number } | null = null
    function onDown(e: PointerEvent) {
      down = { x: e.clientX, y: e.clientY }
      dragged.current = false
    }
    function onMove(e: PointerEvent) {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > CLICK_SLOP_PX) {
        dragged.current = true
      }
    }
    function onUp() {
      down = null
    }
    container.addEventListener('pointerdown', onDown)
    container.addEventListener('pointermove', onMove)
    container.addEventListener('pointerup', onUp)
    return () => {
      container.removeEventListener('pointerdown', onDown)
      container.removeEventListener('pointermove', onMove)
      container.removeEventListener('pointerup', onUp)
    }
  }, [containerRef])

  // Canvas click handler for all tools
  useEffect(() => {
    const container = containerRef.current
    if (!container || !viewerReady) return

    const measureTools: ActiveTool[] = ['measure-dist', 'measure-area', 'measure-profile', 'measure-volume']
    const isMeasure = measureTools.includes(activeTool)
    const isAnnotate = activeTool === 'annotate'

    if ((!isAnnotate && !isMeasure) || !locateClick) {
      container.style.cursor = ''
      return
    }

    container.style.cursor = 'crosshair'

    function whenCast(action: () => void) {
      const run = castRun.current
      pendingCasts.current = pendingCasts.current.then(() => {
        if (run === castRun.current) action()
      })
    }

    function settleClick(note: ClickProgress['note'], placed = 1) {
      setClicks((c) => ({ drawing, placing: c.placing - placed, note }))
    }

    function place(hit: RayCastResult) {
      const gps = geoTransform ? worldToGps(hit.worldPos, geoTransform) : null
      settleClick(gps && { kind: 'placed', text: `Point placed at a height of ${gps.alt.toFixed(1)} m.` })
      if (isAnnotate) setPendingAnnotation(hit)
      else onMeasurePoint({ worldPos: hit.worldPos, gps })
    }

    // An outline must not close over a missing corner, so the clicks made after a failed
    // one are dropped with it, including the double-click that ends the drawing.
    function fail(error: unknown) {
      dropPendingCasts()
      lastClickFailed.current = true
      const reason = error instanceof Error ? error.message : 'Could not place that point.'
      setClicks((c) => ({
        drawing,
        placing: 0,
        note: {
          kind: 'error',
          text: c.placing > 1 ? `${reason} The clicks after it were dropped too.` : reason,
        },
      }))
    }

    function handleClick(e: MouseEvent) {
      if (dragged.current) return
      // The second click of a double-click would repeat the point the first one placed.
      if (isMeasure && e.detail > 1) return
      lastClickFailed.current = false
      setClicks((c) => ({
        drawing, placing: (c.drawing === drawing ? c.placing : 0) + 1, note: null,
      }))
      let settle = () => settleClick(null)
      const cast = castRay(e).then(
        (hit) => { if (hit) settle = () => place(hit) },
        (error: unknown) => { settle = () => fail(error) },
      )
      const run = castRun.current
      pendingCasts.current = pendingCasts.current
        .then(() => cast)
        .then(() => { if (run === castRun.current) settle() })
    }

    function handleDblClick(e: MouseEvent) {
      e.preventDefault()
      if (dragged.current || lastClickFailed.current) return
      if (activeTool === 'measure-area' || activeTool === 'measure-profile' || activeTool === 'measure-volume') {
        whenCast(onMeasureClose)
      }
    }

    container.addEventListener('click', handleClick)
    container.addEventListener('dblclick', handleDblClick)
    keys.current = {
      place() {
        const { left, top, width, height } = container.getBoundingClientRect()
        dragged.current = false
        handleClick(new MouseEvent('click', { clientX: left + width / 2, clientY: top + height / 2, detail: 1 }))
      },
      finish: () => whenCast(onMeasureClose),
      undo: () => whenCast(() => {
        onUndoPoint()
        settleClick(null, 0)
      }),
    }
    return () => {
      keys.current = null
      container.removeEventListener('click', handleClick)
      container.removeEventListener('dblclick', handleDblClick)
      container.style.cursor = ''
    }
  }, [containerRef, activeTool, viewerReady, castRay, geoTransform, onMeasurePoint, onMeasureClose, onUndoPoint, locateClick, drawing])

  const clickNote = activeTool === 'none' || clicks.drawing !== drawing
    ? null
    : clicks.placing > 0
      ? { kind: 'placing', text: clicks.placing === 1 ? 'Placing the point…' : `Placing ${clicks.placing} points…` }
      : clicks.note

  return {
    clickNote, pendingAnnotation, setPendingAnnotation,
    placing: clicks.drawing === drawing ? clicks.placing : 0,
    placeAtCentre: () => keys.current?.place(),
    finish: () => keys.current?.finish(),
    undo: () => keys.current?.undo(),
  }
}
