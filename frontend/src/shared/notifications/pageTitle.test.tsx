// @vitest-environment jsdom
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import type { Job } from '../../types/api'
import { liveRunTitle } from './jobNotifications'
import { useJobCompletionNotifications } from './useJobCompletionNotifications'

const run = (over: Partial<Job>) => ({
  id: 3, session_id: 1, status: 'running_gsplat', preset: 'quick', progress_pct: 42.7, frames_used: 9, ...over,
}) as Job
let hidden = false
let jobs: Job[] = []

function Watcher() { useJobCompletionNotifications(); return null }
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  mockApi(() => jsonResponse(jobs))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('names the run being worked on, else a queued one', () => {
  expect(liveRunTitle([run({ status: 'pending' }), run({})])).toBe('42% Training')
  expect(liveRunTitle([run({ status: 'pending' }), run({ status: 'complete' })])).toBe('Queued')
  expect(liveRunTitle([run({ status: 'failed' })])).toBeNull()
})

it('changes the title of a hidden tab when the run ends, until the tab is looked at', async () => {
  hidden = false
  jobs = [run({})]
  renderWithQuery(<Watcher />)
  await wait(10)
  expect(document.title).toBe('42% Training · Telemetry Frame Mapper')

  hidden = true
  jobs = [run({ status: 'failed' })]
  await wait(3100)
  expect(document.title).toBe('Reconstruction #3 failed · Telemetry Frame Mapper')

  hidden = false
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(document.title).toBe('Telemetry Frame Mapper')
})
