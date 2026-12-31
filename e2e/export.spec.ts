// level: e2e; area: export-share
import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import { strFromU8, unzipSync } from 'fflate'
import { importCapture, reconstruct, selectTab, test } from './fixtures'

async function requestFile(page: Page, url: string, mediaType: string) {
  expect(new URL(url).origin).toBe(new URL(page.url()).origin)
  const response = await page.request.get(url, { maxRedirects: 0 })
  expect(response.status(), url).toBe(200)
  expect(response.headers()['content-type']?.split(';')[0], url).toBe(mediaType)
  return response.body()
}

/** Presses the button in the row of a kind of file that the page makes itself. */
async function download(page: Page, row: string) {
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('group', { name: row }).getByRole('button').click(),
  ])
  expect(await file.failure()).toBeNull()
  return readFile(await file.path())
}

function checkArchive(bytes: Buffer) {
  const entries = unzipSync(bytes)
  expect(Object.keys(entries)).toEqual(['odm_georeferencing.csv'])
  const csv = strFromU8(entries['odm_georeferencing.csv']).trim().split(/\r?\n/)
  expect(csv).toHaveLength(5)
  expect(csv[0]).toBe('filename,latitude,longitude,altitude')
  expect(csv.slice(1).map(row => row.split(',')[0]).sort()).toEqual([
    'frame_0.jpg', 'frame_1.jpg', 'frame_2.jpg', 'frame_3.jpg',
  ])
}

test('export survey reports, WebODM, points and every available geometry download', async ({ page, app }) => {
  const session = await importCapture(page, app)
  await reconstruct(page)

  // Include both overlap and gaps so that all three coverage downloads have geometry.
  const target = await page.request.post(app.origin + '/target-areas/', {
    data: {
      name: 'Synthetic boundary',
      geom_geojson: JSON.stringify({ type: 'Polygon', coordinates: [[
        [-81.002, 39.998], [-80.998, 39.998], [-80.998, 40.002],
        [-81.002, 40.002], [-81.002, 39.998],
      ]] }),
    },
  })
  await expect(target).toBeOK()
  const run = await page.request.post(app.origin + '/coverage/run', {
    params: { session_id: session, target_area_id: (await target.json()).id },
  })
  await expect(run).toBeOK()

  await page.reload() // The page knows only of checks made in it.
  await selectTab(page, 'Export')
  const [report] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('link', { name: 'Open or print' }).click(),
  ])
  await expect(report.getByRole('heading', { level: 1 })).toHaveText('Synthetic survey')
  await requestFile(page, report.url(), 'text/html')
  await report.close()

  const points = JSON.parse((await download(page, 'Photo positions')).toString())
  expect(points.type).toBe('FeatureCollection')
  expect(points.features).toHaveLength(4)
  expect(points.features[0].geometry.type).toBe('Point')

  checkArchive(await download(page, 'WebODM'))
  const links = page.locator('a[download]')
  await expect(links).toHaveCount(10)
  const files = await links.evaluateAll(anchors => anchors.map(a => (a as HTMLAnchorElement).href))
  expect(new Set(files).size).toBe(files.length)
  for (const href of files) {
    const url = new URL(href)
    if (url.pathname === '/export/survey-report') {
      const json = await requestFile(page, href, 'application/json')
      expect(JSON.parse(json.toString())).toMatchObject({
        report_type: 'survey-report',
        session: { id: session, name: 'Synthetic survey', photo_count: 4 },
        reconstructions: [{ frames_registered: 4, gaussian_count: 128 }],
      })
    } else if (url.pathname === '/export/webodm-georeferencing-csv/download') {
      checkArchive(await requestFile(page, href, 'application/zip'))
    } else if (url.pathname.endsWith('/splat')) {
      const ply = await requestFile(page, href, 'application/octet-stream')
      expect(ply.toString('ascii', 0, 400)).toMatch(/^ply\n[^]*element vertex 128\n/)
    } else if (url.pathname.endsWith('/pointcloud')) {
      const las = await requestFile(page, href, 'application/vnd.las')
      expect(las.toString('ascii', 0, 4)).toBe('LASF')
      expect(las.readUInt32LE(96)).toBeLessThan(las.length) // Start of point records
    } else {
      expect(['/footprints/export', '/coverage/results/export']).toContain(url.pathname)
      const format = url.searchParams.get('format')
      const marker = url.pathname.startsWith('/footprints') ? 'frame_0.jpg' : 'coverage_gap'
      if (format === 'geojson') {
        const data = JSON.parse((await requestFile(page, href, 'application/geo+json')).toString())
        expect(data.type).toBe('FeatureCollection')
        expect(data.features).toContainEqual(expect.objectContaining({
          properties: expect.objectContaining({ name: marker }),
        }))
      } else {
        expect(['kmz', 'kml']).toContain(format)
        const compressed = format === 'kmz'
        const bytes = await requestFile(page, href, compressed
          ? 'application/vnd.google-earth.kmz' : 'application/vnd.google-earth.kml+xml')
        const xml = compressed ? strFromU8(Object.values(unzipSync(bytes))[0]) : bytes.toString()
        const names = await page.evaluate(text => {
          const doc = new DOMParser().parseFromString(text, 'application/xml')
          return Array.from(doc.querySelectorAll('Placemark > name'), n => n.textContent)
        }, xml)
        expect(names).toContain(marker)
      }
    }
  }
})
