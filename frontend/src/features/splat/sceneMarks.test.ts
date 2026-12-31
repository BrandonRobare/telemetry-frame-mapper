// @vitest-environment jsdom
// level: unit; area: reconstruction-splat
import { Mesh, PerspectiveCamera, Points, Scene, Sprite, Vector3 } from 'three'
import type { Object3D, WebGLRenderer } from 'three'
import { Line2 } from 'three/examples/jsm/lines/Line2.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakePen } from '../../test/splatLibrary'
import { labelMark, measurementMark } from './sceneMarks'
import type { MeasurePoint } from './types'

let pen: ReturnType<typeof fakePen>
beforeEach(() => { pen = fakePen() })
afterEach(() => { vi.restoreAllMocks() })

/** Width and height on the screen, in pixels, of a sprite that ignores its distance. */
function onScreen(sprite: Sprite, distance: number, high: number) {
  const camera = new PerspectiveCamera(50, 1.5, 0.1, 1000)
  camera.position.set(0, 0, distance)
  camera.updateMatrixWorld()
  const renderer = { getSize: (size: { set(x: number, y: number): void }) => { size.set(high * 1.5, high); return size } }
  sprite.onBeforeRender(renderer as unknown as WebGLRenderer, new Scene(), camera, null!, null!, null!)
  // three.js draws it `scale` wide for each unit of distance.
  const [width, height] = [sprite.scale.x, sprite.scale.y].map((size, i) => {
    const edge = new Vector3(i === 0 ? size * distance : 0, i === 1 ? size * distance : 0, -distance)
    return edge.applyMatrix4(camera.projectionMatrix).getComponent(i) * (i === 0 ? high * 1.5 : high) / 2
  })
  return [Math.round(width!), Math.round(height!)]
}

it('keeps the size of a label at any distance and in any window', () => {
  const sprite = labelMark('Tank')
  const size = [4 * 7 + 18, 26]
  for (const [distance, high] of [[2, 900], [200, 900], [2, 320]] as const) {
    expect(onScreen(sprite, distance, high)).toEqual(size)
  }
})

it('puts the dot of a note on its place, and shortens a long text', () => {
  const words = 'The broken fence beside the gate on the north side'
  const sprite = labelMark(words, '#ff0000')
  expect(pen.fillText).toHaveBeenCalledWith(`${words.slice(0, 39)}…`, expect.anything(), expect.anything())
  const [width] = onScreen(sprite, 5, 900)
  expect(sprite.center.x * width!).toBeCloseTo(8, 0)
  expect(sprite.center.y).toBe(0.5)
})

const at = (x: number, y: number, z: number): MeasurePoint => ({ worldPos: { x, y, z }, gps: null })
const parts = (group: Object3D) => ({
  fills: group.children.filter((o) => o instanceof Mesh && !(o instanceof Line2)),
  lines: group.children.filter((o) => o instanceof Line2),
  dots: group.children.filter((o) => o instanceof Points),
  labels: group.children.filter((o) => o instanceof Sprite),
})

it('draws an area as a closed line with a dark edge, filled, with its label in the middle', () => {
  const { fills, lines, dots, labels } = parts(measurementMark([at(0, 1, 0), at(4, 1, 0), at(4, 1, 4), at(0, 1, 4)], true, '16 m²'))
  expect(fills).toHaveLength(1)
  expect(lines.map((line) => line.geometry.attributes.instanceStart!.count)).toEqual([4, 4])
  expect(lines[0]!.material.linewidth).toBeGreaterThan(lines[1]!.material.linewidth)
  expect(lines[0]!.renderOrder).toBeLessThan(lines[1]!.renderOrder)
  expect(dots[0]!.geometry.attributes.position!.count).toBe(4)
  expect(labels[0]!.position.toArray()).toEqual([2, 1, 2])
})

it('draws a distance as an open line with its label below the middle', () => {
  const { fills, lines, labels } = parts(measurementMark([at(0, 0, 0), at(4, 0, 2)], false, '4.5 m'))
  expect(fills).toEqual([])
  expect(lines.map((line) => line.geometry.attributes.instanceStart!.count)).toEqual([1, 1])
  expect(labels[0]!.position.toArray()).toEqual([2, 0, 1])
  expect(labels[0]!.center.y).toBeGreaterThan(1)
})

it('draws the first corner alone as a dot', () => {
  const { lines, dots, labels } = parts(measurementMark([at(1, 2, 3)], true, ''))
  expect([lines, dots, labels].map((found) => found.length)).toEqual([0, 1, 0])
})
