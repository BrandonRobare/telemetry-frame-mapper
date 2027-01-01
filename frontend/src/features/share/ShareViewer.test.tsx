// @vitest-environment jsdom
// level: component; area: export-share
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import App from '../../App'
import { formatDay } from '../../shared/utils/day'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { FakeViewer, library, sceneFile, viewers } from '../../test/splatLibrary'
import type { ShareViewerPayload } from '../../types/api'

vi.mock('@mkkellogg/gaussian-splats-3d', async () => (await import('../../test/splatLibrary')).library)

const TOKEN = 'tfm_share_token'
const FLOWN = '2026-10-14T09:30:00+00:00'
const MADE = '2026-12-26T18:00:00+00:00'

const PAGE: ShareViewerPayload = {
  title: 'North field, October', flown_at: FLOWN, finished_at: MADE, picture: '/share/5/picture',
  reconstruction_id: 5, session_id: 7, status: 'complete',
  frames_used: 71, frames_registered: 69, gaussian_count: 1_234_567, psnr: 28.123, ssim: 0.951,
  artifacts: {
    splat: '/share/5/splat?lod=full', splat_preview: '/share/5/splat?lod=preview',
    pointcloud: '/share/5/pointcloud', mesh_glb: '/share/5/mesh?format=glb', mesh_obj: null,
  },
  legacy_token_required: false,
}
const LOCKED = () => jsonResponse({ detail: 'For people, and may change', code: 'share_password_required' }, 401)

let page: () => Response
let unlock: (password: string) => Response
let asked: ReturnType<typeof mockApi>
beforeEach(() => {
  viewers.length = 0
  library.Viewer = FakeViewer
  window.history.pushState({}, '', `/view/share/${TOKEN}`)
  page = () => jsonResponse(PAGE)
  asked = mockApi((url, init) => {
    if (url === `/share/token/${TOKEN}`) return page()
    if (url === `/share/token/${TOKEN}/unlock`) return unlock((JSON.parse(String(init.body)) as { password: string }).password)
    if (url.includes('lod=preview')) return sceneFile(100_000)
    if (url.includes('lod=full')) return sceneFile(1_000_000)
    throw new Error(`Unexpected request: ${url}`)
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.pushState({}, '', '/') })

const open = (changes: Partial<ShareViewerPayload> = {}) => {
  page = () => jsonResponse({ ...PAGE, ...changes })
  return renderWithQuery(<App />)
}
const ready = () => screen.findByRole('button', { name: 'How to move' })
const picture = () => document.querySelector('img')?.getAttribute('src')
const files = () => Object.fromEntries(
  screen.getAllByRole('link', { hidden: true }).filter((link) => link.hasAttribute('download')).map((link) => [link.textContent, link.getAttribute('href')]),
)
const about = () => Object.fromEntries(
  [...document.querySelectorAll('dt')].map((name) => [name.textContent, name.nextElementSibling!.textContent]),
)

describe('the page behind a link', () => {
  it('has the title and the flight date above the scene, which comes from the link itself', async () => {
    let loaded = () => {}
    library.Viewer = class extends FakeViewer {
      addSplatScene = vi.fn((file: Request) => {
        this.url = String(file)
        return new Promise<void>((resolve) => { loaded = resolve })
      })
    }
    open()
    expect(await screen.findByRole('heading', { level: 1, name: 'North field, October' })).toBeTruthy()
    expect(screen.getByText(`Flown ${formatDay(FLOWN)}`)).toBeTruthy()
    expect(document.title).toBe('North field, October')
    expect(screen.getByRole('status').textContent).toBe('Loading the scene…')
    expect(picture()).toBe('/share/5/picture')
    await waitFor(() => expect(viewers).toHaveLength(1))
    loaded()
    await ready()
    expect(picture()).toBeUndefined()
    expect(viewers.map((viewer) => viewer.url)).toEqual(['/share/5/splat?lod=preview'])
    expect(await screen.findByText('Preview: 10% of the scene')).toBeTruthy()

    await userEvent.click(screen.getByRole('button', { name: 'Load all, 64.9 MB' }))
    await waitFor(() => expect(viewers[0]!.download?.url).toBe('/share/5/splat?lod=full'))
    act(() => viewers[0]!.download!.finish())
    expect(await screen.findByText('Full scene')).toBeTruthy()
  })

  it('asks for nothing but what the link is about', async () => {
    open()
    await screen.findByText('Preview: 10% of the scene')
    expect(asked.mock.calls.map(([url]) => url).filter((url) => !url.startsWith('/share/'))).toEqual([])
  })

  it('keeps the numbers folded', async () => {
    open()
    await ready()
    expect(about()).toEqual({})
    await userEvent.click(screen.getByRole('button', { name: 'About this scene' }))
    expect(about()).toEqual({
      Photos: '71', Placed: '69', Made: formatDay(MADE),
      Gaussians: '1,234,567', 'Pixel accuracy (PSNR)': '28.1 dB', 'Likeness (SSIM)': '0.95',
    })
    await userEvent.click(screen.getByRole('button', { name: 'Close About this scene' }))
    expect(about()).toEqual({})
  })

  it('says how to move, and goes back to the first view', async () => {
    open()
    await userEvent.click(await ready())
    expect(screen.getByRole('region', { name: 'How to move' }).textContent).toContain('Drag to turn')
    const scene = screen.getByRole('application', { name: '3D scene' })
    const start = viewers[0]!.camera.position.toArray()
    fireEvent.keyDown(scene, { key: '+' })
    expect(viewers[0]!.camera.position.toArray()).not.toEqual(start)
    await userEvent.click(screen.getByRole('button', { name: 'Reset view' }))
    expect(viewers[0]!.camera.position.toArray()).toEqual(start)
    expect(document.activeElement).toBe(scene)
  })

  it('offers every file there is', async () => {
    open()
    await ready()
    expect(files()).toEqual({
      '3D scene (PLY)': '/share/5/splat?lod=full', 'Point cloud (LAS)': '/share/5/pointcloud', 'Mesh (GLB)': '/share/5/mesh?format=glb',
    })
    cleanup()
    open({ artifacts: { ...PAGE.artifacts, splat: null, pointcloud: null, mesh_glb: null } })
    expect(await screen.findByText('Preview of the scene')).toBeTruthy()
    expect(asked.mock.calls.filter(([url]) => !url)).toEqual([]) // no address, no question
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Load all/ })).toBeNull()
  })

  it('shows the full scene where there is no smaller one', async () => {
    open({ artifacts: { ...PAGE.artifacts, splat_preview: null } })
    expect(await screen.findByText('Full scene')).toBeTruthy()
    expect(viewers.map((viewer) => viewer.url)).toEqual(['/share/5/splat?lod=full'])
    expect(screen.queryByRole('button', { name: /^Load all/ })).toBeNull()
  })

  it('shows the picture and the files without a scene', async () => {
    open({ artifacts: { ...PAGE.artifacts, splat: null, splat_preview: null } })
    expect(await screen.findByText('There is no 3D scene on this page.')).toBeTruthy()
    expect(picture()).toBe('/share/5/picture')
    expect(Object.keys(files())).toEqual(['Point cloud (LAS)', 'Mesh (GLB)'])
    expect(screen.queryByRole('button', { name: 'How to move' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'About the photos' }))
    expect(about()).toMatchObject({ Photos: '71' })
    expect(viewers).toEqual([])
  })

  it('keeps the picture and the files when the scene cannot be opened', async () => {
    library.Viewer = class extends FakeViewer {
      addSplatScene = vi.fn(async () => { throw new Error('Error creating WebGL context.') })
    }
    open()
    expect((await screen.findByRole('alert')).textContent).toBe('The scene could not be opened in this browser. You can still download it.')
    expect(picture()).toBe('/share/5/picture')
    expect(files()).toHaveProperty('3D scene (PLY)')
    expect(screen.queryByRole('application')).toBeNull()
  })

  it('shows no name and no date where the link has none', async () => {
    open({ title: null, flown_at: null, picture: null })
    expect(await screen.findByRole('heading', { level: 1, name: 'Shared scene' })).toBeTruthy()
    expect(screen.queryByText(/Flown/)).toBeNull()
    expect(document.title).toBe('Shared scene')
  })

  it('gives an old signed link its token in every address', async () => {
    open({ title: null, flown_at: null, legacy_token_required: true })
    await ready()
    expect(viewers[0]!.url).toBe(`/share/5/splat?lod=preview&token=${TOKEN}`)
    expect(files()['Point cloud (LAS)']).toBe(`/share/5/pointcloud?token=${TOKEN}`)
  })
})

describe('a link with a password', () => {
  const typeAndOpen = async (password: string) => {
    await userEvent.type(await screen.findByLabelText('Password'), password)
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
  }

  it('tells nothing before it is entered', async () => {
    page = LOCKED
    renderWithQuery(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'This page has a password' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByLabelText('Password'))
    expect(document.title).toBe('Shared scene')
    expect(document.body.textContent).not.toMatch(/North field|Flown|Reconstruction|401/)
    expect(picture()).toBeUndefined()
  })

  it('opens with the right one, and says when it is wrong', async () => {
    page = LOCKED
    unlock = (password) => {
      if (password !== 'secret') return jsonResponse({ detail: 'This is not the right password.' }, 403)
      page = () => jsonResponse(PAGE)
      return new Response(null, { status: 204 })
    }
    renderWithQuery(<App />)
    await typeAndOpen('guess')
    await screen.findByText('This is not the right password.')
    const field = screen.getByLabelText('Password')
    expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent).toBe('This is not the right password.')
    await userEvent.clear(field)
    await typeAndOpen('secret')
    expect(await screen.findByRole('heading', { level: 1, name: 'North field, October' })).toBeTruthy()
    // The form is gone, and with it the place of the keyboard.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('main')))
  })

  it('says so when the browser does not keep it', async () => {
    page = LOCKED
    unlock = () => new Response(null, { status: 204 })
    renderWithQuery(<App />)
    await typeAndOpen('secret')
    expect(await screen.findByText(/the browser did not keep it. Allow cookies/)).toBeTruthy()
  })
})

describe('a link that cannot be opened', () => {
  it.each([
    [410, 'This link has ended. Ask whoever sent it for a new one.'],
    [410, 'This link was taken back. Ask whoever sent it for a new one.'],
    [403, 'This link is not known here, or it has ended.'],
    [404, 'What this link showed is no longer here. Ask whoever sent it.'],
    [401, 'Without the code of a locked link, this is no question for a password.'],
  ])('says why, %i: %s', async (status, detail) => {
    page = () => jsonResponse({ detail }, status)
    renderWithQuery(<App />)
    const main = within(await screen.findByRole('main'))
    expect(await main.findByText(detail)).toBeTruthy()
    expect(main.getByRole('heading', { level: 1, name: 'This link cannot be opened' })).toBeTruthy()
    expect(document.body.textContent).not.toContain(String(status))
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(asked).toHaveBeenCalledOnce() // a refusal stays one
  })

  it('says so when a part of the address is missing', async () => {
    window.history.pushState({}, '', '/view/share/')
    renderWithQuery(<App />)
    expect(await screen.findByText(/A part of its address is missing/)).toBeTruthy()
    expect(asked).not.toHaveBeenCalled()
  })

  it('can be tried again when the server has a problem', async () => {
    page = () => jsonResponse({ detail: 'Internal Server Error' }, 500)
    renderWithQuery(<App />)
    expect(await screen.findByRole('heading', { level: 1, name: 'This page could not be loaded' })).toBeTruthy()
    page = () => jsonResponse(PAGE)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'North field, October' })).toBeTruthy()
  })
})
