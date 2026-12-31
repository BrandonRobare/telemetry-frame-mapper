/* What is drawn on a scene: yellow with a dark edge, and dark labels. All of it keeps its size on
   the screen, however far the camera is. Loaded with three.js, see sceneLayers.ts. */
import {
  BufferGeometry, CanvasTexture, DoubleSide, Group, Mesh, MeshBasicMaterial, Points, PointsMaterial,
  ShapeUtils, Sprite, SpriteMaterial, SRGBColorSpace, Vector2, Vector3,
} from 'three'
import { Line2 } from 'three/examples/jsm/lines/Line2.js'
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { MARK, MARK_LINE, PLAIN_MARK } from '../../shared/marks'
import type { MeasurePoint } from './types'

const HEIGHT = 26
const PAD = 9
const DOT = 8 // from the middle to the outside of the ring
const LONGEST = 40 // letters

const pen = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!
const font = () => `600 14px ${getComputedStyle(document.body).fontFamily}`

function texture(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas')
  const sharp = Math.max(2, window.devicePixelRatio)
  canvas.width = width * sharp
  canvas.height = height * sharp
  const ctx = pen(canvas)
  ctx.scale(sharp, sharp)
  draw(ctx)
  const made = new CanvasTexture(canvas)
  made.colorSpace = SRGBColorSpace
  return made
}

function drawDot(ctx: CanvasRenderingContext2D, colour: string, middle: number, radius: number) {
  ctx.beginPath()
  ctx.arc(radius, middle, radius - 1.5, 0, Math.PI * 2)
  ctx.fillStyle = colour
  ctx.fill()
  ctx.lineWidth = 3
  ctx.strokeStyle = MARK_LINE
  ctx.stroke()
}

/** A dark label. With a colour, a dot of it stands on the point and the label beside it. */
export function labelMark(words: string, dot?: string): Sprite {
  const text = words.length > LONGEST ? `${words.slice(0, LONGEST - 1)}…` : words
  const ruler = pen(document.createElement('canvas'))
  ruler.font = font()
  const box = Math.ceil(ruler.measureText(text).width) + 2 * PAD
  const left = dot ? 2 * DOT + 5 : 0
  const width = left + box
  const map = texture(width, HEIGHT, (ctx) => {
    ctx.fillStyle = MARK_LINE
    ctx.beginPath()
    ctx.roundRect(left, 0, box, HEIGHT, 4)
    ctx.fill()
    ctx.fillStyle = PLAIN_MARK
    ctx.font = font()
    ctx.textBaseline = 'middle'
    ctx.fillText(text, left + PAD, HEIGHT / 2 + 1)
    if (dot) drawDot(ctx, dot, HEIGHT / 2, DOT)
  })
  const sprite = new Sprite(new SpriteMaterial({ map, depthTest: false, sizeAttenuation: false }))
  if (dot) sprite.center.set(DOT / width, 0.5)
  sprite.renderOrder = 4
  sprite.frustumCulled = false
  const window = new Vector2()
  // Before each picture, so that it also holds after the window or the camera has changed.
  sprite.onBeforeRender = (renderer, _scene, { projectionMatrix }) => {
    const pixel = 2 / (projectionMatrix.elements[5]! * renderer.getSize(window).y)
    sprite.scale.set(width * pixel, HEIGHT * pixel, 1)
    sprite.updateMatrixWorld()
  }
  return sprite
}

/** The line or outline of a measurement, a dot on each corner, and its label. */
export function measurementMark(points: MeasurePoint[], closed: boolean, label: string): Group {
  const group = new Group()
  const corners = points.map(({ worldPos: { x, y, z } }) => new Vector3(x, y, z))
  const ring = closed && corners.length >= 3

  if (ring) {
    // Triangulate on the ground (lon/lat, or scene XZ without a geo-transform), then place the
    // corners where they were clicked.
    const origin = points[0]?.gps
    const plan = points.map(({ gps, worldPos }) => gps && origin
      ? new Vector2(gps.lon - origin.lon, gps.lat - origin.lat)
      : new Vector2(worldPos.x, worldPos.z))
    const fill = new BufferGeometry().setFromPoints(corners)
    fill.setIndex(ShapeUtils.triangulateShape(plan, []).flat())
    group.add(new Mesh(fill, new MeshBasicMaterial({
      color: MARK, transparent: true, opacity: 0.18, side: DoubleSide, depthWrite: false,
    })))
  }

  if (corners.length >= 2) {
    const path = ring ? [...corners, corners[0]!] : corners
    // A plain line is one pixel wide in WebGL, whatever is asked for.
    for (const [i, [color, linewidth]] of ([[MARK_LINE, 6], [MARK, 3]] as const).entries()) {
      const line = new Line2(
        new LineGeometry().setFromPoints(path),
        new LineMaterial({ color, linewidth, depthTest: false, transparent: true }),
      )
      line.renderOrder = i + 1
      group.add(line)
    }
  }

  // On each corner, so the first click shows before there is a line.
  const dots = new Points(new BufferGeometry().setFromPoints(corners), new PointsMaterial({
    map: texture(12, 12, (ctx) => drawDot(ctx, MARK, 6, 6)),
    size: 12, sizeAttenuation: false, transparent: true, depthTest: false,
  }))
  dots.renderOrder = 3
  group.add(dots)

  if (label) {
    const sprite = labelMark(label)
    for (const corner of corners) sprite.position.add(corner)
    sprite.position.divideScalar(corners.length)
    // Below a line, which it would cover.
    if (!ring) sprite.center.set(0.5, 1.7)
    group.add(sprite)
  }
  return group
}
