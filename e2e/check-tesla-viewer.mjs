// level: e2e; area: reconstruction-splat
// Run via python -m scripts.check_tesla_viewer. Each server uses a new synthetic snapshot.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium, expect } from '@playwright/test'

// Sample the composited WebGL image. Reading the canvas after presentation can return
// a cleared buffer, and exact GPU pixel values vary across Chromium builds.
async function landmarks(page) {
  const png = await page.locator('#viewer').screenshot()
  return page.evaluate(async (image) => {
    const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const { width, height } = bitmap
    const ctx = new OffscreenCanvas(width, height).getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    const { data } = ctx.getImageData(0, 0, width, height)
    const points = {}
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      let color
      if (r > 180 && g > 112 && b < 110) color = 'amber'
      else if (r > g + 35 && b > g + 35) color = 'magenta'
      else if (r > Math.max(g, b) + 35) color = 'red'
      else if (g > Math.max(r, b) + 35) color = 'green'
      else if (b > Math.max(r, g) + 35) color = 'blue'
      else if (Math.min(r, g, b) > 64 && Math.abs(r - b) < 10) color = 'white'
      else continue
      const point = points[color] ??= { x: 0, y: 0, pixels: 0 }
      point.x += (i / 4) % width
      point.y += Math.floor(i / 4 / width)
      point.pixels++
    }
    for (const point of Object.values(points)) {
      point.x /= point.pixels
      point.y /= point.pixels
    }
    return points
  }, png.toString('base64'))
}

async function visible(page, expected) {
  let points
  await expect.poll(async () => {
    points = await landmarks(page)
    return Object.keys(points).filter((color) => points[color].pixels >= 4).sort()
  }, { timeout: 10000 }).toEqual([...expected].sort())
  return points
}

async function check(browser, { port, time_s, receipt }) {
  const url = `http://127.0.0.1:${port}/`
  const page = await browser.newPage({ viewport: { width: 1060, height: 640 } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) => {
    if (route.request().url().startsWith(url)) return route.continue()
    errors.push('Unexpected request outside the local inspector')
    return route.abort()
  })
  const [response, script] = await Promise.all([
    page.waitForResponse(url + 'snapshot.ply'),
    page.waitForResponse(url + 'inspect.js'),
    page.goto(url),
  ])
  if (time_s === 0) {
    const build = createHash('sha256').update(await script.body()).digest('hex')
    console.log(`Synthetic scene · viewer SHA-256 ${build} · converter v${receipt.converter_version}`)
  }
  const bytes = await response.body()
  expect(response.status()).toBe(200)
  expect(bytes.length).toBe(receipt.size_bytes)
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(receipt.sha256)

  const colors = ['white', 'red']
  if (time_s >= 0.25) colors.push('blue')
  if (time_s >= 0.5 && time_s < 1.5) colors.push('green')
  expect(receipt.time_s).toBe(time_s)
  expect(receipt.input_count).toBe(5)
  expect(receipt.count).toBe(colors.length)
  expect(receipt.missing_ground_atlas).toBe(true)
  expect(receipt.excluded_layers).toEqual(['mover'])
  const path = page.getByRole('checkbox', { name: 'Camera path' })
  await expect(path).toBeEnabled()
  // Identical live tiles at these two instants keep the overview camera fixed.
  // The interpolated front camera should move right towards the red marker.
  let arrow
  if (time_s === 0.5 || time_s === 1) {
    arrow = (await visible(page, [...colors, 'amber'])).amber.x
  }
  await path.uncheck()
  const points = await visible(page, colors)
  expect(points.red.x).toBeGreaterThan(points.white.x)
  if (colors.includes('blue')) expect(points.blue.y).toBeLessThan(points.white.y)
  if (colors.includes('green')) expect(points.green.x).toBeLessThan(points.white.x)

  if (time_s === 1) {
    await path.check()
    await page.getByRole('button', { name: 'Front camera' }).click()
    await expect(path).not.toBeChecked()
    const front = await visible(page, ['white', 'red'])
    expect(front.white.x).toBeLessThan(front.red.x)
    expect(front.white.pixels).toBeGreaterThan(front.red.pixels)
    await page.getByRole('button', { name: 'Overview' }).click()
    await visible(page, [...colors, 'amber'])
    await page.setViewportSize({ width: 390, height: 765 })
    await page.reload()
    await visible(page, [...colors, 'amber'])
    await expect(page.locator('#viewer canvas')).toHaveCount(1)
    expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(390)
  }
  await page.close()
  expect(errors).toEqual([])
  console.log(`${time_s} s · ${colors.join(', ')} · ${bytes.length} verified bytes`)
  return arrow
}

const cases = JSON.parse(readFileSync(0, 'utf8'))
const browser = await chromium.launch({ args: ['--use-angle=swiftshader'] })
try {
  const arrows = []
  for (const sample of cases) {
    const arrow = await check(browser, sample)
    if (arrow !== undefined) arrows.push(arrow)
  }
  expect(arrows).toHaveLength(2)
  expect(arrows[1]).toBeGreaterThan(arrows[0])
} finally {
  await browser.close()
}
