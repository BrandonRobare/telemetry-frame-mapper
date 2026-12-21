// level: e2e; area: packaging-release
import { expect } from '@playwright/test'
import { importCapture, reconstruct, selectTab, test } from './fixtures'

test('import a capture, review a frame, reconstruct, share and revoke', async ({ page, app }) => {
  await importCapture(page, app)
  await selectTab(page, 'Review')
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
