// level: e2e; area: frontend-shared
import { expect } from '@playwright/test'
import { importCapture, photosOn, placeButton, PLACES, reconstruct, selectTab, SURVEY, test } from './fixtures'
import { expectLook } from './look'

/** Two points of a flight of some other day: no photo matches. */
const LOG = 'time,latitude,longitude,altitude\n1791972000,40,-81,60\n1791972060,40,-81,60'

for (const theme of ['dark', 'light']) {
  test(`every screen can be read and pressed, ${theme}`, async ({ page, app }) => {
    test.setTimeout(300_000)
    await page.addInitScript(name => localStorage.setItem('theme', name), theme)
    await page.goto(app.origin)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Start with a folder of pictures')
    for (const width of [390, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await expectLook(page, `First start at ${width}, ${theme}`)
    }
    await importCapture(page, app)
    await reconstruct(page)

    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const look = (where: string) => expectLook(page, `${where} at ${width}, ${theme}`)

      // The lowest window in which the page itself does not scroll yet, too.
      for (const height of width === 390 ? [480, 900] : [900]) {
        await page.setViewportSize({ width, height })
        for (const [place, panels, headings] of PLACES) {
          for (const [i, heading] of headings.entries()) {
            await selectTab(page, place, panels[i])
            await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
            await look(`${place} ${panels[i] ?? ''}, ${height} high`)
          }
        }
      }

      await selectTab(page, 'Frames', 'GPS Sync')
      await page.locator('input[type="file"]').setInputFiles({ name: 'flight.csv', mimeType: 'text/csv', buffer: Buffer.from(LOG) })
      await expect(page.getByRole('heading', { name: 'Matches' })).toBeVisible()
      await look('GPS Sync, a log chosen')

      await selectTab(page, 'Settings')
      for (const section of await page.getByTestId(/^settings-nav-/).all()) {
        await section.click()
        await look(`Settings, ${await section.textContent()}`)
      }
      await page.getByTestId('settings-nav-general').click() // it stays open for the next width

      await selectTab(page, 'Frames')
      await photosOn(page).first().press('Enter')
      await look('a photo at full size')
      await page.keyboard.press('Escape')
      if (width <= 820) {
        await photosOn(page).first().click()
        await look('a photo on its own page')
        await page.goBack()
        await page.getByRole('button', { name: 'Select', exact: true }).click()
      }
      await page.getByRole('button', { name: /^Select all/ }).click()
      await page.getByRole('button', { name: /^Skip/ }).click()
      await look('several photos, skipped')
      await page.getByRole('button', { name: 'Undo' }).click()
      await expect(page.getByText('Undone.')).toBeVisible()
      if (width <= 820) await page.getByRole('button', { name: 'Done', exact: true }).click()

      await (await placeButton(page, 'Import')).click()
      await look('Import')
      await page.locator('input[webkitdirectory]').setInputFiles(app.capture)
      await look('Import, photos chosen')
      await page.getByRole('button', { name: 'Folder on the server' }).click()
      await look('Import, a folder on the server')
      await page.getByRole('radio', { name: 'Tesla Dashcam' }).check()
      await look('Import, clips')
      await page.keyboard.press('Escape')

      await selectTab(page, 'Projects')
      await page.getByRole('button', { name: `Change ${SURVEY}` }).click()
      await look('the window to change a session')
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'Select', exact: true }).click()
      await page.getByRole('checkbox', { name: new RegExp(SURVEY) }).check()
      await look('Projects, selecting')

      await selectTab(page, 'Activity')
      await page.getByRole('table', { name: 'Runs' }).getByRole('button').first().click()
      await look('Activity, a run open')

      if (width < 1240) {
        await page.getByRole('button', { name: 'Menu', exact: true }).click()
        await expect(page.locator('#fm-menu .fm-picture')).toHaveCount(width > 820 ? 0 : 1)
        await look('the menu')
        await page.keyboard.press('Escape')
      }
    }

    await (await placeButton(page, 'Import')).click()
    await page.locator('input[webkitdirectory]').setInputFiles(app.capture)
    await page.getByRole('button', { name: 'Upload and import' }).click()
    await expect(page.getByRole('heading', { name: '4 photos imported' })).toBeVisible()
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await expectLook(page, `Import, finished at ${width}, ${theme}`)
    }

    await page.goto(app.origin + '/mobile')
    await expect(page.getByLabel('Session', { exact: true })).toBeVisible()
    await expectLook(page, `Quick check, ${theme}`)
  })
}
