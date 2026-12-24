// level: component; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import GeneralSettings from './GeneralSettings'
import MissionPlanningSettings from './MissionPlanningSettings'
import ReconstructionSettings from './ReconstructionSettings'
import RenderExportSettings from './RenderExportSettings'
import SplatSettings from './SplatSettings'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { settingsFixture } from '../../test/settings'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each([
  { name: 'General', Component: GeneralSettings, current: 'EPSG:32617', invalid: 'invalid', error: 'Target CRS must look like EPSG:32617', advanced: false },
  { name: 'Mission', Component: MissionPlanningSettings, current: '0.7', invalid: '2', error: 'Side overlap must be less than 1', advanced: false },
  { name: 'Reconstruction', Component: ReconstructionSettings, current: '8', invalid: '0', error: 'COLMAP threads must be greater than 0', advanced: true },
  { name: 'Render', Component: RenderExportSettings, current: '30', invalid: '100', error: 'Flythrough FPS must be at most 60', advanced: false },
  { name: 'Splat', Component: SplatSettings, current: '1250', invalid: '0', error: 'Iterations must be greater than 0', advanced: false },
])('$name shows a validation error and blocks PATCH for invalid input', async ({ Component, current, invalid, error, advanced }) => {
  const fetchMock = mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<Component />)
  if (advanced) await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  const input = await screen.findByDisplayValue(current)
  await userEvent.clear(input)
  await userEvent.type(input, invalid)
  expect(screen.getByText(error)).toBeTruthy()
  const save = screen.getByRole('button', { name: 'Save changes' })
  expect((save as HTMLButtonElement).disabled).toBe(true)
  await userEvent.click(save)
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false)
})

it.each([
  { name: 'General', Component: GeneralSettings, advanced: false, controls: ['Default Landing Tab', 'Units', 'Coordinate Format', 'Decimal places', 'Default Basemap', 'Target CRS', 'Data Directory'] },
  { name: 'Mission', Component: MissionPlanningSettings, advanced: false, controls: ['Default Altitude (ft)', 'Flight Log Tolerance (s)'] },
  { name: 'Reconstruction', Component: ReconstructionSettings, advanced: true, controls: ['Default Preset', 'COLMAP Threads', 'SIFT Max Features', 'Feature Matcher', 'Camera Model'] },
  { name: 'Render', Component: RenderExportSettings, advanced: true, controls: ['Flythrough FPS', 'LOD Medium Ratio'] },
  { name: 'Splat', Component: SplatSettings, advanced: false, controls: ['Iterations'] },
])('$name names every control with its label', async ({ Component, advanced, controls }) => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<Component />)
  if (advanced) await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
  for (const label of controls) expect((await screen.findAllByLabelText(label)).length).toBeGreaterThan(0)
})

it('ties a validation error and hint to the control', async () => {
  mockApi(() => jsonResponse(settingsFixture))
  renderWithQuery(<MissionPlanningSettings />)
  const input = await screen.findByLabelText('Side Overlap')
  await userEvent.clear(input)
  await userEvent.type(input, '2')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  const described = input.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!.textContent)
  expect(described).toEqual(['0-1 (e.g. 0.70 = 70%)', 'Side overlap must be less than 1'])
})
