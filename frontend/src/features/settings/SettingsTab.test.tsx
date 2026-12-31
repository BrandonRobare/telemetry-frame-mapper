// level: component; area: platform-ops
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useMapStore } from '../../shared/stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { settingsFixture } from '../../test/settings'
import { fieldsOf, SECTION_IDS, SECTIONS } from './fields'
import SettingsTab from './SettingsTab'
import { useSettingsStore } from './settingsStore'

/** A server that keeps what it is sent. */
let kept: typeof settingsFixture
let sent: unknown[]
let refuse: string | null
beforeEach(() => { kept = structuredClone(settingsFixture); sent = []; refuse = null })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/') })

function merge(into: Record<string, unknown>, from: Record<string, unknown>) {
  for (const [key, value] of Object.entries(from)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) merge(into[key] as Record<string, unknown>, value as Record<string, unknown>)
    else into[key] = value
  }
}

function open(section = 'general') {
  window.history.replaceState({}, '', `/?section=${section}`)
  mockApi((url, init) => {
    if (url === '/auto-import/status') return jsonResponse({ enabled: true, running: true, roots: [{}, {}] })
    if (init.method === 'PATCH') {
      if (refuse) return jsonResponse({ detail: refuse }, 422)
      sent.push(JSON.parse(String(init.body)))
      merge(kept as unknown as Record<string, unknown>, sent.at(-1) as Record<string, unknown>)
    }
    if (url === '/settings/reset') kept = structuredClone(settingsFixture)
    return jsonResponse(kept)
  })
  return renderWithQuery(<SettingsTab />)
}

const goTo = (name: string) => userEvent.click(within(screen.getByRole('navigation', { name: 'Settings' })).getByRole('button', { name }))
const save = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Save' })
const words = (control: HTMLElement) => (control.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent)

it('names every field and ties what it means to it', async () => {
  open()
  await screen.findByLabelText('Map picture')
  for (const id of SECTION_IDS) {
    const section = SECTIONS[id]
    await goTo(section.label)
    expect(screen.getByRole('heading', { level: 1, name: section.label })).toBeTruthy()
    expect(window.location.search).toContain(`section=${id}`)
    const unused = screen.queryByText('Not used yet')
    expect(!!unused).toBe(!!section.unused || id === 'general')
    if (unused) await userEvent.click(unused)
    for (const { label, hint } of fieldsOf(section)) {
      const control = screen.getAllByLabelText(label)[0]!
      if (hint) expect(words(control), label).toContain(hint)
    }
  }
})

it('shows Save and Undo changes with the first change, sends only that, and takes them away', async () => {
  open('ingest')
  const blurry = await screen.findByLabelText<HTMLInputElement>('Blurry below')
  expect(save()).toBeNull()
  fireEvent.change(blurry, { target: { value: '90' } })
  await userEvent.click(save()!)
  await waitFor(() => expect(save()).toBeNull())
  expect(sent).toEqual([{ ingest: { blur_threshold: 90 } }])
  expect(blurry.value).toBe('90')
  expect(screen.queryByRole('button', { name: 'Undo changes' })).toBeNull()
  // The button that had the focus is gone.
  expect(document.activeElement?.textContent).toBe('Saved.')
  // Back to what it was is no change.
  fireEvent.change(blurry, { target: { value: '91' } })
  expect(save()).toBeTruthy()
  fireEvent.change(blurry, { target: { value: '90.0' } })
  expect(save()).toBeNull()
})

it('undoes', async () => {
  open('mission')
  const range = await screen.findByLabelText<HTMLInputElement>('Range of one battery (m)')
  fireEvent.change(range, { target: { value: '2500' } })
  await userEvent.click(screen.getByRole('button', { name: 'Undo changes' }))
  expect(range.value).toBe('3000')
  expect(save()).toBeNull()
  expect(sent).toEqual([])
})

it('says what is wrong and does not send it', async () => {
  open('render')
  const fps = await screen.findByLabelText('Frames per second')
  fireEvent.change(fps, { target: { value: '100' } })
  expect(fps.getAttribute('aria-invalid')).toBe('true')
  expect(words(fps)).toEqual(['Write 60 or less.'])
  expect(save()!.disabled).toBe(true)
  expect(words(save()!)).toEqual(['Check “Frames per second” first.'])
  fireEvent.submit(fps.closest('form')!)
  // It is also said from another section.
  await goTo('Plan')
  expect(words(save()!)).toEqual(['Check “Frames per second” in Video and pictures first.'])
  expect(sent).toEqual([])
})

it('keeps the changes while another section is open, and saves them all', async () => {
  open('render')
  fireEvent.change(await screen.findByLabelText('Frames per second'), { target: { value: '24' } })
  await goTo('Training')
  const [quick] = screen.getAllByLabelText('Gaussians, at most')
  fireEvent.change(quick!, { target: { value: '400000' } })
  expect(words(save()!)).toEqual(['This includes your changes in Video and pictures.'])
  await userEvent.click(save()!)
  await waitFor(() => expect(save()).toBeNull())
  // Not the iterations: they come from what this computer can do (#820).
  expect(sent).toEqual([{ render: { flythrough_fps: 24 }, reconstruction: { presets: { quick: { max_gaussians: 400000 } } } }])
})

it('keeps the changes when the server refuses them', async () => {
  refuse = 'storage paths cannot point at root, home, or system directories'
  open()
  const imports = await screen.findByLabelText<HTMLInputElement>('Imports')
  fireEvent.change(imports, { target: { value: '/etc' } })
  await userEvent.click(save()!)
  expect((await screen.findByRole('alert')).textContent).toBe(refuse)
  expect(imports.value).toBe('/etc')
  expect(save()!.disabled).toBe(false)
})

it('asks before it resets all, and drops what was not saved', async () => {
  open('ingest')
  fireEvent.change(await screen.findByLabelText('Dark below'), { target: { value: '10' } })
  await goTo('Reset all')
  const dialog = screen.getByRole('alertdialog')
  expect(dialog.textContent).toContain('cannot be undone')
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
  await userEvent.click(within(dialog).getByRole('button', { name: 'Reset all settings' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(screen.getByLabelText<HTMLInputElement>('Dark below').value).toBe('50')
  expect(save()).toBeNull()
})

it('changes what only the browser keeps at once', async () => {
  open()
  await userEvent.click(await screen.findByRole('radio', { name: 'Light' }))
  expect(document.documentElement.dataset.theme).toBe('light')
  await userEvent.click(screen.getByRole('radio', { name: 'As computer' }))
  expect(useMapStore.getState().theme).toBe('system')
  // jsdom has no matchMedia, so the computer counts as not light.
  expect(document.documentElement.dataset.theme).toBe('dark')
  await userEvent.click(screen.getByLabelText('Less motion'))
  await userEvent.selectOptions(screen.getByLabelText('First screen'), 'Activity')
  await userEvent.click(screen.getByText('Not used yet'))
  await userEvent.selectOptions(screen.getByLabelText('Units'), 'Metres')
  fireEvent.change(screen.getByLabelText('Decimal places'), { target: { value: '4' } })
  await userEvent.selectOptions(screen.getByLabelText('Coordinates'), 'Degrees, minutes, seconds')
  expect(screen.queryByLabelText('Decimal places')).toBeNull()
  expect(useSettingsStore.getState()).toMatchObject({ reducedMotion: true, firstScreen: 'jobs', units: 'meters', coordPrecision: 4, coordFormat: 'dms' })
  await userEvent.selectOptions(screen.getByLabelText('First screen'), 'The one used last')
  expect(useSettingsStore.getState().firstScreen).toBeNull()
  expect(save()).toBeNull()
})

it('says whether photos are imported on their own', async () => {
  open('ingest')
  expect(await screen.findByText('On, for 2 folders')).toBeTruthy()
})

it('offers only to try again until the settings arrive, and keeps the form when they cannot be read again', async () => {
  let down = true
  mockApi(() => (down ? jsonResponse({}, 503) : jsonResponse(settingsFixture)))
  const { client } = renderWithQuery(<SettingsTab />)
  expect(screen.queryByLabelText('Map picture')).toBeNull()
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reset all' }).disabled).toBe(true)
  down = false
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await userEvent.selectOptions(await screen.findByLabelText('Map picture'), 'OpenStreetMap')
  down = true
  await client.invalidateQueries({ queryKey: ['settings'] })
  await screen.findByRole('button', { name: 'Try again' })
  expect(screen.getByDisplayValue('OpenStreetMap')).toBeTruthy()
  expect(save()!.matches(':disabled')).toBe(true)
})
