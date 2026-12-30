// level: e2e; area: frontend-shared
import { expect, type Page } from '@playwright/test'
import { importCapture, reconstruct, selectTab, SURVEY, test } from './fixtures'

/** The part of the window that pictures fill. */
const share = (page: Page) => page.evaluate(() => {
  const area = Array.from(document.querySelectorAll('main img'), picture => {
    const { left, right, top, bottom } = picture.getBoundingClientRect()
    const width = Math.min(right, innerWidth) - Math.max(left, 0)
    return Math.max(width, 0) * Math.max(Math.min(bottom, innerHeight) - Math.max(top, 0), 0)
  }).reduce((sum, one) => sum + one, 0)
  return area / (innerWidth * innerHeight)
})

test('Overview and Projects are mostly pictures, and only those near the window are fetched', async ({ page, app }) => {
  await importCapture(page, app)

  // 60 sessions, each with an address of its own for the same picture.
  await page.route(/\/(sessions|projects\/\d+\/sessions)\/?$/, async route => {
    const [session] = await (await route.fetch()).json()
    await route.fulfill({
      json: Array.from({ length: 60 }, (_, i) => ({
        ...session, id: session.id + i, name: `${SURVEY} ${i}`, picture: `${session.picture}?n=${i}`,
      })),
    })
  })
  const fetched = new Set<string>()
  page.on('request', request => { if (/[?&]n=\d+$/.test(request.url())) fetched.add(request.url()) })

  await page.setViewportSize({ width: 1440, height: 900 })
  await selectTab(page, 'Overview')
  await page.reload({ waitUntil: 'networkidle' })
  expect(fetched.size, 'pictures of the closed menu').toBe(0)
  expect(await share(page), 'Overview').toBeGreaterThanOrEqual(0.5)

  await selectTab(page, 'Projects')
  const cards = page.getByRole('main').getByRole('listitem')
  await expect(cards).toHaveCount(60)
  await page.waitForLoadState('networkidle')
  expect(await share(page), 'Projects').toBeGreaterThanOrEqual(0.5)
  expect(fetched.size).toBeGreaterThan(5)
  expect(fetched.size).toBeLessThan(40)

  await cards.last().scrollIntoViewIfNeeded()
  await expect.poll(() => cards.last().locator('img').evaluate(picture => (picture as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
})

test('a new scene shows its picture on every screen without a reload', async ({ page, app }) => {
  await importCapture(page, app)
  await selectTab(page, 'Projects')
  const picture = (name: string) => page.getByRole('main').locator(`img[src="${name}"]`)
  await expect(page.getByRole('main').getByRole('listitem')).toHaveCount(1)
  await expect(picture('/reconstruction/1/thumbnail')).toHaveCount(0)

  await reconstruct(page)
  for (const place of ['Projects', 'Overview', 'Activity']) {
    await selectTab(page, place)
    await expect(picture('/reconstruction/1/thumbnail'), place).toBeVisible()
  }
})
