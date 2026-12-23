// level: unit; area: reconstruction-splat
import { expect, it } from 'vitest'
import { PlyParser } from '@mkkellogg/gaussian-splats-3d'
import { Quaternion, Vector3, Vector4, type Line } from 'three'
import { createTeslaScene, type TeslaManifest } from './teslaScene'

// One-second output of tests/backend/test_tesla_scene.py::build_scene, in viewer coordinates.
function snapshot() {
  const fields = 'x y z nx ny nz f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3'
  const header = new TextEncoder().encode([
    'ply', 'format binary_little_endian 1.0', 'element vertex 4',
    ...fields.split(' ').map((name) => 'property float ' + name),
    'end_header', '',
  ].join('\n'))
  const identityInViewer = [Math.SQRT1_2, Math.SQRT1_2, 0, 0]
  const dc = 0.5 / 0.28209479177387814
  const rows = [
    [-1, -1, 1, 0, 0, 0, dc, dc, dc, 2, -2, -3, -4, ...identityInViewer],
    [-1, -1, 3, 0, 0, 0, -dc, dc, -dc, 2, -2, -3, -4, ...identityInViewer],
    [-1, -3, 1, 0, 0, 0, -dc, -dc, dc, 2, -2, -3, -4, ...identityInViewer],
    [1, -1, 1, 0, 0, 0, dc, -dc, -dc, 2, -2, -3, -4, 0.5, 0.5, -0.5, 0.5],
  ].flat()
  const bytes = new Uint8Array(header.length + 4 * rows.length)
  bytes.set(header)
  const view = new DataView(bytes.buffer, header.length)
  rows.forEach((value, index) => view.setFloat32(index * 4, value, true))
  return bytes.buffer
}

const manifest: TeslaManifest = {
  time_s: 1,
  count: 4,
  input_count: 5,
  bounds: [-1, -3, 1, 1, -1, 3],
  cameras: [0, 1, 2].map((time_s) => ({
    time_s, position: [-3.5 + time_s, -1, 0], forward: [1, 0, 0], up: [0, -1, 0],
  })),
  excluded_layers: ['mover'],
  missing_ground_atlas: true,
}

it('loads the colored, right-handed triad and wxyz yaw with the shipped PLY parser', () => {
  const buffer = PlyParser.parseToUncompressedSplatBuffer(snapshot())
  const dot = (index: number) => {
    const point = new Vector3()
    const color = new Vector4()
    buffer.getSplatCenter(index, point)
    buffer.getSplatColor(index, color)
    return { point, rgb: color.toArray().slice(0, 3).map((v) => Math.round(v / 255)) }
  }
  const [origin, green, blue, red] = [dot(0), dot(1), dot(2), dot(3)]
  expect([origin.rgb, red.rgb, green.rgb, blue.rgb]).toEqual([
    [1, 1, 1], [1, 0, 0], [0, 1, 0], [0, 0, 1],
  ])
  const axis = ({ point }: ReturnType<typeof dot>) => point.sub(origin.point).normalize()
  const [east, north, up] = [axis(red), axis(green), axis(blue)]
  expect(east.toArray()).toEqual([1, 0, 0])
  expect(north.toArray()).toEqual([0, 0, 1])
  expect(up.toArray()).toEqual([0, -1, 0])
  expect(east.clone().cross(north).dot(up)).toBe(1)
  const rotation = new Quaternion()
  buffer.getSplatScaleAndRotation(3, new Vector3(), rotation)
  expect(east.applyQuaternion(rotation).distanceTo(north)).toBeLessThan(1e-6)
})

it('shows the front camera and path in the existing PLY frame without a second rotation', () => {
  const review = createTeslaScene(manifest, 1.5)
  const [path, arrow] = review.overlay.children
  expect(Array.from((path as Line).geometry.attributes.position!.array)).toEqual([
    -3.5, -1, 0, -2.5, -1, 0, -1.5, -1, 0,
  ])
  expect(arrow!.position.toArray()).toEqual([-2.5, -1, 0])
  const direction = new Vector3(0, 1, 0).applyQuaternion(arrow!.quaternion)
  expect(direction.distanceTo(new Vector3(1, 0, 0))).toBeLessThan(1e-6)
  expect(review.front.initialCameraPosition).toEqual([-2.5, -1, 0])
  expect(review.front.initialCameraLookAt).toEqual([-1.5, -1, expect.closeTo(0)])
  expect(review.front.cameraUp).toEqual([0, -1, 0])
  review.dispose()
  expect(review.threeScene.children).toHaveLength(0)
})

it('interpolates between poses and tolerates only the recorded timestamp rounding', () => {
  const cameras = structuredClone(manifest.cameras)
  cameras[1]!.forward = [0, 0, 1]
  const review = createTeslaScene({ ...manifest, time_s: 0.5, cameras }, 1)
  const position = new Vector3(...review.front.initialCameraPosition)
  const direction = new Vector3(...review.front.initialCameraLookAt).sub(position)
  expect(position.toArray()).toEqual([-3, -1, 0])
  expect(direction.x).toBeCloseTo(Math.SQRT1_2)
  expect(direction.z).toBeCloseTo(Math.SQRT1_2)
  review.dispose()
  const end = createTeslaScene({ ...manifest, time_s: 2.00004 }, 1)
  expect(end.front.initialCameraPosition).toEqual([-1.5, -1, 0])
  end.dispose()
  expect(() => createTeslaScene({ ...manifest, time_s: 2.001 }, 1)).toThrow(/outside/)
  expect(() => createTeslaScene({ ...manifest, cameras: [] }, 1)).toThrow(/outside/)
})
