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
let session: { name: string } | null

function Watcher() { useJobCompletionNotifications(); return null }
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  mockApi((url) => (url === '/jobs/' ? jsonResponse(jobs) : jsonResponse(session, session ? 200 : 404)))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('asks for the list of sessions again as soon as a run ends', async () => {
  session = { name: 'Barn roof' }
  jobs = [run({})]
  const { client } = renderWithQuery(<Watcher />)
  client.setQueryData(['sessions', null], [])
  const old = () => client.getQueryState(['sessions', null])?.isInvalidated
  await wait(3100)
  expect(old()).toBe(false)
  jobs = [run({ status: 'complete' })]
  await wait(3100)
  expect(old()).toBe(true)
})

it('names the run being worked on, else a queued one', () => {
  expect(liveRunTitle([run({ status: 'pending' }), run({})])).toBe('42% Training')
  expect(liveRunTitle([run({ status: 'pending' }), run({ status: 'complete' })])).toBe('Queued')
  expect(liveRunTitle([run({ status: 'failed' })])).toBeNull()
})

it.each([
  [{ name: 'Barn roof' }, 'Barn roof: run 3 failed'],
  // Even if its session cannot be read.
  [null, 'Session 1: run 3 failed'],
])('changes the title of a hidden tab when the run ends, until the tab is looked at', async (answer, words) => {
  session = answer
  hidden = false
  jobs = [run({})]
  renderWithQuery(<Watcher />)
  await wait(10)
  expect(document.title).toBe('42% Training · Telemetry Frame Mapper')

  hidden = true
  jobs = [run({ status: 'failed' })]
  await wait(3100)
  expect(document.title).toBe(`${words} · Telemetry Frame Mapper`)

  hidden = false
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(document.title).toBe('Telemetry Frame Mapper')
})
