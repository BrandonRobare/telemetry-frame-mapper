// level: e2e; area: reconstruction-splat
import { expect, type Locator, type Page } from '@playwright/test'
import { importCapture, reconstruct, selectTab, tabTo, test } from './fixtures'
import { expectLook } from './look'

async function press(page: Page, control: Locator) {
  await tabTo(page, control)
  await page.keyboard.press('Enter')
}

/** View with a finished scene, and what its panels are called. Where there is little room, each is
    behind a button. */
async function openView(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 })
  await selectTab(page, 'View')
  const narrow = width < 825
  const canvas = page.getByRole('application', { name: /3D scene of run/ })
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' })
  // 12 of its 128 splats, said once the scene can be moved.
  await expect(page.getByText('Preview: 9% of the scene')).toBeVisible()
  const says = page.getByRole('status', { name: 'Scene messages' })
  return {
    narrow, canvas, button, says,
    /** Opens a panel by keyboard, unless it is always open. */
    open: async (name: string | RegExp) => { if (narrow) await press(page, button(name)) },
    tool: async (name: string) => {
      if (narrow) await press(page, button('Tools'))
      await press(page, button(name))
      await expect(canvas).toBeFocused()
      await expect(says).toContainText('Clicks land on') // presses before that place nothing
    },
  }
}

for (const width of [375, 768, 1440]) {
  test(`one scene across the View panels, measured by keyboard, at ${width}`, async ({ page, app }, info) => {
    await importCapture(page, app)
    await reconstruct(page)
    await page.request.post(`${app.origin}/target-areas/`, {
      data: {
        name: 'The field between the old barn and the river, as it was before the second flight of the year',
        geom_geojson: JSON.stringify({ type: 'Polygon', coordinates: [[[-81, 40], [-80.999, 40], [-81, 40.001], [-81, 40]]] }),
      },
    })

    let downloads = 0
    page.on('request', request => {
      // The app reads the first lines of a scene file to know its size.
      if (/\/splat(\?|$)/.test(request.url()) && !request.headers().range) downloads++
    })
    // A session with a finished scene opens on it.
    const { narrow, canvas, button, says, open, tool } = await openView(page, width)
    const panel = (name: string) => selectTab(page, 'View', name)
    const map = page.locator('.leaflet-container')
    const picture = (name: string) => page.screenshot({ path: info.outputPath(`${name}-${width}.png`) })
    const look = (where: string) => expectLook(page, `${where} at ${width}`)
    await picture('scene')
    const fills = await canvas.evaluate(el => (el.clientWidth * el.clientHeight) / (innerWidth * innerHeight))
    expect(fills).toBeGreaterThan(narrow ? 0.85 : 0.9)

    await panel('Map')
    await expect(map).toBeVisible()
    await expect(canvas).toBeHidden()
    const dots = page.locator('.leaflet-photos-pane path')
    await expect(dots).toHaveCount(4)
    await look('The map, nothing chosen')
    // Every photo can be reached without a mouse, and choosing one keeps the map.
    const card = page.getByRole('region', { name: 'Photo' })
    for (const n of [1, 2, 3, 4]) {
      await press(page, button('Next photo'))
      await expect(card.getByRole('status')).toContainText(`${n} of 4`)
      await expect(dots).toHaveCount(5)
    }
    await expect(button('Next photo')).toHaveAttribute('aria-disabled', 'true')
    await expect(map).toBeVisible()
    await expect(canvas).toBeHidden()
    await look('The map with a photo')
    await picture('map')
    await press(page, button('Clear the choice'))
    await expect(dots).toHaveCount(4)
    await dots.first().click()
    await expect(card.getByRole('status')).toContainText('of 4')
    await open('Layers')
    await press(page, button('Footprints'))
    // More than the outline of the area.
    await expect.poll(() => page.locator('.leaflet-overlay-pane path').count()).toBeGreaterThan(1)
    // The list of areas is as wide as its panel, not as its longest name.
    const areas = page.getByRole('combobox', { name: 'Area' })
    const sticksOut = await areas.evaluate(el => el.getBoundingClientRect().right - el.closest('.fm-panel')!.getBoundingClientRect().right)
    expect(sticksOut).toBeLessThanOrEqual(0)
    await look('The layers of the map')

    await panel('Side by side')
    await expect(canvas).toBeVisible()
    await expect(map).toBeVisible()
    for (const part of [canvas, map]) {
      const box = (await part.boundingBox())!
      expect(box.width).toBeGreaterThan(50)
      expect(box.height).toBeGreaterThan(50)
    }
    await picture('side-by-side')
    // The canvas takes the panel's size, not the taller one it had as the only panel.
    const panelBox = (await page.locator('.fm-view-panel').first().boundingBox())!
    await expect.poll(async () => (await canvas.boundingBox())!.height).toBeLessThanOrEqual(panelBox.height)
    if (width < 768) {
      // Stacked, the section scrolls; pressing the canvas must leave it where it is.
      const view = page.locator('.fm-view-both')
      await view.evaluate(el => { el.scrollTop = 150 })
      const box = (await canvas.boundingBox())!
      await page.mouse.move(box.x + 20, box.y + box.height / 2)
      await page.mouse.down()
      await expect(canvas).toBeFocused()
      expect(await view.evaluate(el => el.scrollTop)).toBe(150)
      await page.mouse.up()
    }
    await panel('Scene')
    await expect(canvas).toBeVisible()
    await expect(map).toBeHidden()
    expect(downloads).toBe(1)

    const size = await canvas.locator('canvas').evaluate((el: HTMLCanvasElement) => [el.width, el.height])
    expect(Math.min(...size)).toBeGreaterThan(50)

    await tool('Annotate')
    await expect(says).toContainText('Press the scene where the note belongs.')
    await page.keyboard.press('Enter')
    await expect(page.getByPlaceholder('Label…')).toBeFocused()
    await look('Annotation form and message on the scene')
    await page.keyboard.press('Escape')
    await expect(canvas).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('crosshair')).toBeHidden()

    await tool('Distance')
    await expect(page.getByTestId('crosshair')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(says).toContainText('1 of 2 points')
    await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('Enter')
    await expect(says).toContainText(/Distance: [\d.]+ m horizontal/)
    await look('A distance on the scene')
    await picture('measured')

    await press(page, button('Save'))
    const saved = page.getByRole('list', { name: 'Measurements' }).getByRole('listitem')
    await expect(canvas).toBeFocused()
    await open('1 note')
    await expect(saved).toHaveCount(1)
    await expect(saved).toContainText(' m')
    await look('The notes on the scene')

    await page.reload()
    await expect(page.getByText('Preview: 9% of the scene')).toBeVisible()
    await open('1 note')
    await expect(saved).toHaveCount(1)
    await press(page, button('Show Distance in the scene'))
    await picture('saved')
    await press(page, button('Delete measurement Distance'))
    await press(page, page.getByRole('alertdialog').getByRole('button', { name: 'Delete measurement' }))
    await expect(saved).toHaveCount(0)
  })

  test(`the whole scene, an area and a flight by mouse at ${width}`, async ({ page, app }) => {
    await importCapture(page, app)
    await reconstruct(page)
    const { narrow, canvas, button, says } = await openView(page, width)
    const look = (where: string) => expectLook(page, `${where} at ${width}`)
    /** The panel of the run holds what the bar at the bottom has where there is room. */
    const run = async () => { if (narrow) await button(/^Preview|of the scene$|Full scene$/).click() }

    // The views of a flight stay while its panel is closed and while the whole scene is loaded.
    await run()
    await look('The run on the scene')
    await button('Flythrough').click()
    const flight = page.getByRole('region', { name: 'Flythrough' })
    await flight.getByRole('button', { name: 'Add this view' }).click()
    await expect(flight).toContainText('1 view')
    await look('A flight over the scene')
    await flight.getByRole('button', { name: 'Close Flythrough' }).click()
    await expect(flight).toBeHidden()

    await run()
    await button(/^Load all, [\d.]+ KB$/).click()
    await expect(page.getByText('Full scene').first()).toBeVisible()
    await expect(button(/^Load all/)).toHaveCount(0)
    await tabTo(page, button('Flythrough'))
    await page.keyboard.press('Enter')
    await expect(flight).toContainText('1 view')
    await page.keyboard.press('Escape')
    if (await flight.isVisible()) await flight.getByRole('button', { name: 'Close Flythrough' }).click()

    if (narrow) await button('Tools').click()
    await button('Area').click()
    await expect(says).toContainText('Clicks land on')
    const box = (await canvas.boundingBox())!
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    for (const [i, [dx, dy]] of [[0, 0], [24, 0], [0, 16]].entries()) {
      await page.mouse.click(x + dx, y + dy)
      await expect(says).toContainText(['1 of at least 3 corners', '2 of at least 3 corners', /m² horizontal, 3 corners/][i]!)
    }
    await button('Undo point').click()
    await expect(says).toContainText('2 of at least 3 corners')
    await expect(button('Finish')).toBeDisabled()
    await page.mouse.click(x, y + 16)
    await look('An area with three corners')
    await button('Finish').click()
    // The value stands above "Save", and is said once.
    await expect(says).toContainText(/Area: [\d.]+ m² horizontal/)
    await expect(page.getByText(/^[\d.]+ m²$/)).toHaveCount(1)
    const value = (await page.getByText(/^[\d.]+ m²$/).boundingBox())!
    const save = (await button('Save').boundingBox())!
    expect(value.y + value.height).toBeLessThanOrEqual(save.y)
    await look('An area to save')
    await button('Save').click()
    await expect(button('Save')).toBeHidden()
    if (narrow) await button('1 note').click()
    await expect(page.getByRole('list', { name: 'Measurements' }).getByRole('listitem')).toContainText('m²')
  })
}
