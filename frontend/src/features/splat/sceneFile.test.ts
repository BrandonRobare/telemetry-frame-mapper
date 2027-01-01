// @vitest-environment jsdom
// level: unit; area: reconstruction-splat
import { createElement, type ReactNode } from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { FakeViewer, sceneFile } from '../../test/splatLibrary'
import type { SplatViewerHandle } from './plyViewer'
import { readSceneFile, shareText, useSceneFile } from './sceneFile'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const answer = (respond: (url: string) => Response) => {
  const asked = vi.fn((url: string, init?: RequestInit) => { void init; return Promise.resolve(respond(url)) })
  vi.stubGlobal('fetch', asked)
  return asked
}

it('reads splats and size from the start of a file, and asks for no more than that', async () => {
  const head = 'ply\nformat binary_little_endian 1.0\ncomment property of nobody\nelement vertex 3\n' +
    'property float x\nproperty float y\nend_header\n'
  const asked = answer(() => new Response(`${head}${'\u00ff'.repeat(40)}`, { status: 206 }))
  expect(await readSceneFile('/a')).toEqual({ splats: 3, bytes: head.length + 3 * 2 * 4 })
  expect(new Headers(asked.mock.calls[0]![1]!.headers).get('Range')).toBe('bytes=0-4095')
})

it('stops reading a server that sends the whole file', async () => {
  let sent = 0
  const stopped = vi.fn()
  const endless = new ReadableStream<Uint8Array>({
    async start(controller) { controller.enqueue(new Uint8Array(await sceneFile(9).arrayBuffer())) },
    pull(controller) { sent += 1; controller.enqueue(new Uint8Array(1000)) },
    cancel: stopped,
  })
  answer(() => new Response(endless))
  expect((await readSceneFile('/a')).splats).toBe(9)
  await waitFor(() => expect(stopped).toHaveBeenCalled())
  expect(sent).toBeLessThan(5)
})

it.each([
  ['a refusal', () => new Response('{}', { status: 404 })],
  ['another kind of file', () => new Response('PK\u0003\u0004 not a scene')],
  ['a file cut off in its first lines', () => new Response('ply\nelement vertex 3\nproperty float x\n')],
  ['an empty scene', () => sceneFile(0)],
])('gives no numbers for %s', async (_case, respond) => {
  answer(respond)
  await expect(readSceneFile('/a')).rejects.toThrow()
})

it.each([
  [2824, 28243, 'Preview: 10% of the scene'],
  [1, 1_000_000, 'Preview: 1% of the scene'],
  [999, 1000, 'Preview: 99% of the scene'],
  [50, 50, 'Full scene'],
])('says what %i of %i splats are', (shown, all, text) => {
  expect(shareText(shown, all)).toBe(text)
})

async function open(respond: (url: string) => Response = (url) => sceneFile(url.endsWith('preview') ? 100_000 : 1_000_000)) {
  answer(respond)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
  const viewer = new FakeViewer({ rootElement: document.createElement('div') })
  const ref = { current: viewer as unknown as SplatViewerHandle }
  const hook = renderHook(({ ready }) => useSceneFile({ preview: '/reconstruction/8/splat?lod=preview', full: '/reconstruction/8/splat?lod=full' }, ref, ready), { wrapper, initialProps: { ready: false } })
  expect(hook.result.current.text).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  hook.rerender({ ready: true })
  return { ...hook, viewer, shown: () => viewer.splatMesh.scenes.map((scene) => scene.splatBuffer.of) }
}

it('loads the full scene when asked, and only then', async () => {
  const { result, viewer, shown } = await open()
  expect(result.current.text).toBe('Preview of the scene')
  await waitFor(() => expect(result.current).toMatchObject({ text: 'Preview: 10% of the scene', size: '64.9 MB', percent: null }))
  expect(viewer.download).toBeNull()

  act(() => { result.current.load(); result.current.load() })
  await waitFor(() => expect(viewer.download?.url).toBe('/reconstruction/8/splat?lod=full'))
  act(() => viewer.download!.progress(45.2))
  expect(result.current).toMatchObject({ percent: 45.2, text: 'Preview: 10% of the scene' })
  expect(shown()).toEqual(['preview'])
  act(() => viewer.download!.finish())
  await waitFor(() => expect(result.current).toMatchObject({ text: 'Full scene', size: null, percent: null, failed: false }))
  expect(shown()).toEqual(['full'])
  expect(viewer.addSplatBuffers).toHaveBeenCalledExactlyOnceWith([{ of: 'full' }], [], true, false, false, true)
})

it('keeps the preview when loading is cancelled, and can start again', async () => {
  const { result, viewer, shown } = await open()
  act(() => result.current.load())
  await waitFor(() => expect(viewer.download).toBeTruthy())
  const first = viewer.download!
  act(() => result.current.cancel())
  expect(result.current).toMatchObject({ percent: null, failed: false })
  expect(first.abort).toHaveBeenCalledOnce()
  await act(async () => first.progress(80))
  expect(result.current.percent).toBeNull()
  expect(shown()).toEqual(['preview'])

  act(() => result.current.load())
  await waitFor(() => expect(viewer.download).not.toBe(first))
  act(() => viewer.download!.finish())
  await waitFor(() => expect(result.current.text).toBe('Full scene'))
})

it.each(['downloading', 'building'])('keeps the preview and says so when %s fails', async (stage) => {
  const { result, viewer, shown } = await open()
  if (stage === 'building') {
    const build = viewer.addSplatBuffersToMesh
    viewer.addSplatBuffersToMesh = vi.fn(build).mockImplementationOnce(() => {
      viewer.splatMesh.scenes = []
      throw new RangeError('Array buffer allocation failed')
    })
  }
  act(() => result.current.load())
  await waitFor(() => expect(viewer.download).toBeTruthy())
  act(() => viewer.download![stage === 'building' ? 'finish' : 'fail']())
  await waitFor(() => expect(result.current.failed).toBe(true))
  expect(result.current).toMatchObject({ text: 'Preview: 10% of the scene', size: '64.9 MB', percent: null })
  expect(shown()).toEqual(['preview'])
})

it('stops a download when the scene is left', async () => {
  const { result, viewer, unmount } = await open()
  act(() => result.current.load())
  await waitFor(() => expect(viewer.download).toBeTruthy())
  unmount()
  expect(viewer.download!.abort).toHaveBeenCalledOnce()
  expect(viewer.addSplatBuffers).not.toHaveBeenCalled()
})

it('claims no share and offers nothing when the full file cannot be read', async () => {
  const { result } = await open((url) => url.endsWith('preview') ? sceneFile(5) : new Response('{}', { status: 404 }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(result.current).toMatchObject({ text: 'Preview of the scene', size: null })
})

it('has nothing left to load when the preview is the whole scene', async () => {
  const { result } = await open(() => sceneFile(5))
  await waitFor(() => expect(result.current).toMatchObject({ text: 'Full scene', size: null }))
})
