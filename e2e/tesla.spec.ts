// level: e2e; area: reconstruction-splat
import { expect, type Locator, type Page } from '@playwright/test'
import { docker, selectTab, tabTo, test } from './fixtures'
import { expectLook } from './look'

const REFUSAL = 'Tesla Dashcam sessions can only be inspected, organised and deleted.'
const NOT_A_MAC = 'Scenes can only be built on a Mac with Apple silicon and msplat installed.'

test.use({ tesla: true })

/** Each control is wholly between the left and right edges, and nothing scrolls sideways. */
async function onScreen(page: Page, ...controls: Locator[]) {
  const width = page.viewportSize()!.width
  for (const control of controls) {
    await control.scrollIntoViewIfNeeded()
    const box = (await control.boundingBox())!
    expect(box.x, String(control)).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, String(control)).toBeLessThanOrEqual(width)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
}

test('import a Tesla folder, build a scene and follow the route', async ({ page, context, app }) => {
  test.setTimeout(300_000)
  const offHost: string[] = []
  context.on('request', request => {
    const url = new URL(request.url())
    if (url.protocol.startsWith('http') && url.origin !== app.origin) offHost.push(url.href)
  })
  const flag = (command: 'touch' | 'rm', name: string) => docker('exec', app.container, command, `/tmp/${name}`)

  // Import the folder, see the clips, measure both drives and save a window of each.
  await page.goto(app.origin)
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await page.getByRole('radio', { name: 'Tesla Dashcam' }).check()
  const form = page.getByRole('form', { name: 'Tesla Dashcam recordings' })
  await form.getByLabel('Session name').fill('Made-up drives')
  await expect(form.getByLabel('Folder', { exact: true })).not.toHaveValue('') // the allowed folder is suggested
  await form.getByLabel('Folder', { exact: true }).fill('/app/media/TeslaCam')
  const [made] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/sessions/tesla')),
    form.getByRole('button', { name: 'Create and inspect' }).click(),
  ])
  const sessionId: number = (await made.json()).id
  await expect(page.getByText(/^2 minutes: /)).toBeVisible({ timeout: 30_000 })
  await page.getByText('Files of each minute').click()
  await expect(page.getByRole('table', { name: 'Cameras by minute' }).locator('tbody tr')).toHaveCount(2)

  const drives = page.getByRole('group', { name: 'Drive' }).getByRole('button')
  await expect(drives).toHaveCount(2)
  for (const drive of [0, 1]) {
    await drives.nth(drive).click()
    // Every camera shows a picture before anything is measured.
    const cameras = page.locator('.fm-camera img')
    await expect(cameras).toHaveCount([6, 4][drive]!, { timeout: 30_000 })
    await page.getByRole('button', { name: 'Measure timing' }).click()
    await expect(page.getByText(`All ${['six', 'four'][drive]} cameras line up.`)).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Save window' }).click()
    // A scene needs all six cameras, wherever it is built.
    await expect(page.getByText(drive ? /no file of: left pillar, right pillar\. Route can still show/ : 'Ready for a 3D scene')).toBeVisible()
  }

  // A computer that cannot build says why, on screen and over the API.
  flag('touch', 'no-msplat')
  await selectTab(page, 'Reconstruct')
  // Drives are listed by time: the six-camera one first, then the four-camera one.
  const build = page.getByRole('button', { name: 'Build scene' })
  await expect(page.getByText(NOT_A_MAC)).toBeVisible()
  await expect(build).toBeDisabled()
  await page.getByRole('combobox', { name: 'Drive' }).selectOption({ index: 1 })
  await expect(page.getByText(/A scene needs all six cameras/)).toBeVisible()
  await expect(build).toBeDisabled()
  const found = await page.request.get(`${app.origin}/sessions/${sessionId}/tesla/drives`)
  const digest: string = (await found.json()).drives[0].digest
  const blocked = await page.request.post(`${app.origin}/sessions/${sessionId}/tesla/drives/${digest}/scene`)
  expect([blocked.status(), (await blocked.json()).detail]).toEqual([409, NOT_A_MAC])
  flag('rm', 'no-msplat')
  await page.reload()

  // Build, see the step, cancel, build again and open the result.
  flag('touch', 'hold-build')
  await build.click()
  const title = page.getByRole('heading', { level: 1 })
  await expect(title).toHaveText('Scene 1')
  await expect(title).toBeFocused()
  await expect(page.getByText('Now: following the car')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel build' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel build' }).click()
  await expect(page.getByRole('region', { name: 'Scene 1' }).getByText('Cancelled')).toBeVisible()
  // The stopped build has let go of the worker: the next one starts instead of waiting for it.
  await build.click()
  await expect(page.getByText('Now: following the car')).toBeVisible()
  flag('rm', 'hold-build')
  const open = page.getByRole('main').getByRole('button', { name: 'Open scene' })
  await expect(open).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('region', { name: 'Scene 2' }).getByText('24', { exact: true })).toBeVisible()
  await open.click()

  const canvas = page.getByRole('application', { name: '3D scene' })
  const above = page.getByRole('button', { name: 'From above' })
  const along = page.getByRole('slider', { name: 'Along the drive' })
  const picture = async () => (await canvas.screenshot()).toString('base64')
  await expect(above).toBeEnabled({ timeout: 30_000 })
  const start = await along.inputValue()
  const fromCar = await picture()
  await above.click()
  await expect.poll(picture).not.toBe(fromCar)
  const fromAbove = await picture()
  await along.fill(String(Number(start) + 3_000_000))
  await expect(along).toHaveAttribute('aria-valuetext', '00:03.0')
  await expect.poll(picture).not.toBe(fromAbove)
  await page.reload()
  await expect(above).toBeEnabled({ timeout: 30_000 })
  await expect(canvas.locator('canvas')).toBeVisible()

  await selectTab(page, 'Activity')
  const builds = page.getByRole('table', { name: 'Runs' }).getByRole('row', { name: /Dashcam scene/ })
  await expect(builds).toHaveCount(2)
  await expect(builds.filter({ hasText: /cancelled/i })).toHaveCount(1)
  await expect(builds.filter({ hasText: /complete/i })).toHaveCount(1)

  // The route of the first drive has a gap; the second has no GPS and says so.
  await selectTab(page, 'View', 'Route')
  const route = page.getByRole('img', { name: /^Route from above/ })
  await expect(route).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('img', { name: /^Front camera at / })).toBeVisible()
  await expect(page.getByText(/^Nothing was recorded from /)).toBeVisible()
  const choice = page.getByRole('combobox', { name: 'Drive' })
  await choice.selectOption({ index: 1 })
  await expect(page.getByText('No position was recorded in this window, so there is no route to draw.')).toBeVisible()
  await expect(route).toBeHidden()

  // Every screen of the drive can be read and pressed, in both themes.
  for (const theme of ['dark', 'light']) {
    await page.evaluate(name => localStorage.setItem('theme', name), theme)
    await page.reload()
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 })
      for (const [place, panel] of [['Overview'], ['Clips'], ['Reconstruct'], ['View', 'Scene'], ['View', 'Route'], ['Export']]) {
        await selectTab(page, place, panel)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await expectLook(page, `${place} ${panel ?? ''} of a drive at ${width}, ${theme}`)
      }
    }
  }
  // A narrow screen, by keyboard.
  await page.setViewportSize({ width: 375, height: 800 })
  await selectTab(page, 'View', 'Route')
  const drive = page.getByRole('button', { name: 'Drive', exact: true })
  await tabTo(page, drive)
  await page.keyboard.press('Enter')
  await expectLook(page, 'the drive of a route')
  await choice.focus()
  await choice.selectOption({ index: 1 })
  await expect(page.getByText(/^No position was recorded/)).toBeVisible()
  await expect(choice).toBeFocused()
  await onScreen(page, choice, page.getByRole('button', { name: 'Play' }), page.getByRole('slider', { name: 'Time in the window' }))
  await page.keyboard.press('Escape')
  await expect(drive).toBeFocused()
  await selectTab(page, 'Reconstruct')
  const again = page.getByRole('button', { name: 'Build again' })
  await onScreen(page, page.getByRole('button', { name: 'Choose in Clips' }), again, open)
  await tabTo(page, again)
  await page.keyboard.press('Tab')
  await expect(open).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(along).toBeEnabled({ timeout: 30_000 })
  const tools = page.getByRole('button', { name: 'Tools', exact: true })
  await tabTo(page, canvas)
  await page.keyboard.press('Tab')
  await expect(tools).toBeFocused()
  await page.keyboard.press('Enter')
  await onScreen(page, canvas, page.getByRole('button', { name: 'From the car' }), above, along)
  await expectLook(page, 'the tools of a drive')
  await tabTo(page, above)
  await page.keyboard.press('Enter')
  await expect(above).toBeHidden()
  await expect(tools).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(along).toBeFocused()
  const before = await along.inputValue()
  await page.keyboard.press('ArrowRight')
  expect(await along.inputValue()).not.toBe(before)

  // Nothing of a Tesla session is exported, shared or sent to another machine.
  const post = async (path: string, data?: object) => {
    const response = await page.request.post(app.origin + path, { data })
    return [response.status(), (await response.json()).detail]
  }
  for (const path of ['webodm-package', 'webodm-georeferencing-csv']) {
    expect(await post(`/export/${path}?session_id=${sessionId}`)).toEqual([409, REFUSAL])
  }
  const download = await page.request.get(`${app.origin}/export/webodm-georeferencing-csv/download?session_id=${sessionId}`)
  expect(download.status()).toBe(409)
  for (const backend of ['colmap', 'webodm']) {
    expect(await post('/reconstruction/start', { session_id: sessionId, backend })).toEqual([409, REFUSAL])
  }
  // Share links belong to a reconstruction, and a Tesla session can have none. A scene's ID is not one.
  expect((await post('/export/reconstructions/1/share-link', {}))[0]).toBe(404)

  expect(offHost).toEqual([])
})
