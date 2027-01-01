// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import ProfilePanel from './ProfilePanel'
import VolumePanel from './VolumePanel'
import type { ProfileSample } from './measurementMath'

const samples: ProfileSample[] = [
  { distance_m: 0, x: 0, z: 0, elevation: 10, lat: 40, lon: -105 },
  { distance_m: 5, x: 5, z: 0, elevation: 14, lat: 40.0001, lon: -105 },
  { distance_m: 10, x: 10, z: 0, elevation: 8, lat: 40.0002, lon: -105 },
]

const { downloadBlob } = vi.hoisted(() => ({ downloadBlob: vi.fn<(blob: Blob, name: string) => void>() }))
vi.mock('../../shared/utils/downloadBlob', () => ({ downloadBlob }))

afterEach(() => {
  cleanup()
  document.documentElement.style.removeProperty('--accent')
  document.documentElement.style.removeProperty('--text-muted')
  document.documentElement.style.removeProperty('--border')
  document.documentElement.style.removeProperty('--bg')
  document.documentElement.style.removeProperty('--text-xs')
  document.documentElement.style.removeProperty('--font-sans')
  vi.restoreAllMocks()
})

async function clickSvgDownloadAndCaptureAnchor(): Promise<HTMLAnchorElement> {
  const anchors: HTMLAnchorElement[] = []
  const realCreateElement = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
    const el = realCreateElement(tagName)
    if (tagName === 'a') anchors.push(el as HTMLAnchorElement)
    return el
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

  await userEvent.click(screen.getByTitle('Download SVG chart'))

  const svgAnchor = anchors.find((a) => a.download === 'elevation_profile.svg')
  if (!svgAnchor) throw new Error('SVG export anchor was not created')
  return svgAnchor
}

describe('ProfilePanel SVG export', () => {
  it('resolves every CSS custom property to a concrete value before serializing', async () => {
    // Mirrors real index.css tokens so the resolved colors are checkable.
    document.documentElement.style.setProperty('--accent', '#9A5E32')
    document.documentElement.style.setProperty('--text-muted', '#6B6456')
    document.documentElement.style.setProperty('--border', '#E4D8C2')
    document.documentElement.style.setProperty('--bg', '#F7F1DE')
    document.documentElement.style.setProperty('--text-xs', '0.8125rem')
    // The build writes these quotation marks, whatever index.css has.
    document.documentElement.style.setProperty('--font-sans', '"Barlow", sans-serif')

    render(<ProfilePanel samples={samples} onClear={() => {}} />)

    const anchor = await clickSvgDownloadAndCaptureAnchor()
    const svgString = decodeURIComponent(
      anchor.href.replace('data:image/svg+xml;charset=utf-8,', ''),
    )

    expect(svgString).not.toContain('var(--')
    // The file has no index.css, so it carries its text size and font itself.
    const file = new DOMParser().parseFromString(svgString, 'image/svg+xml').documentElement
    expect(file.getAttribute('style')).toContain('font-size: 0.8125rem; font-family: "Barlow", sans-serif')
    // Profile polyline keeps a concrete stroke color, not just "not var(...)".
    expect(svgString).toMatch(/<polyline[^>]*stroke="#9A5E32"/)
  })

  it('says in the file that the scene may be tilted', async () => {
    render(<ProfilePanel samples={samples} warning="Too narrow." onClear={() => {}} />)
    const svg = decodeURIComponent((await clickSvgDownloadAndCaptureAnchor()).href)
    expect(svg).toContain('<desc>Too narrow.</desc>')
    expect(svg).toContain('Heights may be wrong')
    // The picture grows by the two lines, and nothing in it is scaled.
    expect(svg).toMatch(/<svg[^>]*viewBox="0 0 153 176"[^>]*height="176"/)
  })

  it('leaves the on-screen chart theme-reactive (still using CSS variables)', () => {
    render(<ProfilePanel samples={samples} onClear={() => {}} />)

    const liveSvg = document.getElementById('elevation-profile-svg')
    expect(liveSvg?.innerHTML).toContain('var(--accent)')
  })
})

describe('ProfilePanel missing surface data', () => {
  const at = (distance_m: number, elevation: number | null): ProfileSample =>
    ({ distance_m, x: distance_m, z: 0, elevation, lat: 40, lon: -105 })

  it('breaks the line where the surface has no data and says how much is missing', () => {
    render(<ProfilePanel samples={[at(0, 5), at(1, 6), at(2, null), at(3, 7)]} onClear={() => {}} />)
    expect(document.querySelectorAll('#elevation-profile-svg polyline')).toHaveLength(2)
    expect(screen.getByText(/1 of 4 samples have no surface data/)).toBeTruthy()
  })

  it('draws no chart at all when nothing was found', () => {
    render(<ProfilePanel samples={[at(0, null), at(1, null)]} onClear={() => {}} />)
    expect(document.getElementById('elevation-profile-svg')).toBeNull()
    expect(screen.getByText(/No surface data along this line/)).toBeTruthy()
  })
})

it('puts the placement warning of a scene into the profile and volume CSV files', async () => {
  const warning = 'Narrow, so it may be tilted.'
  const volume = {
    cut_m3: 1, fill_m3: 0, net_m3: 1, cut_yd3: 1, fill_yd3: 0, net_yd3: 1,
    sampleCount: 1, cellCount: 1, gridSpacingM: 1, referenceElevationM: 0,
  }
  render(<>
    <ProfilePanel samples={samples} warning={warning} onClear={() => {}} />
    <VolumePanel volume={volume} warning={warning} referenceElevation={0} onClear={() => {}} />
  </>)
  for (const button of screen.getAllByTitle('Download CSV')) await userEvent.click(button)

  const texts = await Promise.all(downloadBlob.mock.calls.map(([blob]) => blob.text()))
  expect(texts).toHaveLength(2)
  for (const text of texts) expect(text).toContain(`"${warning}"`)
})
