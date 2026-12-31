// level: e2e; area: packaging-release
import { expect, type Request } from '@playwright/test'
import { importCapture, reconstruct, selectTab, test, photosOn } from './fixtures'
import { expectLook } from './look'

test('import a capture, review a frame, reconstruct, share and revoke', async ({ page, app }) => {
  // A cold start stays on this host until a map opens.
  const offHost: string[] = []
  const record = (request: Request) => {
    const url = new URL(request.url())
    if (url.protocol.startsWith('http') && url.origin !== app.origin) offHost.push(url.href)
  }
  page.on('request', record)
  await page.goto(app.origin, { waitUntil: 'networkidle' })
  await page.evaluate(() => document.fonts.ready)
  expect(offHost).toEqual([])
  page.off('request', record)

  const sessionId = await importCapture(page, app)

  // The bar's five places fit at every width.
  await page.request.patch(`${app.origin}/sessions/${sessionId}`, { data: { tags: ['roof'] } })
  await page.reload()
  await selectTab(page, 'Projects')
  await expect(page.getByRole('main').getByLabel('Tag', { exact: true })).toBeVisible()
  await selectTab(page, 'View')
  for (const width of [768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    const tabs = await page.locator('.fm-places > button').evaluateAll(buttons => buttons.map(b => {
      const box = b.getBoundingClientRect()
      return { left: box.left, right: box.right, fits: b.scrollWidth <= b.clientWidth }
    }))
    expect(tabs).toHaveLength(5)
    expect(tabs.every(tab => tab.fits && tab.left >= 0 && tab.right <= width), JSON.stringify({ width, tabs })).toBe(true)
  }

  // Playwright only clicks what a pointer can reach.
  await selectTab(page, 'View', 'Map')
  await page.getByRole('button', { name: 'Zoom out' }).click({ trial: true })
  await page.getByLabel('Basemap').click({ trial: true })

  // When the grid scrolls, photos must keep their full height.
  await selectTab(page, 'Frames')
  await page.setViewportSize({ width: 768, height: 480 })
  const cards = photosOn(page)
  await expect(cards).toHaveCount(4)
  expect(await cards.evaluateAll(all => all.filter(card => card.scrollHeight > card.clientHeight).length)).toBe(0)
  await page.setViewportSize({ width: 1600, height: 1000 })
  const [flag] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/images/bulk')),
    page.getByRole('combobox', { name: 'Flag' }).selectOption('Blurry'),
  ])
  expect(flag.status()).toBe(200)
  expect(await flag.json()).toEqual({ updated: 1 })
  await expect(page.getByRole('button', { name: 'Blurry 1' })).toBeVisible()

  await reconstruct(page)
  const [preview] = await Promise.all([
    page.waitForResponse(/\/splat\?lod=preview$/),
    selectTab(page, 'View', 'Scene'),
  ])
  expect(preview.status()).toBe(200)
  await expect(page.getByText('Preview: 9% of the scene')).toBeVisible()

  await selectTab(page, 'Export')
  await page.getByRole('button', { name: 'Create link' }).click()
  const url = await page.getByText(/^http:.*\/view\/share\//).innerText()
  const viewer = await page.context().newPage()
  await viewer.goto(url)
  await expect(viewer.getByRole('heading', { level: 1 })).toHaveText(await page.getByLabel('Session', { exact: true }).locator('option:checked').innerText())
  await expect(viewer.getByText('Preview: 9% of the scene')).toBeVisible()
  await viewer.getByRole('button', { name: 'About this scene' }).click()
  await expect(viewer.getByText('128', { exact: true })).toBeVisible()
  await expectLook(viewer, 'a shared page')
  await viewer.setViewportSize({ width: 390, height: 844 })
  await expectLook(viewer, 'a shared page on a phone')
  await viewer.getByRole('button', { name: 'Download' }).click()
  const [scene] = await Promise.all([
    viewer.waitForEvent('download'), viewer.getByRole('link', { name: '3D scene (PLY)' }).click(),
  ])
  expect(scene.suggestedFilename()).toMatch(/\.ply$/)

  await page.getByRole('button', { name: /^Revoke link \d/ }).click()
  await page.getByRole('button', { name: 'Revoke link', exact: true }).click()
  await expect(page.getByText(/^Link \d+ revoked/)).toBeVisible()
  const [revoked] = await Promise.all([
    viewer.waitForResponse(/\/share\/token\//),
    viewer.reload(),
  ])
  expect(revoked.status()).toBe(410)
  await expect(viewer.getByText(/^This link was taken back/)).toBeVisible()
  await expect(viewer.getByRole('button', { name: 'Download' })).toBeHidden()
})
