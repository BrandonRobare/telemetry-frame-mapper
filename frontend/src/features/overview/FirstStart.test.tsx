// level: component; area: platform-ops
import '../../test/dialog'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import FirstStart from './FirstStart'
import Shell from '../../shared/navigation/Shell'
import { asksForRuns, jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { computer, program } from '../../test/computer'
import { listed } from '../../test/sessions'
import { settingsFixture } from '../../test/settings'
import { useMapStore } from '../../shared/stores/mapStore'
import { useSettingsStore } from '../settings/settingsStore'
import type { SystemResources } from '../../types/api'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null, requestedTab: null })
  useSettingsStore.setState({ lastActiveTab: null })
})

const trainer = { ...computer.accelerator, splat_backend_available: true }
const tools = [program('ffmpeg', { label: 'FFmpeg' }), program('exiftool'), program('colmap'), program('torch', { available: false })]

function show(answer: Partial<SystemResources>, onImport?: () => void) {
  mockApi((url) => jsonResponse(url === '/system/resources' ? { ...computer, tools, accelerator: trainer, ...answer } : null))
  renderWithQuery(<FirstStart onImport={onImport} />)
}

it('offers photos or clips, and says what happens after that', async () => {
  const onImport = vi.fn()
  show({}, onImport)
  expect(screen.getByText('Telemetry Frame Mapper')).toBeTruthy()
  expect(screen.getByRole('heading', { level: 1, name: 'Start with a folder of pictures' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Choose a photo folder' }))
  await userEvent.click(screen.getByRole('button', { name: 'Choose a clip folder' }))
  expect(onImport.mock.calls).toEqual([['drone'], ['tesla']])
  expect(screen.getAllByRole('listitem').map((li) => within(li).getByRole('heading', { level: 3 }).textContent))
    .toEqual(['Import', 'Review', 'Align', 'Train', 'View', 'Export'])
})

it.each([
  ['Ready: FFmpeg, ExifTool, COLMAP and the trainer were found.', {}],
  ['Missing: COLMAP and the trainer.', {
    accelerator: computer.accelerator, tools: [...tools.slice(0, 2), program('colmap', { available: false })],
  }],
  // It has a COLMAP and a trainer of its own.
  ['Ready: FFmpeg and ExifTool were found.', {
    remote_worker_enabled: true, accelerator: computer.accelerator, tools: [...tools.slice(0, 2), program('colmap', { available: false })],
  }],
] as const)('says "%s"', async (text, answer) => {
  show(answer as Partial<SystemResources>)
  expect(await screen.findByText(text)).toBeTruthy()
  const remote = 'remote_worker_enabled' in answer
  expect(!!screen.queryByText(/and on your remote worker\. Nothing is uploaded/)).toBe(remote)
  const help = screen.queryByRole('button', { name: 'What for, and how to install' })
  expect(!!help).toBe(text.startsWith('Missing'))
  if (help) {
    await userEvent.click(help)
    expect(useMapStore.getState().requestedTab).toBe('jobs')
  }
})

it('is what an app without any session opens with, in a bar without session places', async () => {
  let sessions = [] as ReturnType<typeof listed>[]
  mockApi((url) => jsonResponse(
    url === '/projects' ? []
      : url.endsWith('/sessions') ? sessions
        : url === '/sessions/4' ? sessions[0]
          : url === '/settings' ? settingsFixture
            : asksForRuns(url) || url.startsWith('/images') ? [] : null))
  window.history.replaceState(null, '', '/?view=frames')
  const { client } = renderWithQuery(<Shell />)
  await screen.findByRole('heading', { level: 1, name: 'Start with a folder of pictures' })
  expect(window.location.search).toContain('view=overview')
  expect(screen.queryByRole('navigation', { name: 'Session' })).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Session', description: 'Import one to begin' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Import photos' })).toBeNull()

  await userEvent.click(screen.getByRole('button', { name: 'Choose a clip folder' }))
  expect(within(await screen.findByRole('dialog')).getByRole('radio', { name: 'Tesla Dashcam', checked: true })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

  sessions = [listed(4, 'Roof')]
  await client.invalidateQueries({ queryKey: ['sessions'] })
  expect(within(await screen.findByRole('navigation', { name: 'Session' })).getAllByRole('button')).toHaveLength(5)
  expect(screen.queryByRole('heading', { name: 'Start with a folder of pictures' })).toBeNull()
  // The screen that was asked for, now that there is something to show.
  await waitFor(() => expect(window.location.search).toContain('view=frames'))
})
