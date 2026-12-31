import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { test as base, expect, type Locator, type Page } from '@playwright/test'

export function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim()
}

type App = { origin: string; capture: string; noGps: string; container: string }

export const test = base.extend<{ tesla: boolean; app: App }>({
  // Made-up dashcam recordings and a stand-in scene build; see fixtures/tesla.py.
  tesla: [false, { option: true }],
  app: async ({ context, tesla }, use, info) => {
    const name = 'tfm-e2e-' + randomUUID()
    const fixtures = path.join(__dirname, 'fixtures')
    const capture = info.outputPath('capture')
    mkdirSync(capture, { recursive: true })
    const noGps = info.outputPath('capture-nogps')
    mkdirSync(noGps, { recursive: true })

    try {
      docker('run', '--pull=never', '--detach', '--rm', '--init', '--name', name,
        '--publish', '127.0.0.1::8000', '--env', 'PYTHONPATH=/app',
        '--volume', fixtures + ':/fixtures:ro',
        '--volume', path.join(fixtures, tesla ? 'config-tesla.yaml' : 'config.yaml') +
          ':/app/config.yaml:ro',
        ...(tesla ? ['--env', 'TFM_E2E_TESLA=1'] : []),
        'telemetry-frame-mapper:ci', 'python', '/fixtures/server.py')
      const origin = 'http://' + docker('port', name, '8000/tcp')
      await expect.poll(async () => {
        const health = await fetch(origin + '/health', { signal: AbortSignal.timeout(1500) })
          .catch(() => null)
        return health?.status
      }, { timeout: 45_000, message: 'Packaged API startup' }).toBe(200)

      if (!tesla) {
        docker('cp', name + ':/app/capture/.', capture)
        docker('cp', name + ':/app/capture-nogps/.', noGps)
      }
      // Keep the synthetic survey offline, including the map's tile requests.
      await context.route(/^https?:/, route => (
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
      ))
      await use({ origin, capture, noGps, container: name })
    } finally {
      docker('rm', '--force', name)
    }
  },
})

/** The name of the session that `importCapture` makes. */
export const SURVEY = 'Synthetic survey'

/** Uploads a folder of photos as a new session and returns its id. */
export async function upload(page: Page, app: App, folder: string, name: string) {
  await page.goto(app.origin)
  await (await placeButton(page, 'Import')).click()
  await page.locator('input[type="file"][webkitdirectory]').setInputFiles(folder)
  await page.getByLabel(/^Session name/).fill(name)
  const [response] = await Promise.all([
    page.waitForResponse(/\/uploads\/imports\/[^/]+\/complete$/),
    page.getByRole('button', { name: 'Upload and import' }).click(),
  ])
  expect(response.ok()).toBe(true)
  await page.getByRole('button', { name: 'Open this session' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  return (await response.json()).session.id as number
}

export async function importCapture(page: Page, app: App) {
  const id = await upload(page, app, app.capture, SURVEY)
  await selectTab(page, 'View')
  await expect(page.locator('.leaflet-photos-pane path')).toHaveCount(4)
  return id
}

/** Tabs until *control* has focus, so it has to be in the keyboard order. */
export async function tabTo(page: Page, control: Locator) {
  await expect(control).toBeEnabled()
  for (let i = 0; i < 200; i++) {
    if (await control.evaluate(el => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  throw new Error(`Not reachable by keyboard: ${control}`)
}

// [place, the screens it holds, its h1 per screen]
export const PLACES: [string, string[], string[]][] = [
  ['Overview', ['', 'Log'], [SURVEY, 'Log']],
  ['Frames', ['', 'GPS Sync'], ['Frames', 'GPS Sync']],
  ['Reconstruct', [''], ['New run']],
  ['View', ['Scene', 'Map', 'Side by side'], ['Scene', 'Map', 'Scene']],
  ['Export', [''], ['Export']],
  ['Projects', ['', 'Compare'], ['Projects', 'Compare']],
  ['Plan', ['', 'Checklist'], ['Plan', 'Checklist']],
  ['Activity', [''], ['Activity']],
  ['Settings', ['', 'Storage'], ['Settings', 'Settings']],
]

/** The button that opens a place. In a narrow window the app's own places are in the menu. */
export async function placeButton(page: Page, name: string) {
  const button = page.locator('.fm-bar').getByRole('button', { name, exact: true })
  if (!await button.isVisible()) await page.getByRole('button', { name: 'Menu', exact: true }).click()
  return button
}

/** Opens a place, and optionally another screen it holds. */
export async function selectTab(page: Page, name: string, panel?: string) {
  await (await placeButton(page, name)).click()
  if (panel) await panelButton(page, panel).click()
}

/** The button inside a place that opens another of its screens. */
export function panelButton(page: Page, panel: string) {
  return page.getByRole('main').getByRole('button', { name: panel === 'Log' ? 'Open the log' : panel, exact: true })
}

export async function reconstruct(page: Page) {
  await selectTab(page, 'Reconstruct')
  await page.getByRole('button', { name: 'Start run', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Download PLY' })).toBeVisible({ timeout: 30_000 })
}

/** The photos on Frames, apart from the options of select fields. */
export const photosOn = (page: Page) => page.getByRole('listbox', { name: 'Photos' }).getByRole('option')
