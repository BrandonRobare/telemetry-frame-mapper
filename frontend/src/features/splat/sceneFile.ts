import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiUrl } from '../../shared/api/client'
import { formatBytes } from '../storage/formatBytes'
import { loadFullScene } from './plyViewer'
import type { SplatViewerHandle } from './plyViewer'

export const sceneFileUrl = (runId: number, lod: 'preview' | 'full') =>
  apiUrl(`/reconstruction/${runId}/splat?lod=${lod}`)

/** How many splats a scene file holds and how large it is, from the text it starts with.
    Every field of a splat is a number of 4 bytes, see backend/services/ply_io.py. */
export async function readSceneFile(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { headers: { Range: 'bytes=0-4095' }, credentials: 'include', signal })
  if (!response.ok || !response.body) throw new Error(`Scene file: ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('latin1') // one character for each byte
  const last = 'end_header\n'
  let text = ''
  while (!text.includes(last) && text.length < 65_536) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  // A server that ignores the range sends the whole file, which nobody asked for.
  void reader.cancel().catch(() => {})
  const start = text.indexOf(last) + last.length
  const splats = Number(/^element vertex (\d+)\s*$/m.exec(text)?.[1])
  if (start < last.length || !splats) throw new Error('This is not a scene file.')
  const fields = text.slice(0, start).match(/^property /gm)?.length ?? 0
  return { splats, bytes: start + splats * fields * 4 }
}

/** What a view holds of the scene. A part of it never rounds to nothing or to all. */
export function shareText(shown: number, all: number): string {
  if (shown >= all) return 'Full scene'
  return `Preview: ${Math.min(99, Math.max(1, Math.round((shown / all) * 100)))}% of the scene`
}

/** What of the scene the view shows, and the way to all of it, by the addresses of both files. For one
    scene: another needs a new key. */
export function useSceneFile(
  { preview, full }: { preview: string | null; full: string | null }, viewerRef: RefObject<SplatViewerHandle | null>, ready: boolean,
) {
  const { data: files } = useQuery({
    queryKey: ['scene-files', preview, full],
    queryFn: async ({ signal }) => {
      const [some, all] = await Promise.all([readSceneFile(preview!, signal), readSceneFile(full!, signal)])
      return { some, all }
    },
    enabled: ready && !!preview && !!full, // the scene itself comes first
    staleTime: Infinity,
  })
  const [state, setState] = useState<'preview' | 'loading' | 'full' | 'failed'>('preview')
  const [percent, setPercent] = useState<number | undefined>(0)
  const job = useRef<ReturnType<typeof loadFullScene> | null>(null)
  useEffect(() => () => { job.current?.cancel() }, [])

  function load() {
    const viewer = viewerRef.current
    if (!viewer || !full || job.current) return
    const mine = loadFullScene(viewer, full, setPercent)
    const end = (next: typeof state) => () => {
      if (job.current !== mine) return
      job.current = null
      setState(next)
    }
    job.current = mine
    setPercent(0)
    setState('loading')
    mine.done.then(end('full'), end('failed'))
  }

  function cancel() {
    if (!job.current?.cancel()) return
    job.current = null
    setState('preview')
  }

  const share = files ? shareText(files.some.splats, files.all.splats) : 'Preview of the scene'
  const whole = share === 'Full scene'
  return {
    text: !ready ? null : state === 'full' ? 'Full scene' : share,
    /** Of the full scene, while it can still be loaded. */
    size: files && !whole && state !== 'full' ? formatBytes(files.all.bytes) : null,
    /** undefined: the server did not say how much there is. null: nothing is loading. */
    percent: state === 'loading' ? percent : null,
    failed: state === 'failed',
    load,
    cancel,
  }
}

export type SceneFile = ReturnType<typeof useSceneFile>
