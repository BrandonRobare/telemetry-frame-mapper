import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { Annotation, GeoTransform } from '../../types/api'
import type { SplatViewerHandle } from './plyViewer'
import type { PresentationCallout } from './PresentationOverlay'
import {
  cycleSpeed,
  interpolateKeyframes,
  scaledSegmentDurationMs,
  selectNarrationCallout,
  stepKeyframeIndex,
  type NarrationPoint,
} from './presentationMode'
import { smoothstep } from './smoothstep'
import type { FlythroughKeyframe } from './types'
import { gpsToWorld } from './useViewerCoords'

// Radius (world units, ~meters) within which a flown-through camera position
// triggers an annotation's narration callout during presentation mode.
const NARRATION_ENTER_RADIUS_M = 6

export function usePresentation({
  viewerRef, presenting, flythroughKeyframes, annotations, geoTransform,
  setFlythroughMessage, onEnterPresentation, onExitPresentation,
}: {
  viewerRef: RefObject<SplatViewerHandle | null>
  presenting: boolean
  flythroughKeyframes: FlythroughKeyframe[]
  annotations: Annotation[]
  geoTransform: GeoTransform | undefined
  setFlythroughMessage: (message: string) => void
  onEnterPresentation: () => void
  onExitPresentation: () => void
}) {
  const presentationRafRef = useRef<number | null>(null)
  const presentationStateRef = useRef({ segment: 0, elapsedInSegment: 0, paused: false, speed: 1 })
  const activeCalloutIdRef = useRef<number | null>(null)
  const [presentationDisplay, setPresentationDisplay] = useState<{
    keyframeIndex: number
    paused: boolean
    speed: number
    callout: PresentationCallout | null
  }>({ keyframeIndex: 0, paused: false, speed: 1, callout: null })

  const calloutPoints = useMemo<(NarrationPoint & PresentationCallout)[]>(() => {
    if (!geoTransform) return []
    const points: (NarrationPoint & PresentationCallout)[] = []
    for (const ann of annotations) {
      const wp = gpsToWorld({ lat: ann.lat, lon: ann.lon, alt: ann.alt_m }, geoTransform)
      if (!wp) continue
      points.push({ id: ann.id, label: ann.label, color: ann.color, position: [wp.x, wp.y, wp.z] })
    }
    return points
  }, [annotations, geoTransform])

  /** False when there is nothing to present yet. */
  function enterPresentation() {
    if (flythroughKeyframes.length < 2) {
      setFlythroughMessage('Add at least two views first. Present flies between them.')
      return false
    }
    presentationStateRef.current = {
      segment: 0,
      elapsedInSegment: 0,
      paused: false,
      speed: presentationStateRef.current.speed || 1,
    }
    activeCalloutIdRef.current = null
    onEnterPresentation()
    return true
  }

  function jumpToKeyframe(direction: 1 | -1) {
    const state = presentationStateRef.current
    state.segment = stepKeyframeIndex(state.segment, direction, flythroughKeyframes.length)
    state.elapsedInSegment = 0
    state.paused = false
  }

  // Presentation playback — plays the same keyframe path as the flythrough
  // preview (interpolateKeyframes/scaledSegmentDurationMs from
  // presentationMode.ts), but supports pause/resume, adjustable speed, and
  // proximity-triggered annotation callouts. Mutable playback state lives in
  // presentationStateRef so keyboard/UI controls can steer it without
  // restarting this effect.
  useEffect(() => {
    if (!presenting) return
    const viewer = viewerRef.current
    if (!viewer || flythroughKeyframes.length < 2) {
      onExitPresentation()
      return
    }
    const { camera, controls } = viewer

    let lastFrameTime: number | null = null

    function frame(now: number) {
      const state = presentationStateRef.current
      if (lastFrameTime === null) lastFrameTime = now
      const delta = now - lastFrameTime
      lastFrameTime = now
      if (!state.paused) state.elapsedInSegment += delta

      const current = flythroughKeyframes[state.segment]
      const next = flythroughKeyframes[state.segment + 1]

      if (current && next) {
        const durationMs = scaledSegmentDurationMs(next.duration_s, state.speed)
        const t = Math.min(1, state.elapsedInSegment / durationMs)
        const ease = smoothstep(t)
        const { position, target } = interpolateKeyframes(current, next, ease)
        camera.position.set(position[0], position[1], position[2])
        if (controls?.target?.set) controls.target.set(target[0], target[1], target[2])
        controls?.update?.()

        if (t >= 1) {
          const advanced = stepKeyframeIndex(state.segment, 1, flythroughKeyframes.length)
          if (advanced === state.segment) {
            state.paused = true
          } else {
            state.segment = advanced
            state.elapsedInSegment = 0
          }
        }
      } else if (current) {
        camera.position.set(current.position[0], current.position[1], current.position[2])
        if (controls?.target?.set) controls.target.set(current.target[0], current.target[1], current.target[2])
        controls?.update?.()
        state.paused = true
      }

      const cameraPos: [number, number, number] = [camera.position.x, camera.position.y, camera.position.z]
      const callout = selectNarrationCallout(
        cameraPos,
        calloutPoints,
        activeCalloutIdRef.current,
        NARRATION_ENTER_RADIUS_M,
      )
      activeCalloutIdRef.current = callout?.id ?? null

      setPresentationDisplay({
        keyframeIndex: state.segment,
        paused: state.paused,
        speed: state.speed,
        callout: callout ? { id: callout.id, label: callout.label, color: callout.color } : null,
      })

      presentationRafRef.current = window.requestAnimationFrame(frame)
    }

    presentationRafRef.current = window.requestAnimationFrame(frame)
    return () => {
      if (presentationRafRef.current !== null) {
        window.cancelAnimationFrame(presentationRafRef.current)
        presentationRafRef.current = null
      }
    }
  }, [viewerRef, presenting, flythroughKeyframes, calloutPoints, onExitPresentation])

  // Keyboard controls for presentation mode: space = pause/resume,
  // arrows = prev/next keyframe, Esc = exit.
  useEffect(() => {
    if (!presenting) return

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault()
        presentationStateRef.current.paused = !presentationStateRef.current.paused
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        jumpToKeyframe(1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        jumpToKeyframe(-1)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        onExitPresentation()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpToKeyframe is new every render but reads only refs and the keyframe count listed here
  }, [presenting, flythroughKeyframes.length, onExitPresentation])

  /** For viewer teardown: the playback loop must not outlive the camera. */
  const stopPlayback = useCallback(() => {
    if (presentationRafRef.current !== null) {
      window.cancelAnimationFrame(presentationRafRef.current)
      presentationRafRef.current = null
    }
  }, [])

  return {
    presentationDisplay,
    enterPresentation,
    jumpToKeyframe,
    togglePause: () => {
      presentationStateRef.current.paused = !presentationStateRef.current.paused
    },
    changeSpeed: (direction: 1 | -1) => {
      presentationStateRef.current.speed = cycleSpeed(presentationStateRef.current.speed, direction)
    },
    stopPlayback,
  }
}
