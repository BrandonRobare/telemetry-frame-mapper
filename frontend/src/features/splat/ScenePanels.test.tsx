// level: component; area: reconstruction-splat
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SplatViewerTab from './SplatViewerTab'
import { useMapStore } from '../../shared/stores/mapStore'
import { asksForRuns, jsonResponse, renderWithQuery } from '../../test/api'
import { fakePen, run, sceneApi, viewers } from '../../test/splatLibrary'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

let size = { left: 0, top: 0, width: 1200, height: 800 }
beforeEach(() => {
  viewers.length = 0
  size = { left: 0, top: 0, width: 1200, height: 800 }
  fakePen()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => size as DOMRect)
  useMapStore.setState({ selectedSessionId: 4 })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); useMapStore.setState({ selectedSessionId: null }) })

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const press = (name: string | RegExp) => userEvent.click(button(name))
const region = (name: string) => screen.queryByRole('region', { name })

async function open(answer?: Parameters<typeof sceneApi>[0]) {
  const api = sceneApi(answer)
  renderWithQuery(<SplatViewerTab />)
  await screen.findByRole('button', { name: /^Run 8, quick/ })
  await waitFor(() => expect(screen.getByRole('application')).toBeTruthy())
  return api
}
async function openWide(answer?: Parameters<typeof sceneApi>[0]) {
  const api = await open(answer)
  await screen.findByRole('button', { name: 'Reset view' })
  return api
}

const NOTE = { id: 1, reconstruction_id: 8, label: 'Tank', color: '#ff0000', lat: 36.1442, lon: -81, alt_m: 10, created_at: '2026-01-01T00:00:00Z' }

// #1250
it('says how much of the scene a preview holds, and loads all of it into the same view', async () => {
  await openWide()
  expect(await screen.findByText('Preview: 10% of the scene')).toBeTruthy()
  const viewer = viewers[0]!
  viewer.camera.position.set(3, -4, -5)

  await press('Load all, 64.9 MB')
  expect(viewer.download!.url).toBe('/reconstruction/8/splat?lod=full')
  act(() => viewer.download!.progress(40))
  expect(screen.getByRole('progressbar', { name: 'Loading the full scene' }).getAttribute('aria-valuenow')).toBe('40')
  await press('Cancel')
  await waitFor(() => expect(button(/^Load all/)).toBeTruthy())
  expect(viewer.download!.abort).toHaveBeenCalledOnce()
  expect(screen.queryByRole('alert')).toBeNull()

  await press(/^Load all/)
  act(() => viewer.download!.fail())
  expect((await screen.findByRole('alert')).textContent).toBe('The full scene could not be loaded. The preview is still here.')
  expect(screen.getByText('Preview: 10% of the scene')).toBeTruthy()

  await press(/^Load all/)
  act(() => viewer.download!.finish())
  expect(await screen.findByText('Full scene')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Load all/ })).toBeNull()
  expect(viewer.camera.position.toArray()).toEqual([3, -4, -5])
  expect(viewers).toHaveLength(1)
})

// #1258
it('folds the flythrough to one button, which keeps its views', async () => {
  await openWide()
  expect(region('Flythrough')).toBeNull()
  await press('Flythrough')
  await press('Add this view')
  await press('Add this view')
  expect(screen.getByText('2 views')).toBeTruthy()
  await press('Close Flythrough')
  expect(region('Flythrough')).toBeNull()
  expect(document.activeElement).toBe(button('Flythrough'))
  await userEvent.keyboard('{Enter}')
  expect(screen.getByText('2 views')).toBeTruthy()
})

it('opens the flythrough when there is nothing to present yet', async () => {
  await openWide()
  await press('Present')
  expect(within(region('Flythrough')!).getByText(/^Add at least two views first/)).toBeTruthy()
})

it('shows the runs, and gives the scene the keyboard after one is chosen', async () => {
  await openWide((url) => {
    if (asksForRuns(url)) return jsonResponse([run(9, 'running_gsplat'), run(8), run(7)])
    if (/^\/reconstruction\/[78]\/status$/.test(url)) {
      return jsonResponse({
        id: 8, status: 'complete', splat_path: 'splat.ply', frames_used: 3, frames_registered: 2,
        training_metrics: [{ step: 1, psnr: 20, ssim: 0.5 }, { step: 2, psnr: 25.04, ssim: 0.812 }],
      })
    }
    return undefined
  })
  await press('Run 8, quick')
  const runs = within(region('Runs')!)
  expect(runs.getByRole('progressbar', { name: 'Progress of Run 9, quick' })).toBeTruthy()
  expect(runs.getByText('Training the scene')).toBeTruthy()
  expect(runs.getByText('2 of 3 photos placed in the scene')).toBeTruthy()
  expect(runs.getByText('Pixel accuracy (PSNR): 25.0 dB')).toBeTruthy()
  expect(runs.getByText('Likeness (SSIM): 0.81')).toBeTruthy()
  await userEvent.click(runs.getByRole('button', { name: /^Run 7, quick/ }))
  await waitFor(() => expect(viewers).toHaveLength(2))
  expect(document.activeElement).toBe(screen.getByRole('application', { name: '3D scene of run 7' }))
  expect(region('Runs')).toBeNull()
})

it('closes the notes until they are asked for again', async () => {
  await openWide((url) => (url.endsWith('/annotations') ? jsonResponse([NOTE]) : undefined))
  await screen.findByRole('list', { name: 'Notes' })
  expect(screen.getByRole('link', { name: 'Notes (GeoJSON)' }).getAttribute('href')).toBe('/reconstruction/8/annotations.geojson')
  expect(screen.queryByRole('link', { name: /Measurements/ })).toBeNull()
  await press('Close Notes and measurements')
  expect(region('Notes and measurements')).toBeNull()
  expect(document.activeElement).toBe(button('1 note'))
  await userEvent.keyboard('{Enter}')
  expect(region('Notes and measurements')).toBeTruthy()
  expect(document.activeElement).toBe(button('Close Notes and measurements'))
})

const COUNTS = { ground: 1200, vegetation: 3, structure: 0, vehicle: 0, water: 0, unlabeled: 0 }

it('names what the colours of the gaps and labels stand for', async () => {
  const asked = await openWide((url) => {
    if (url.endsWith('/coverage-gaps')) return jsonResponse([{ x: 0, y: 0, z: 0, size: 1, level: 'thin' }])
    if (url.endsWith('/semantic-labels/status')) return jsonResponse({ semantic_status: 'complete' })
    if (url.endsWith('/semantic-labels?lod=preview')) return jsonResponse({ class_counts: COUNTS })
    return undefined
  })
  const calls = () => asked.mock.calls.map(([url]) => url).filter((url) => /coverage-gaps|labels\?lod|overlay/.test(url))
  // They take the server a while, so only when they are to be shown.
  expect(calls()).toEqual([])
  await press('Coverage gaps')
  for (const level of ['Sparse', 'Thin', 'Very sparse']) expect(await screen.findByText(level)).toBeTruthy()
  await press('Coverage gaps')
  expect(screen.queryByText('Very sparse')).toBeNull()

  await press('Semantic labels')
  const classes = await screen.findByRole('group', { name: 'Classes shown' })
  const ground = await within(classes).findByRole('button', { name: 'Ground 1,200' })
  expect(ground.getAttribute('aria-pressed')).toBe('true')
  await userEvent.click(ground)
  expect(ground.getAttribute('aria-pressed')).toBe('false')
})

it('reads the labels when they have been computed, and not before', async () => {
  const workflows = [{ key: 'semantic_labeling', label: 'x', available: true, missing: [] }]
  let status: string | null = null
  const asked = await openWide((url, init) => {
    if (url === '/system/resources') return jsonResponse({ workflows })
    if (url.endsWith('/semantic-labels') && init.method === 'POST') {
      status = 'running'
      return jsonResponse({ semantic_status: status }, 202)
    }
    if (url.endsWith('/semantic-labels/status')) return jsonResponse({ semantic_status: status })
    if (!url.includes('/semantic-labels')) return undefined
    // As the server answers: 202 with a text, or 404.
    if (status !== 'complete') return jsonResponse({ detail: 'x' }, status ? 202 : 404)
    return url.endsWith('/semantic-labels?lod=preview') ? jsonResponse({ class_counts: COUNTS }) : undefined
  })
  const calls = () => asked.mock.calls.filter(([url]) => /labels(\/overlay)?\?lod/.test(url))
  await press('Semantic labels')
  await userEvent.click(await screen.findByRole('button', { name: 'Compute labels' }))
  expect(await screen.findByText('Computing the labels…')).toBeTruthy()
  expect(calls()).toEqual([])
  status = 'complete'
  expect(await screen.findByRole('button', { name: 'Ground 1,200' }, { timeout: 4000 })).toBeTruthy()
  expect(calls()).toHaveLength(2)
})

it.each([
  ['their state', '/semantic-labels/status', 'complete'],
  ['their counts', '/semantic-labels?lod=preview', 'complete'],
  ['their points', '/semantic-labels/overlay?lod=preview', 'complete'],
  ['what this computer has', '/system/resources', null],
])('says that the labels could not be read, because of %s', async (_what, broken, status) => {
  await openWide((url) => {
    if (url.endsWith(broken)) return jsonResponse({ detail: 'no' }, 404)
    if (url.endsWith('/semantic-labels/status')) return jsonResponse({ semantic_status: status })
    if (url.endsWith('/semantic-labels?lod=preview')) return jsonResponse({ class_counts: COUNTS })
    return undefined
  })
  await press('Semantic labels')
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the labels.')
  expect(screen.queryByText(/cannot be computed here|Reading the labels/)).toBeNull()
})

it('says that notes could not be read, and does not call it none', async () => {
  let broken = true
  await openWide((url) => {
    if (url.endsWith('/measurements') && broken) return jsonResponse({ detail: 'no' }, 404)
    return url.endsWith('/annotations') ? jsonResponse([NOTE]) : undefined
  })
  const notes = within(region('Notes and measurements')!)
  expect((await notes.findByRole('alert')).textContent).toContain('Could not load all notes and measurements.')
  expect(notes.getByText('Tank')).toBeTruthy()
  broken = false
  await press('Try again')
  await waitFor(() => expect(notes.queryByRole('alert')).toBeNull())
})

it.each([
  ['there are none', () => jsonResponse([]), 'No gaps found.'],
  ['they cannot be computed', () => jsonResponse({ detail: 'x' }, 422), 'The coverage gaps could not be computed.'],
])('says so when %s', async (_case, gaps, words) => {
  await openWide((url) => (url.endsWith('/coverage-gaps') ? gaps() : undefined))
  await press('Coverage gaps')
  expect(await screen.findByText(words)).toBeTruthy()
})

it('says in words what is missing to compute labels', async () => {
  await openWide((url) => (url === '/system/resources'
    ? jsonResponse({ workflows: [{ key: 'semantic_labeling', label: 'x', available: false, missing: ['accelerator_cuda', 'transformers'] }] })
    : undefined))
  await press('Semantic labels')
  expect(await screen.findByText('Labels cannot be computed here. Missing: an NVIDIA GPU, the Python package transformers.')).toBeTruthy()
})

it('has a button for each panel where there is little room, and shows one at a time', async () => {
  size = { ...size, width: 390, height: 700 }
  await open((url) => (url.endsWith('/annotations') ? jsonResponse([NOTE]) : undefined))
  await screen.findByRole('button', { name: 'Tools' })
  for (const name of ['Tools', 'Runs', 'Notes and measurements', 'Flythrough']) expect(region(name)).toBeNull()

  await userEvent.click(await screen.findByRole('button', { name: '1 note' }))
  expect(region('Notes and measurements')).toBeTruthy()
  await press('Tools')
  expect(region('Notes and measurements')).toBeNull()
  await waitFor(() => expect(button('Area').disabled).toBe(false))
  await press('Area')
  // The tool has the place of the panel it was chosen in, and the scene has the keyboard.
  expect(region('Tools')).toBeNull()
  expect(region('Area')).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('application'))
  await press(/^Run 8, quick/)
  expect(screen.queryByRole('button', { name: 'Undo point' })).toBeNull()
  expect(screen.getByRole('status', { name: 'Scene messages' }).textContent).toContain('Press the scene at each corner.')
  expect(within(region('Runs')!).getByText('Preview: 10% of the scene')).toBeTruthy()

  await press('Flythrough')
  expect(region('Runs')).toBeNull()
  expect(document.activeElement).toBe(button('Close Flythrough'))
  await press('Close Flythrough')
  expect(document.activeElement).toBe(button(/^Run 8, quick/))
  expect(button('Undo point')).toBeTruthy()
})

it('has the runs and the notes while the scene is held back', async () => {
  sceneApi((url) => (url.startsWith('/jobs/?status=running_gsplat') ? jsonResponse([run(9, 'running_gsplat', 7)]) : undefined))
  renderWithQuery(<SplatViewerTab />)
  expect(await screen.findByText(/Training is using the GPU/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Reset view' })).toBeNull()
  expect(region('Notes and measurements')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Download LAS' })).toBeTruthy()
  await press('Run 8, quick')
  expect(region('Runs')).toBeTruthy()
})
