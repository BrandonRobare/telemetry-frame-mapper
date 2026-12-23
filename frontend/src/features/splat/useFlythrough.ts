import { useCallback, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { post } from '../../shared/api/client'
import { downloadBlob } from '../../shared/utils/downloadBlob'
import type { FlythroughStatus } from '../../types/api'
import { cleanupFlythroughRecording } from './flythroughRecording'
import type { SplatViewerHandle } from './plyViewer'
import { interpolateKeyframes, scaledSegmentDurationMs } from './presentationMode'
import { useFlythroughStatus } from './queries'
import { smoothstep } from './smoothstep'
import type { FlythroughKeyframe } from './types'

export function useFlythrough(
  reconstructionId: number,
  viewerRef: RefObject<SplatViewerHandle | null>,
  containerRef: RefObject<HTMLDivElement | null>,
) {
  const recorderRef = useRef<MediaRecorder | null>(null)
  const rafRef = useRef<number | null>(null)
  const [flythroughKeyframes, setFlythroughKeyframes] = useState<FlythroughKeyframe[]>([])
  const [recording, setRecording] = useState(false)
  const [flythroughMessage, setFlythroughMessage] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const { data: flythroughStatus } = useFlythroughStatus(reconstructionId)

  const renderVideo = useMutation({
    mutationFn: (keyframes: FlythroughKeyframe[]) =>
      post<FlythroughStatus>(`/reconstruction/${reconstructionId}/render-video`, { keyframes }),
    onSuccess: () => {
      setFlythroughMessage('Server render queued.')
      void queryClient.invalidateQueries({ queryKey: ['flythrough-status', reconstructionId] })
    },
    onError: (err: Error) => setFlythroughMessage(err.message),
  })

  function captureCurrentKeyframe() {
    const viewer = viewerRef.current
    const camera = viewer?.camera
    if (!camera) {
      setFlythroughMessage('Camera is not ready.')
      return
    }
    const controls = viewer.controls ?? null
    const target = controls?.target ?? { x: 0, y: 0, z: 0 }
    setFlythroughKeyframes((prev) => [
      ...prev,
      {
        position: [camera.position.x, camera.position.y, camera.position.z],
        target: [target.x, target.y, target.z],
        duration_s: 3,
      },
    ])
    setFlythroughMessage('Keyframe saved.')
  }

  function previewFlythrough(): Promise<void> {
    const viewer = viewerRef.current
    if (!viewer || flythroughKeyframes.length < 2) {
      setFlythroughMessage('Add at least two keyframes.')
      return Promise.resolve()
    }
    const { camera, controls } = viewer

    return new Promise((resolve) => {
      let segment = 0
      let startTime: number | null = null
      rafRef.current = null

      function step(now: number) {
        const current = flythroughKeyframes[segment]
        const next = flythroughKeyframes[segment + 1]
        if (!current || !next) {
          resolve()
          return
        }
        if (startTime === null) startTime = now
        const durationMs = scaledSegmentDurationMs(next.duration_s, 1)
        const t = Math.min(1, (now - startTime) / durationMs)
        const ease = smoothstep(t)
        const { position, target } = interpolateKeyframes(current, next, ease)
        camera.position.set(position[0], position[1], position[2])
        if (controls?.target?.set) controls.target.set(target[0], target[1], target[2])
        controls?.update?.()
        if (t < 1) {
          rafRef.current = window.requestAnimationFrame(step)
          return
        }
        segment += 1
        startTime = now
        if (segment >= flythroughKeyframes.length - 1) {
          rafRef.current = null
          resolve()
        } else {
          rafRef.current = window.requestAnimationFrame(step)
        }
      }

      rafRef.current = window.requestAnimationFrame(step)
    })
  }

  async function recordFlythrough() {
    const canvas = containerRef.current?.querySelector('canvas') as HTMLCanvasElement | null
    if (!canvas?.captureStream || typeof MediaRecorder === 'undefined') {
      setFlythroughMessage('Browser recording is not available here; use Server MP4.')
      return
    }
    const mimeCandidates = [
      'video/mp4;codecs=h264',
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm',
    ]
    const mimeType = mimeCandidates.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? ''
    const extension = mimeType.includes('mp4') ? 'mp4' : 'webm'
    const stream = canvas.captureStream(30)
    const chunks: BlobPart[] = []
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    recorderRef.current = recorder
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = () => {
      downloadBlob(new Blob(chunks, { type: mimeType || 'video/webm' }), `flythrough_${reconstructionId}.${extension}`)
      stream.getTracks().forEach((track) => track.stop())
      if (recorderRef.current === recorder) recorderRef.current = null
      setRecording(false)
      setFlythroughMessage(`Downloaded ${extension.toUpperCase()} flythrough.`)
    }
    setRecording(true)
    setFlythroughMessage('Recording browser flythrough…')
    recorder.start()
    await previewFlythrough()
    if (recorderRef.current === recorder && recorder.state !== 'inactive') {
      recorder.stop()
    }
  }

  /** For viewer teardown: ends a preview or recording in progress. */
  const stopFlythrough = useCallback(() => {
    cleanupFlythroughRecording({ rafRef, recorderRef })
    setRecording(false)
  }, [])

  return {
    flythroughKeyframes, recording, flythroughMessage, setFlythroughMessage, flythroughStatus,
    renderVideo, captureCurrentKeyframe, previewFlythrough, recordFlythrough, stopFlythrough,
  }
}
