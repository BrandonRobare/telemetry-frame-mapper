// level: e2e; area: frontend-shared
import { expect } from '@playwright/test'
import { importCapture, PLACES, reconstruct, selectTab, test } from './fixtures'
import { expectLook } from './look'

for (const theme of ['dark', 'light']) {
  test(`every screen can be read and pressed, ${theme}`, async ({ page, app }) => {
    test.setTimeout(300_000)
    await page.addInitScript(name => localStorage.setItem('theme', name), theme)
    await importCapture(page, app)
    await reconstruct(page)

    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const look = (where: string) => expectLook(page, `${where} at ${width}, ${theme}`)

      for (const [place, panels, headings] of PLACES) {
        for (const [i, heading] of headings.entries()) {
          await selectTab(page, place, panels[i])
          await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading)
          await look(`${place} ${panels[i] ?? ''}`)
        }
      }

      await selectTab(page, 'Settings', 'Preferences')
      for (const section of await page.getByTestId(/^settings-nav-/).all()) {
        await section.click()
        await look(`Settings, ${await section.textContent()}`)
      }

      await selectTab(page, 'Frames', 'Review')
      await page.getByRole('button', { name: /^Enlarge/ }).first().click()
      await look('a photo')
      await page.keyboard.press('Escape')

      await page.getByRole('button', { name: 'Import', exact: true }).click()
      await look('Import')
      await page.keyboard.press('Escape')
    }

    await page.goto(app.origin + '/mobile')
    await expect(page.getByLabel('Select session')).toBeVisible()
    await expectLook(page, `Quick check, ${theme}`)
  })
}
