import {
  ArrowHelper, Box3, BufferGeometry, Group, Line, LineBasicMaterial, Matrix4,
  PerspectiveCamera, Quaternion, Scene, Vector3, type Vector3Tuple,
} from 'three'
import type { PlyCamera, SplatViewerHandle } from './plyViewer'

interface CameraPose {
  time_s: number
  position: Vector3Tuple
  forward: Vector3Tuple
  up: Vector3Tuple
}

export interface TeslaManifest {
  time_s: number
  count: number
  input_count: number
  bounds: [number, number, number, number, number, number]
  cameras: CameraPose[]
  excluded_layers: string[]
  missing_ground_atlas: boolean
}

function orientation(pose: CameraPose) {
  const forward = new Vector3(...pose.forward)
  const up = new Vector3(...pose.up)
  return new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(new Vector3(), forward, up))
}

// Camera poses and PLY means are already in the same right-handed viewer frame.
function frontCamera({ cameras, time_s }: TeslaManifest) {
  const next = cameras.findIndex((pose) => pose.time_s >= time_s)
  const b = cameras[next < 0 ? cameras.length - 1 : next]
  const a = next > 0 ? cameras[next - 1] : b
  // The last drive timestamp may round down by half a ten-thousandth of a second.
  if (!a || !b || time_s < a.time_s || time_s > b.time_s + 0.00005) {
    throw new Error('Snapshot time is outside the front camera path.')
  }
  const fraction = a === b ? 0 : (time_s - a.time_s) / (b.time_s - a.time_s)
  const position = new Vector3(...a.position).lerp(new Vector3(...b.position), fraction)
  const rotation = orientation(a).slerp(orientation(b), fraction)
  const forward = new Vector3(0, 0, -1).applyQuaternion(rotation)
  const up = new Vector3(0, 1, 0).applyQuaternion(rotation)
  return { position, forward, up }
}

// GaussianSplats3D 0.4.7 needs two corrections for small, axis-aligned scenes.
// Keep both local to the inspection mesh.
export function prepareSnapshotMesh(mesh: SplatViewerHandle['splatMesh']) {
  // Use the longer of the two equivalent eigenvectors. The original is zero
  // for a horizontal major axis, which drops the splat in a head-on view.
  const { material } = mesh
  material.vertexShader = material.vertexShader.replace(
    'normalize(vec2(b, eigenValue1 - a))',
    'normalize(a > d ? vec2(eigenValue1 - d, b) : vec2(b, eigenValue1 - a))',
  )
  material.needsUpdate = true

  // The library also sets drawRange to the instance count. A single splat
  // still needs all six indices of its quad, even with fewer than six instances.
  mesh.onBeforeRender = (_renderer, _scene, _camera, geometry) => {
    if (geometry.index?.count === 6 && geometry.drawRange.count < 6) {
      geometry.setDrawRange(0, 6)
    }
  }
}

export function createTeslaScene(manifest: TeslaManifest, aspect: number) {
  const { position, forward, up } = frontCamera(manifest)
  const { bounds } = manifest
  const box = new Box3(new Vector3().fromArray(bounds), new Vector3().fromArray(bounds, 3))
  const points = manifest.cameras.map((pose) => new Vector3(...pose.position))
  for (const point of points) box.expandByPoint(point)
  const center = box.getCenter(new Vector3())
  const radius = Math.max(0.5, box.getSize(new Vector3()).length() / 2)
  // The shared viewer starts with a 50° vertical field of view.
  const halfAngle = Math.atan(Math.tan(25 * Math.PI / 180) * Math.min(1, aspect))
  const distance = 1.1 * radius / Math.sin(halfAngle)
  const eye = new Vector3(-0.7, -0.7, -1).setLength(distance).add(center)
  const overview: PlyCamera = {
    initialCameraPosition: eye.toArray(),
    initialCameraLookAt: center.toArray(),
    cameraUp: [0, -1, 0],
  }
  const front: PlyCamera = {
    initialCameraPosition: position.toArray(),
    initialCameraLookAt: position.clone().add(forward).toArray(),
    cameraUp: up.toArray(),
  }

  const threeScene = new Scene()
  const overlay = new Group()
  const path = new Line(
    new BufferGeometry().setFromPoints(points),
    new LineBasicMaterial({ color: 0x63e4ef, depthWrite: false }),
  )
  const length = Math.min(radius * 0.34, 3)
  const arrow = new ArrowHelper(forward, position, length, 0xffbe52, length * 0.36, length * 0.28)
  arrow.line.renderOrder = arrow.cone.renderOrder = 1
  overlay.add(path, arrow)
  threeScene.add(overlay)

  function setView(viewer: SplatViewerHandle, view: PlyCamera) {
    const { camera, controls } = viewer
    if (camera instanceof PerspectiveCamera) {
      camera.far = Math.max(camera.far, distance + 2 * radius)
      camera.updateProjectionMatrix()
    }
    camera.up.set(...view.cameraUp)
    camera.position.set(...view.initialCameraPosition)
    controls.target.set(...view.initialCameraLookAt)
    camera.lookAt(controls.target)
    controls.update()
  }

  function dispose() {
    overlay.removeFromParent()
    path.geometry.dispose()
    path.material.dispose()
    arrow.dispose()
  }
  return { threeScene, overlay, overview, front, setView, dispose }
}
