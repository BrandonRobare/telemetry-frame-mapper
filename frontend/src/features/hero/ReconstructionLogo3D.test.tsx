// level: component; area: reconstruction-splat
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { Points, Scene } from 'three'
import ReconstructionLogo3D from './ReconstructionLogo3D'
import { generateReconstructionField } from '../../shared/pipeline/reconstructionField'

const drawn = vi.hoisted(() => ({ scene: undefined as unknown }))

// jsdom has no WebGL; keep the real geometry and capture the scene that would be drawn.
vi.mock('three', async (importOriginal) => ({
  ...(await importOriginal<typeof import('three')>()),
  WebGLRenderer: class {
    setPixelRatio() {}
    setSize() {}
    dispose() {}
    render(scene: unknown) { drawn.scene = scene }
  },
  PMREMGenerator: class {
    fromEquirectangular() { return { texture: { dispose() {} } } }
    dispose() {}
  },
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('moves every point onto its terrain target once the pipeline is complete', async () => {
  const gradient = { addColorStop() {} }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    fillRect() {},
  } as unknown as CanvasRenderingContext2D)
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })

  render(
    <ReconstructionLogo3D
      stageStates={{ import: 'done', review: 'done', align: 'done', train: 'done', view: 'done', export: 'done' }}
    />,
  )

  await waitFor(() => expect(drawn.scene).toBeTruthy())
  let cloud: Points | undefined
  ;(drawn.scene as Scene).traverse((object) => {
    if (object.type === 'Points') cloud = object as Points
  })
  const positions = cloud!.geometry.getAttribute('position').array
  const { target } = generateReconstructionField(positions.length / 3, 7)
  positions.forEach((value, i) => expect(value).toBeCloseTo(target[i]!, 5))
})
