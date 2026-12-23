// level: e2e; area: packaging-release
import { expect, type Request } from '@playwright/test'
import { importCapture, reconstruct, selectTab, test } from './fixtures'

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

  // The project, search and tag controls must not squeeze the tabs.
  await page.request.patch(`${app.origin}/sessions/${sessionId}`, { data: { tags: ['roof'] } })
  await page.reload()
  await expect(page.getByLabel('Filter sessions by tag')).toBeVisible()
  for (const width of [768, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    const tabs = await page.locator('.fm-pipeline-nav > button').evaluateAll(buttons => buttons.map(b => {
      const box = b.getBoundingClientRect()
      const label = b.querySelector('span')!.getBoundingClientRect()
      return { left: box.left, right: box.right, fits: label.left >= box.left && label.right <= box.right }
    }))
    expect(tabs).toHaveLength(6)
    expect(tabs.every(tab => tab.fits && tab.left >= 0 && tab.right <= width), JSON.stringify({ width, tabs })).toBe(true)
  }

  // Playwright only clicks what a pointer can reach.
  await selectTab(page, 'Map')
  await page.getByRole('button', { name: 'Zoom out' }).click({ trial: true })
  await page.getByLabel('Basemap').click({ trial: true })

  // When the grid scrolls, cards must keep their full height so every control shows.
  await selectTab(page, 'Review')
  await page.setViewportSize({ width: 768, height: 480 })
  const cards = page.locator('.fm-review-grid > div')
  await expect(cards).toHaveCount(4)
  expect(await cards.evaluateAll(all => all.filter(card => card.scrollHeight > card.clientHeight).length)).toBe(0)
  await page.setViewportSize({ width: 1600, height: 1000 })
  const [flag] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PATCH' && /\/images\/\d+$/.test(r.url())),
    page.getByRole('button', { name: 'Flag: Good, click to cycle' }).first().click(),
  ])
  expect(flag.status()).toBe(200)
  expect(await flag.json()).toMatchObject({ flag: 'blurry' })
  await expect(page.getByRole('button', { name: 'Flag: Blurry, click to cycle' })).toBeVisible()

  await reconstruct(page)
  const [preview] = await Promise.all([
    page.waitForResponse(/\/splat\?lod=preview$/),
    selectTab(page, 'Splat Viewer'),
  ])
  expect(preview.status()).toBe(200)
  await expect(page.getByRole('button', { name: 'Add Keyframe' })).toBeVisible()

  await selectTab(page, 'Export')
  await page.getByRole('button', { name: 'Generate Share Link' }).click()
  const url = await page.getByText(/^http:.*\/view\/share\//).innerText()
  const viewer = await page.context().newPage()
  await viewer.goto(url)
  await expect(viewer.getByText('Telemetry Frame Mapper · Shared View')).toBeVisible()
  await expect(viewer.getByText('128', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: /Revoke share link/ }).click()
  await page.getByRole('button', { name: 'Revoke link' }).click()
  await expect(page.getByText(/Share link #\d+ revoked/)).toBeVisible()
  const [revoked] = await Promise.all([
    viewer.waitForResponse(/\/share\/token\//),
    viewer.reload(),
  ])
  expect(revoked.status()).toBe(410)
  await expect(viewer.getByText('410', { exact: true })).toBeVisible()
  await expect(viewer.getByText('Available Artifacts')).toBeHidden()
})
