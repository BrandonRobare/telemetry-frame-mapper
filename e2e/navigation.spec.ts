// level: e2e; area: frontend-shared
import { expect, type Locator, type Page } from '@playwright/test'
import { importCapture, panelButton, photosOn, placeButton, PLACES, selectTab, SURVEY, test, upload } from './fixtures'

const CONTROLS = '.fm-bar select, .fm-bar button, .fm-panel-switch button, .fm-back button'

/** Every navigation control is on screen, big enough and clear of the others. */
async function expectUsableLayout(page: Page, where: string) {
  const { width, scroll, squashed, bar, boxes } = await page.evaluate(selector => ({
    width: window.innerWidth,
    scroll: document.documentElement.scrollWidth,
    // A button narrower than its label draws over the one beside it.
    squashed: Array.from(document.querySelectorAll<HTMLElement>('main button'))
      .filter(el => el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === 'visible')
      .map(el => el.textContent?.trim()),
    bar: document.querySelector<HTMLElement>('.fm-bar')!.offsetHeight,
    boxes: Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(el => el.checkVisibility()).map(el => {
      const { left, right, top, bottom } = el.getBoundingClientRect()
      return { name: el.textContent?.trim().slice(0, 30), left, right, top, bottom }
    }),
  }), CONTROLS)
  expect(scroll, `${where}: sideways scroll`).toBeLessThanOrEqual(width)
  expect(bar, `${where}: height of the bar`).toBeLessThanOrEqual(56)
  expect.soft(squashed, `${where}: labels wider than their buttons`).toEqual([])
  for (const [i, a] of boxes.entries()) {
    expect(a.left >= 0 && a.right <= width, `${where}: off screen ${JSON.stringify(a)}`).toBe(true)
    expect(a.right - a.left >= 24 && a.bottom - a.top >= 24, `${where}: small ${JSON.stringify(a)}`).toBe(true)
    for (const b of boxes.slice(i + 1)) {
      const overlaps = a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1
      expect(overlaps, `${where}: ${a.name} overlaps ${b.name}`).toBe(false)
    }
  }
}

/** A window stays inside the page. */
async function expectInside(page: Page, popup: Locator) {
  const box = (await popup.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
}

test('reach every place, section and panel at four widths', async ({ page, app }) => {
  await importCapture(page, app)

  for (const width of [375, 768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    for (const [place, panels, headings] of PLACES) {
      for (const [i, heading] of headings.entries()) {
        await selectTab(page, place, panels[i])
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
        await expectUsableLayout(page, `${place} ${panels[i] ?? ''} at ${width}`)
      }
    }

    await selectTab(page, 'Projects')
    const search = page.getByRole('searchbox', { name: 'Search sessions' })
    await search.fill('nothing has this name')
    await expect(page.getByRole('heading', { name: /matches/ })).toBeVisible()
    await search.fill('Synthetic')
    await page.getByRole('main').getByRole('button', { name: new RegExp(`^${SURVEY}`) }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(SURVEY)

    await selectTab(page, 'Projects')
    await page.getByRole('button', { name: 'Select', exact: true }).click()
    await page.getByRole('checkbox', { name: new RegExp(SURVEY) }).check()
    await page.getByRole('button', { name: 'Change', exact: true }).click()
    await expectInside(page, page.getByRole('dialog', { name: SURVEY }))
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Done', exact: true }).click()
  }
})

async function press(page: Page, control: Locator) {
  // Tab until the control has focus, so it has to be in the keyboard order.
  for (let i = 0; i < 200; i++) {
    if (await control.evaluate(el => el === document.activeElement)) {
      await page.keyboard.press('Enter')
      return
    }
    await page.keyboard.press('Tab')
  }
  throw new Error(`Not reachable by keyboard: ${control}`)
}

test('reach every place, section and panel by keyboard', async ({ page, app }) => {
  await importCapture(page, app)
  // Narrow enough for the menu, which has to open, lead on and close without a mouse.
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 800 })
    for (const [place, panels, headings] of PLACES) {
      const button = page.locator('.fm-bar').getByRole('button', { name: place, exact: true })
      if (!await button.isVisible()) await press(page, page.getByRole('button', { name: 'Menu', exact: true }))
      await press(page, button)
      for (const [i, heading] of headings.entries()) {
        if (panels[i]) await press(page, panelButton(page, panels[i]))
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
      }
      await expect(page.locator('#fm-menu:popover-open')).toHaveCount(0)
    }
  }
})

test('the menu gives focus back after Import and closes in a wide window', async ({ page, app }) => {
  await importCapture(page, app)
  await page.setViewportSize({ width: 1024, height: 800 })
  const menu = page.getByRole('button', { name: 'Menu', exact: true })
  const open = page.locator('#fm-menu:popover-open')
  await press(page, menu)
  await press(page, await placeButton(page, 'Import'))
  await expect(page.getByRole('button', { name: 'Choose a folder' })).toBeFocused()
  await expect(open).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()

  await menu.click()
  await expect(open).toHaveCount(1)
  await page.setViewportSize({ width: 1400, height: 800 })
  await expect(open).toHaveCount(0)
  await expectUsableLayout(page, 'widened with the menu open')
})

test('look at a photo at full size and close it by keyboard', async ({ page, app }) => {
  await importCapture(page, app)
  await selectTab(page, 'Frames')
  await expect(page.getByText('A run will use 4 photos: every one marked usable.')).toBeVisible()

  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    const thumbnail = photosOn(page).and(page.getByLabel('frame_1.jpg'))
    await thumbnail.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByTestId('original')).toBeVisible()
    await expectInside(page, dialog)

    await page.keyboard.press('ArrowRight')
    await expect(dialog).not.toHaveAccessibleName('frame_1.jpg')
    // The grid's shortcuts stay quiet behind the dialog.
    await page.keyboard.press('a')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    // The photo looked at last is the selected one, and only that one.
    const selected = photosOn(page).and(page.locator('[aria-selected=true]'))
    await expect(selected).toHaveCount(1)
    await expect(selected).toBeFocused()
    await expect(selected).not.toHaveAccessibleName('frame_1.jpg')
  }
})

test('a session without GPS shows no empty map', async ({ page, app }) => {
  await upload(page, app, app.noGps, 'No GPS survey')

  for (const width of [375, 768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    await selectTab(page, 'View')
    await expect(page.getByText('No photo in this session has a location')).toBeVisible()
    await expect(page.locator('.leaflet-container')).toHaveCount(0)
    await expectUsableLayout(page, `View without GPS at ${width}`)
    await page.getByRole('button', { name: 'Open GPS Sync' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('GPS Sync')
  }
})

test('a low window can be read to its end', async ({ page, app }) => {
  const id = await importCapture(page, app)
  for (let i = 1; i <= 8; i++) {
    const reply = await page.request.post(`${app.origin}/sessions/${id}/flight-entries`, { data: { battery_id: `B${i}` } })
    expect(reply.ok()).toBe(true)
  }
  /** *target* can be brought into the window whole. */
  const reach = async (target: Locator, where: string) => {
    await target.scrollIntoViewIfNeeded()
    const box = (await target.boundingBox())!
    const { width, height } = page.viewportSize()!
    expect(box.y >= -1 && box.y + box.height <= height + 1 && box.x < width, `${where}: ${JSON.stringify(box)}`).toBe(true)
  }

  // 400% zoom, a phone held sideways, 200% zoom.
  for (const [width, height] of [[320, 256], [812, 375], [640, 360]]) {
    await page.setViewportSize({ width, height })
    for (const [place, panels, headings] of PLACES) {
      for (const [i, heading] of headings.entries()) {
        const where = `${place} ${panels[i]} at ${width} x ${height}`
        await page.evaluate(() => window.scrollTo(0, 0))
        await selectTab(page, place, panels[i])
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
        const { main, sideways } = await page.evaluate(() => ({
          main: document.querySelector('main')!.offsetHeight,
          sideways: document.documentElement.scrollWidth - window.innerWidth,
        }))
        expect(main, `${where}: height of the content`).toBeGreaterThanOrEqual(320)
        expect(sideways, `${where}: sideways scroll`).toBeLessThanOrEqual(0)
        // The wheel zooms over a map or scene, so some of the window has to scroll the page.
        const free = await page.evaluate(() => {
          const surface = document.querySelector('.leaflet-container, .fm-scene-canvas')
          const box = surface?.getBoundingClientRect()
          return box ? window.innerWidth - box.width : window.innerWidth
        })
        expect(free, `${where}: room to scroll by`).toBeGreaterThanOrEqual(24)
      }
    }
  }

  for (const [width, height] of [[812, 375], [640, 512], [320, 256]]) {
    await page.setViewportSize({ width, height })
    await selectTab(page, 'Frames')
    await reach(photosOn(page).last(), `the last photo at ${width} x ${height}`)
  }

  await page.setViewportSize({ width: 1280, height: 720 })
  await selectTab(page, 'Overview', 'Log')
  await expect(page.getByText('B8', { exact: true })).toBeVisible()
  await reach(page.getByRole('main').getByRole('row').last(), 'the last line of the log')
})
