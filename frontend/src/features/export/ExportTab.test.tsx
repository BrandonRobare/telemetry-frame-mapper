// @vitest-environment jsdom
// level: component; area: export-share
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
// The contract fixture is shared with the backend's real export producer checks.
import exportSchemas from '../../../../tests/contract/fixtures/export_schemas.json'
import { useToast } from '../../shared/hooks/useToast'
import { useMapStore } from '../../shared/stores/mapStore'
import { formatDay } from '../../shared/utils/day'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import type { Job, ShareLinkState } from '../../types/api'
import ExportTab from './ExportTab'

const run = (id: number, over: Partial<Job> = {}): Job => ({
  id, type: 'reconstruction', effective_splat_settings: null, picture: null, session_id: 7, source_session_ids: null,
  sessions_left_out: [], status: 'complete', preset: 'quick', progress_pct: 100, step: 'done', frames_used: 10,
  started_at: null, completed_at: null, error_msg: null, ...over,
})
const link = (id: number, over: Partial<ShareLinkState> = {}): ShareLinkState => ({
  id, reconstruction_id: 5, title: 'Bridge', expires_at: '2099-01-01T00:00:00+00:00', password_protected: false,
  revoked_at: null, created_at: '2026-09-29T12:00:00+00:00', ...over,
})
const photo = (id: number, latitude: number | null = 1) =>
  ({ id, filename: `${id}.jpg`, latitude, longitude: 2, altitude_m: null, flag: null, usable: null })

/** The server as it is at the start. A test may change it while the screen is open. */
function server(over: Record<string, unknown> = {}) {
  const state = {
    source: 'drone', jobs: [run(5)], photos: [photo(1), photo(2)] as unknown, footprints: 2, coverage: { coverage_pct: 90 } as object | null,
    mesh: {} as Record<number, object>, ortho: {} as Record<number, object>, links: [] as ShareLinkState[],
    post: {} as Record<string, () => Response | Promise<Response>>, sent: [] as { url: string; body: unknown }[], ...over,
  }
  mockApi((url, init) => {
    if (init.method === 'POST') {
      state.sent.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined })
      return state.post[url]?.() ?? jsonResponse({ detail: 'Not expected' }, 404)
    }
    if (url === '/sessions/7') return jsonResponse({ id: 7, name: 'Bridge survey', source: state.source, photo_count: 12, usable_count: 10 })
    if (url === '/sessions') return jsonResponse([])
    if (url.startsWith('/jobs/?session_id=7')) return jsonResponse(state.jobs)
    if (url === '/images?session_id=7') return state.photos instanceof Response ? state.photos.clone() : jsonResponse(state.photos)
    if (url === '/coverage/results?session_id=7') return jsonResponse(state.coverage)
    if (url === '/reconstruction/preflight/7') return jsonResponse({ coverage: { footprint_count: state.footprints } })
    const [, id, what] = /^\/reconstruction\/(\d+)\/(mesh|ortho|quality-scorecard)/.exec(url) ?? []
    if (what === 'quality-scorecard') return jsonResponse({ density: { gaussian_count: Number(id) * 1000 } })
    if (what === 'mesh') return jsonResponse({ id: Number(id), mesh_status: null, mesh_error: null, mesh_glb_path: null, mesh_obj_path: null, mesh_mtl_path: null, ...state.mesh[Number(id)] })
    if (what === 'ortho') return jsonResponse({ id: Number(id), ortho_status: null, ortho_error: null, ortho_path: null, ...state.ortho[Number(id)] })
    const [, of] = /^\/export\/reconstructions\/(\d+)\/share-links$/.exec(url) ?? []
    if (of) return jsonResponse(state.links.filter((one) => one.reconstruction_id === Number(of)))
    return jsonResponse({ detail: `Not expected: ${url}` }, 404)
  })
  return state
}

const row = (name: string) => within(screen.getByRole('group', { name }))
const rowOnceThere = async (name: string) => within(await screen.findByRole('group', { name }))
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const hrefs = (of: { getAllByRole: typeof screen.getAllByRole }) => of.getAllByRole('link').map((a) => a.getAttribute('href'))
const show = () => renderWithQuery(<ExportTab />)

beforeEach(() => useMapStore.setState({ selectedSessionId: 7 }))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  useToast.setState({ toasts: [] })
  useMapStore.setState({ selectedSessionId: null })
})

describe('the files', () => {
  it('begin with the 3D scene, and every format is still there', async () => {
    server({
      mesh: { 5: { mesh_status: 'complete', mesh_glb_path: 'm.glb', mesh_obj_path: 'm.obj', mesh_mtl_path: 'm.mtl' } },
      ortho: { 5: { ortho_status: 'complete', ortho_path: 'o.tif' } },
    })
    show()
    await screen.findByRole('link', { name: 'GLB' })
    await screen.findByRole('link', { name: 'GeoTIFF' })
    expect(await screen.findByText('5,000 Gaussians')).toBeTruthy()
    const rows = screen.getAllByRole('group')
    expect(rows[0]).toBe(screen.getByRole('group', { name: '3D scene' }))
    expect(row('3D scene').getByRole('link').getAttribute('data-variant')).toBe('primary')
    expect(document.querySelectorAll('[data-variant="primary"]')).toHaveLength(1)
    expect(hrefs(screen)).toEqual([
      '/reconstruction/5/splat?lod=full',
      '/reconstruction/5/pointcloud',
      '/reconstruction/5/ortho',
      '/reconstruction/5/mesh?format=glb', '/reconstruction/5/mesh?format=obj', '/reconstruction/5/mesh?format=mtl',
      '/export/reconstructions/5/usd',
      ...['geojson', 'kml', 'kmz'].map((format) => `/footprints/export?session_id=7&format=${format}`),
      ...['geojson', 'kml', 'kmz'].map((format) => `/coverage/results/export?session_id=7&format=${format}`),
      '/export/survey-report?session_id=7&format=html', '/export/survey-report?session_id=7&format=json',
    ])
    for (const a of screen.getAllByRole('link').slice(0, 13)) expect(a.hasAttribute('download')).toBe(true)
  })

  it('come from the newest run with a scene, or from the one that is chosen', async () => {
    server({ jobs: [run(5), run(6), run(8, { step: 'colmap_only' }), run(9, { status: 'failed' })], ortho: { 5: { ortho_status: 'complete' } } })
    show()
    const choice = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Files from' })
    expect(within(choice).getAllByRole('option').map((o) => o.textContent)).toEqual(['Run 8, quick', 'Run 6, quick', 'Run 5, quick'])
    expect(choice.value).toBe('6')
    expect(row('3D scene').getByRole('link').getAttribute('href')).toBe('/reconstruction/6/splat?lod=full')
    expect(await row('Orthomosaic').findByText('Not made yet')).toBeTruthy()

    await userEvent.selectOptions(choice, '5')
    expect(row('3D scene').getByRole('link').getAttribute('href')).toBe('/reconstruction/5/splat?lod=full')
    expect(row('Point cloud').getByRole('link').getAttribute('href')).toBe('/reconstruction/5/pointcloud')
    expect((await row('Orthomosaic').findByRole('link')).getAttribute('href')).toBe('/reconstruction/5/ortho')
    expect(screen.getByText(/the scene and the files of run 5/)).toBeTruthy()

    await userEvent.selectOptions(choice, '8')
    expect(row('3D scene').getByText('Photos placed, but no 3D scene: no splat trainer is installed.')).toBeTruthy()
    expect(row('3D scene').queryByRole('link')).toBeNull()
    expect(row('Point cloud').getByText('Needs a 3D scene')).toBeTruthy()
    expect(row('Point cloud').queryByRole('link')).toBeNull()
    expect(button('Make mesh').disabled).toBe(true)
  })

  it('without a finished run are those of the photos, and the way to a run', async () => {
    server({ jobs: [run(5, { status: 'running_gsplat' })] })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Open Reconstruct' }))
    expect(useMapStore.getState().requestedTab).toBe('reconstruct')
    expect(row('Footprints').getAllByRole('link')).toHaveLength(3)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Share link' })).toBeNull()
    expect(screen.getByRole('region', { name: 'Survey report' })).toBeTruthy()
  })

  it('say why there is nothing to take', async () => {
    server({ photos: [photo(1, null)], coverage: null })
    const { unmount } = show()
    await waitFor(() => expect(screen.getAllByText('No photo has a location')).toHaveLength(4))
    for (const name of ['Photo positions', 'Footprints', 'Coverage', 'WebODM']) {
      expect(row(name).getAllByRole<HTMLButtonElement>('button').every((one) => one.disabled)).toBe(true)
    }
    unmount()

    server({ coverage: null })
    show()
    expect(await screen.findByText('Not checked yet')).toBeTruthy()
    expect(row('Coverage').getByText(/Check it on the map in View first/)).toBeTruthy()
    expect(row('Footprints').getAllByRole('link')).toHaveLength(3)
    cleanup()

    // Located, but at an unknown height above the ground.
    server({ footprints: 0, coverage: null })
    show()
    await waitFor(() => expect(screen.getAllByText('No photo has a footprint')).toHaveLength(2))
    expect(row('Footprints').queryByRole('link')).toBeNull()
    expect(row('Coverage').queryByText(/Check it on the map/)).toBeNull()
    expect(row('WebODM').getByRole<HTMLButtonElement>('button').disabled).toBe(false)
  })

  it('of a drive cannot be taken yet, and nothing is asked for them', async () => {
    server({ source: 'tesla' })
    const asked = vi.mocked(fetch).mock.calls
    show()
    expect(await screen.findByText('A drive’s scene cannot be exported yet')).toBeTruthy()
    expect(asked.map(([url]) => url).filter((url) => url !== '/sessions/7' && url !== '/sessions')).toEqual([])
    await userEvent.click(button('Open View'))
    expect(useMapStore.getState().requestedTab).toBe('splat')
  })

  it('need a session', async () => {
    useMapStore.setState({ selectedSessionId: null })
    show()
    await userEvent.click(button('Open Overview'))
    expect(useMapStore.getState().requestedTab).toBe('overview')
  })
})

describe('files that are made when asked', () => {
  it.each([
    ['Mesh', 'Make mesh', '/reconstruction/5/mesh', 'mesh', { mesh_status: 'complete', mesh_glb_path: 'm.glb' }, 'GLB'],
    ['Orthomosaic', 'Make GeoTIFF', '/export/reconstructions/5/orthomosaic', 'ortho', { ortho_status: 'complete' }, 'GeoTIFF'],
  ] as const)('%s: being made, then there', async (name, make, path, kind, done, file) => {
    const state = server({ post: { [path]: () => {
      state[kind] = { 5: { [`${kind}_status`]: 'pending' } }
      return jsonResponse({}, 202)
    } } })
    const { client } = show()
    await (await rowOnceThere(name)).findByText('Not made yet')
    await userEvent.click(button(make))
    expect(await row(name).findByText('Being made…')).toBeTruthy()
    expect(button(make).disabled).toBe(true)
    expect(screen.getByRole('progressbar', { name: `${name} of run 5` }).getAttribute('aria-valuenow')).toBeNull()
    expect(state.sent.map(({ url }) => url)).toEqual([path])

    state[kind] = { 5: done }
    await client.invalidateQueries({ queryKey: [`${kind}-status`, 5] })
    expect(await row(name).findByRole('link', { name: file })).toBeTruthy()
    expect(row(name).getByRole('status').textContent).toBe('Ready')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('say why they failed and can be made again', async () => {
    const state = server({
      mesh: { 5: { mesh_status: 'failed', mesh_error: 'No surface found' } },
      post: { '/export/reconstructions/5/orthomosaic': () => jsonResponse({ detail: 'No free space' }, 422) },
    })
    show()
    expect((await (await rowOnceThere('Mesh')).findByRole('alert')).textContent).toBe('No surface found')
    expect(button('Make mesh').disabled).toBe(false)
    await userEvent.click(button('Make GeoTIFF'))
    expect((await row('Orthomosaic').findByRole('alert')).textContent).toBe('No free space')
    expect(button('Make GeoTIFF').disabled).toBe(false)
    expect(state.sent).toHaveLength(1)
  })

  it('Potree files say where they are, or what is missing', async () => {
    const state = server({ post: { '/reconstruction/5/potree': () => jsonResponse({ detail: 'PotreeConverter is not available.' }, 422) } })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Make Potree files' }))
    expect((await row('Point cloud').findByRole('alert')).textContent).toBe('PotreeConverter is not available.')
    state.post['/reconstruction/5/potree'] = () => jsonResponse({ output_dir: 'exports/5/potree' })
    await userEvent.click(button('Make Potree files'))
    expect(await screen.findByText('The Potree files are in exports/5/potree')).toBeTruthy()
    expect(row('Point cloud').queryByRole('alert')).toBeNull()
  })

  it('the table for WebODM is fetched once it is made, and can be fetched again', async () => {
    const zip = 'webodm_georeferencing_csv_7.zip'
    const href = '/export/webodm-georeferencing-csv/download?session_id=7'
    const clicked: unknown[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push([this.getAttribute('href'), this.download])
    })
    server({ post: { '/export/webodm-georeferencing-csv?session_id=7': () => jsonResponse({ zip_path: `/srv/${zip}`, image_count: 10 }) } })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'CSV, zipped' }))
    expect((await screen.findByRole('link', { name: 'Download again' })).getAttribute('href')).toBe(href)
    expect(clicked).toEqual([[href, zip]])
    expect(row('WebODM').getByText('10 photos saved')).toBeTruthy()
  })
})

describe('the photo positions', () => {
  it('have the public property names and leave out photos without a location', async () => {
    const parts: BlobPart[][] = []
    const NativeBlob = globalThis.Blob
    vi.stubGlobal('Blob', class extends NativeBlob {
      constructor(blobParts: BlobPart[] = [], options?: BlobPropertyBag) {
        super(blobParts, options)
        parts.push(blobParts)
      }
    })
    const NativeURL = globalThis.URL
    vi.stubGlobal('URL', class extends NativeURL {
      static createObjectURL = vi.fn(() => 'blob:positions')
      static revokeObjectURL = vi.fn()
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    server({ photos: [photo(1), photo(2, null)] })
    show()
    await userEvent.click((await rowOnceThere('Photo positions')).getByRole('button'))
    expect(await screen.findByText('1 photo saved')).toBeTruthy()
    const geojson = JSON.parse(String(parts[0]![0]))
    expect(geojson.type).toBe('FeatureCollection')
    expect(geojson.features).toHaveLength(1)
    expect(geojson.features[0].geometry).toEqual({ type: 'Point', coordinates: [2, 1] })
    expect(Object.keys(geojson.features[0].properties).sort()).toEqual(exportSchemas.geojson.frames)
    expect(geojson.features[0].properties).toEqual({ filename: '1.jpg', altitude_m: null, flag: null, usable: null })
  })

  it('are read again, and a failure is told as one', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const state = server()
    show()
    const save = (await rowOnceThere('Photo positions')).getByRole('button')
    await waitFor(() => expect(row('Footprints').getAllByRole('link')).toHaveLength(3))
    state.photos = jsonResponse({ detail: 'Database is locked' }, 400)
    await userEvent.click(save)
    expect((await row('Photo positions').findByRole('alert')).textContent).toBe('Database is locked')
    state.photos = []
    await userEvent.click(save)
    await waitFor(() => expect(row('Photo positions').getByRole('alert').textContent).toBe('No photo has a location.'))
    expect(click).not.toHaveBeenCalled()
  })
})

describe('the survey report', () => {
  it('shows the picture of the run, or the first good photo', async () => {
    server({ jobs: [run(5, { picture: '/reconstruction/5/thumbnail' })] })
    const { unmount } = show()
    const report = await screen.findByRole('region', { name: 'Survey report' })
    expect(report.querySelector('img')?.getAttribute('src')).toBe('/reconstruction/5/thumbnail')
    expect(within(report).getByRole('link', { name: 'Open or print' }).getAttribute('target')).toBe('_blank')
    unmount()

    server({ photos: [{ ...photo(1), usable: false }, { ...photo(2), usable: true }] })
    show()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Survey report' }).querySelector('img')?.getAttribute('src')).toBe('/images/2/thumb'))
  })
})

describe('share links', () => {
  const CREATE = '/export/reconstructions/5/share-link'
  const made = () => jsonResponse({ share_token: 'tfm_new-token', share_link_id: 21, reconstruction_id: 5, session_id: 7, expires_at: '2099-01-01T00:00:00+00:00', password_protected: false }, 201)

  it('are created with the session’s name as title, once for two presses', async () => {
    let finish = () => {}
    const state = server({ post: { [CREATE]: () => new Promise<Response>((resolve) => {
      finish = () => { state.links = [link(21)]; resolve(made()) }
    }) } })
    show()
    const title = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Title on the page' })
    expect(title.value).toBe('Bridge survey')
    await userEvent.dblClick(button('Create link'))
    await waitFor(() => expect(button('Create link').disabled).toBe(true))
    await userEvent.click(button('Create link'))
    finish()
    expect(await screen.findByText(/\/view\/share\/tfm_new-token$/)).toBeTruthy()
    expect(state.sent).toEqual([{ url: CREATE, body: { title: 'Bridge survey' } }])
    expect(await screen.findByRole('button', { name: 'Revoke link 21' })).toBeTruthy()
    expect(button('Create link').disabled).toBe(false)
  })

  it('take another title and a password, which is forgotten afterwards', async () => {
    const state = server({ post: { [CREATE]: made } })
    show()
    const title = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Title on the page' })
    await userEvent.clear(title)
    expect(title.value).toBe('')
    await userEvent.type(title, 'For the owner')
    await userEvent.type(screen.getByLabelText('Password, if you want one'), 'river{Enter}')
    await screen.findByText(/tfm_new-token$/)
    expect(state.sent[0]!.body).toEqual({ title: 'For the owner', password: 'river' })
    expect(screen.getByLabelText<HTMLInputElement>('Password, if you want one').value).toBe('')
    expect(title.value).toBe('For the owner')
  })

  it('say what went wrong and can be tried again', async () => {
    server({ post: { [CREATE]: () => jsonResponse({ detail: 'Share signing unavailable' }, 503) } })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Create link' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The link was not created. Share signing unavailable')
    expect(button('Create link').disabled).toBe(false)
    expect(screen.queryByText(/\/view\/share\//)).toBeNull()
  })

  it.each(['localhost', '127.0.0.1', '192.0.2.1'])('are copied whole on %s with the keyboard', async (host) => {
    const origin = `http://${host}:8000`
    vi.stubGlobal('location', new URL(origin))
    const user = userEvent.setup()
    server({ post: { [CREATE]: made } })
    show()
    await user.click(await screen.findByRole('button', { name: 'Create link' }))
    const copy = await screen.findByRole('button', { name: 'Copy link' })
    expect(Boolean(screen.queryByText(/opens only on this computer/))).toBe(host !== '192.0.2.1')
    expect(document.activeElement).toBe(copy)
    await user.keyboard('{Enter}')
    expect(await navigator.clipboard.readText()).toBe(`${origin}/view/share/tfm_new-token`)
    expect(useToast.getState().toasts.at(-1)?.message).toBe('Link copied')
  })

  it('are selected to copy on HTTP without the Clipboard API', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined })
    const copy = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy })
    try {
      server({ post: { [CREATE]: made } })
      show()
      await user.click(await screen.findByRole('button', { name: 'Create link' }))
      await user.click(await screen.findByRole('button', { name: 'Copy link' }))
      expect(copy).toHaveBeenCalledWith('copy')
      expect(window.getSelection()?.toString()).toBe(`${location.origin}/view/share/tfm_new-token`)
    } finally {
      Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('stay on the screen when copying is refused', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Denied'))
    server({ post: { [CREATE]: made } })
    show()
    await user.click(await screen.findByRole('button', { name: 'Create link' }))
    await user.click(await screen.findByRole('button', { name: 'Copy link' }))
    expect(useToast.getState().toasts.at(-1)?.message).toContain('Could not copy')
    expect(screen.getByText(/tfm_new-token$/)).toBeTruthy()
  })

  it('of every run are listed while they open, with title, run and end', async () => {
    server({
      jobs: [run(5), run(6)],
      links: [
        link(30, { password_protected: true }), link(33, { reconstruction_id: 6, title: null }),
        link(31, { revoked_at: '2026-09-29T13:00:00+00:00' }), link(32, { expires_at: '2020-01-01T00:00:00+00:00' }),
      ],
    })
    show()
    const list = await screen.findByRole('list', { name: 'Links that still open' })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2))
    const ends = `ends ${formatDay('2099-01-01T00:00:00+00:00')}`
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      `Link 33, ${ends}Run 6Revoke`, `Link 30, ${ends}Bridge, Run 5, with a passwordRevoke`,
    ])
  })

  it('are revoked after a question, together with their address', async () => {
    const REVOKE = '/export/reconstructions/5/share-links/21/revoke'
    const state = server({ links: [link(12)], post: {
      [CREATE]: () => { state.links = [link(12), link(21)]; return made() },
      [REVOKE]: () => { state.links = [link(12)]; return jsonResponse(link(21, { revoked_at: '2026-09-30T08:00:00+00:00' })) },
    } })
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Create link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke link 21' }))
    expect(within(screen.getByRole('alertdialog')).getByText(/can no longer open the page about run 5/)).toBeTruthy()
    expect(state.sent).toHaveLength(1)
    await userEvent.click(button('Revoke link'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke link 21' })).toBeNull())
    expect(screen.queryByText(/tfm_new-token/)).toBeNull()
    expect(button('Revoke link 12')).toBeTruthy()
    expect(state.sent[1]!.url).toBe(REVOKE)
  })
})
