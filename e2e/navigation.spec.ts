// level: e2e; area: frontend-shared
import { expect, type Locator, type Page } from '@playwright/test'
import { importCapture, selectTab, test, upload } from './fixtures'

// [main place or session section, the screens it holds, its h1 per screen]
const PLACES: [string, string[], string[]][] = [
  ['Overview', ['Summary', 'Log'], ['Overview', 'Session Log']],
  ['Frames', ['Review', 'GPS Sync'], ['Review', 'GPS Sync']],
  ['Reconstruct', [], ['Reconstruct']],
  ['View', ['Scene', 'Map', 'Side by side'], ['Splat Viewer', 'Map', 'Splat Viewer']],
  ['Export', [], ['Export']],
  ['Projects', ['Sessions', 'Compare'], ['Projects', 'Compare']],
  ['Plan', ['Mission', 'Checklist'], ['Plan', 'Field Checklist']],
  ['Activity', [], ['Jobs']],
  ['Settings', ['Preferences', 'Storage'], ['Settings', 'Storage']],
]

const CONTROLS = '.fm-top-nav button, .fm-session-header select, .fm-session-header button, ' +
  '.fm-section-nav button, .fm-panel-switch button'

/** Every navigation control is on screen, big enough and clear of the others. */
async function expectUsableLayout(page: Page, where: string) {
  const { width, scroll, squashed, boxes } = await page.evaluate(selector => ({
    width: window.innerWidth,
    scroll: document.documentElement.scrollWidth,
    // A button narrower than its label draws over the one beside it.
    squashed: Array.from(document.querySelectorAll<HTMLElement>('main button'))
      .filter(el => el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === 'visible')
      .map(el => el.textContent?.trim()),
    boxes: Array.from(document.querySelectorAll<HTMLElement>(selector), el => {
      const { left, right, top, bottom } = el.getBoundingClientRect()
      return { name: el.textContent?.trim().slice(0, 30), left, right, top, bottom }
    }),
  }), CONTROLS)
  expect(scroll, `${where}: sideways scroll`).toBeLessThanOrEqual(width)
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

/** A dropdown or result list stays inside the page. */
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

    await selectTab(page, 'Projects', 'Sessions')
    await page.getByLabel('Search all sessions').fill('Synthetic')
    await expectInside(page, page.getByRole('listbox', { name: 'Session search results' }))
    await page.getByRole('option', { name: /Synthetic survey/ }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')

    await selectTab(page, 'Projects')
    await page.getByText('Bulk', { exact: true }).click()
    await expectInside(page, page.locator('details > div').filter({ hasText: 'Selected sessions' }))
    await page.getByText('Bulk', { exact: true }).click()
    await page.getByRole('button', { name: 'Back to session' }).click()
    await expect(page.getByRole('navigation', { name: 'Session' })).toBeVisible()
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
  const main = page.getByRole('navigation', { name: 'Main' })
  const session = page.getByRole('navigation', { name: 'Session' })
  const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true })

  for (const [place, panels, headings] of PLACES) {
    const onMain = ['Projects', 'Plan', 'Activity', 'Settings'].includes(place)
    if (!onMain && !await session.isVisible()) {
      await press(page, page.getByRole('button', { name: 'Back to session' }))
    }
    await press(page, button(onMain ? main : session, place))
    for (const [i, heading] of headings.entries()) {
      if (panels[i]) await press(page, button(page.getByRole('group', { name: `${place} views` }), panels[i]))
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
    }
  }
})

test('enlarge a photo and close it by keyboard', async ({ page, app }) => {
  await importCapture(page, app)
  await selectTab(page, 'Frames', 'Review')
  await expect(page.getByText('A run will use 4 photos: every one marked usable.')).toBeVisible()

  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    const thumbnail = page.getByRole('button', { name: 'Enlarge frame_1.jpg' })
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
    await expect(thumbnail).toBeFocused()
    await expect(page.getByText(/selected for reconstruction/)).toBeHidden()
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
