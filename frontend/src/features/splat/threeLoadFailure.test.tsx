// level: component; area: reconstruction-splat
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, waitFor } from '@testing-library/react'
import SplatCanvas from './SplatCanvas'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { useToast } from '../../shared/hooks/useToast'
import type { SplatViewerHandle } from './plyViewer'
import type { Annotation } from '../../types/api'

vi.mock('three', () => { throw new Error('chunk failed to load') })
vi.mock('./plyViewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./plyViewer')>()),
  mountPlyViewer: (_container: HTMLElement, _url: string, { onReady }: { onReady: (viewer: SplatViewerHandle) => void }) => {
    queueMicrotask(() => onReady({ threeScene: {} } as SplatViewerHandle))
    return () => {}
  },
}))

afterEach(() => { cleanup(); useToast.setState({ toasts: [] }); vi.unstubAllGlobals() })

it('reports a failed three.js load once for all four overlays', async () => {
  mockApi(() => jsonResponse({}))
  renderWithQuery(
    <SplatCanvas
      reconstructionId={8}
      coverageGaps={[{ x: 0, y: 0, z: 0, size: 1, level: 'thin' }]}
      showCoverageGaps
      semanticOverlay={{ points: [{ x: 0, y: 0, z: 0, label: 0 }] }}
      visibleSemanticClasses={new Set([0])}
      showSemanticOverlay
      activeTool="none"
      geoTransform={{
        scale: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], translation: [0, 0, 0],
        utm_zone: '17N', utm_origin: [500000, 4000000],
      }}
      annotations={[{ id: 1, label: 'Tank', color: '#ff0000', lat: 36, lon: -81, alt_m: 0 } as Annotation]}
      onAnnotationCreated={() => {}}
      measurePoints={[{ worldPos: { x: 0, y: 0, z: 0 }, gps: null }]}
      measureMode="measure-dist"
      onMeasurePoint={() => {}}
      onMeasureClose={() => {}}
      drawing={0}
      locateClick={null}
      presenting={false}
      onEnterPresentation={() => {}}
      onExitPresentation={() => {}}
    />,
  )
  await waitFor(() => expect(useToast.getState().toasts).not.toHaveLength(0))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(useToast.getState().toasts.map((toast) => [toast.type, toast.message])).toEqual([
    ['error', 'Could not load the 3D drawing library, so overlays are not shown. Reload the page to try again.'],
  ])
})
