// level: e2e; area: reconstruction-splat
import { expect, type Locator, type Page } from '@playwright/test'
import { importCapture, reconstruct, selectTab, test } from './fixtures'

/** Tabs until *control* has focus, so it has to be in the keyboard order, then presses Enter. */
async function press(page: Page, control: Locator) {
  await expect(control).toBeEnabled()
  for (let i = 0; i < 200; i++) {
    if (await control.evaluate(el => el === document.activeElement)) {
      await page.keyboard.press('Enter')
      return
    }
    await page.keyboard.press('Tab')
  }
  throw new Error(`Not reachable by keyboard: ${control}`)
}

for (const width of [375, 1280]) {
  test(`one scene across the View panels, measured by keyboard, at ${width}`, async ({ page, app }, info) => {
    await importCapture(page, app)
    await reconstruct(page)
    await page.setViewportSize({ width, height: 800 })

    let downloads = 0
    page.on('request', request => { if (/\/splat(\?|$)/.test(request.url())) downloads++ })
    const panel = (name: string) => selectTab(page, 'View', name)
    const canvas = page.getByRole('application', { name: /3D scene of run/ })
    const map = page.locator('.leaflet-container')
    const loaded = page.getByRole('button', { name: 'Add Keyframe' })
    const picture = (name: string) => page.screenshot({ path: info.outputPath(`${name}-${width}.png`) })

    // A session with a finished scene opens on it.
    await selectTab(page, 'View')
    await expect(loaded).toBeVisible()
    await picture('scene')
    await panel('Map')
    await expect(map).toBeVisible()
    await expect(canvas).toBeHidden()
    await expect(page.locator('.leaflet-overlay-pane path.leaflet-interactive')).toHaveCount(4)
    await picture('map')
    await panel('Side by side')
    await expect(canvas).toBeVisible()
    await expect(map).toBeVisible()
    for (const part of [canvas, map]) {
      const box = (await part.boundingBox())!
      expect(box.width).toBeGreaterThan(50)
      expect(box.height).toBeGreaterThan(50)
    }
    await picture('side-by-side')
    await panel('Scene')
    await expect(canvas).toBeVisible()
    await expect(map).toBeHidden()
    expect(downloads).toBe(1)

    const size = await canvas.locator('canvas').evaluate((el: HTMLCanvasElement) => [el.width, el.height])
    expect(Math.min(...size)).toBeGreaterThan(50)

    await press(page, page.getByRole('button', { name: /Distance/ }))
    await expect(page.getByText(/Clicks land on/)).toBeVisible()
    await canvas.focus()
    await expect(page.getByTestId('crosshair')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status', { name: 'Scene messages' })).toContainText('Point placed')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('status', { name: 'Scene messages' })).toContainText('Distance:')
    await picture('measured')

    await press(page, page.getByRole('button', { name: 'Save', exact: true }))
    const saved = page.getByRole('list', { name: 'Measurements' }).getByRole('listitem')
    await expect(saved).toHaveCount(1)
    await expect(saved).toContainText(' m')

    await page.reload()
    await expect(loaded).toBeVisible()
    await expect(saved).toHaveCount(1)
    await press(page, page.getByRole('button', { name: 'Show Distance in the scene' }))
    await picture('saved')
    await press(page, page.getByRole('button', { name: 'Delete measurement Distance' }))
    await press(page, page.getByRole('alertdialog').getByRole('button', { name: 'Delete measurement' }))
    await expect(saved).toHaveCount(0)
  })
}
