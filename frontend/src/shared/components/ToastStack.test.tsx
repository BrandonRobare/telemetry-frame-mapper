// level: component; area: frontend-shared
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastStack } from './ToastStack'
import { useToast } from '../hooks/useToast'

beforeEach(() => useToast.setState({ toasts: [] }))
afterEach(() => { cleanup(); vi.useRealTimers() })

const add = (...args: Parameters<ReturnType<typeof useToast.getState>['addToast']>) =>
  act(() => useToast.getState().addToast(...args))

it('has both live regions in place before any toast, so the first one is announced', () => {
  render(<ToastStack />)
  const alert = screen.getByRole('alert')
  const status = screen.getByRole('status')
  expect(alert.textContent).toBe('')

  add('Export failed', 'error')
  add('Saved', 'success')
  add('Queued')

  expect(screen.getByRole('alert')).toBe(alert)
  expect(alert.textContent).toContain('Export failed')
  expect(alert.textContent).not.toContain('Saved')
  expect(status.textContent).toContain('Saved')
  expect(status.textContent).toContain('Queued')
  expect(status.textContent).not.toContain('Export failed')
})

it('keeps errors until the keyboard dismisses them, and lets the rest time out', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  render(<ToastStack />)
  add('Export failed', 'error')
  add('Saved', 'success')

  act(() => { vi.advanceTimersByTime(60_000) })
  expect(useToast.getState().toasts.map((t) => t.message)).toEqual(['Export failed'])

  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  // The timed-out toast can still be animating out, so take the one in the error region.
  const dismiss = within(screen.getByRole('alert')).getByRole('button', { name: 'Dismiss' })
  for (let i = 0; i < 3 && document.activeElement !== dismiss; i++) await user.tab()
  expect(document.activeElement).toBe(dismiss)
  await user.keyboard('{Enter}')
  expect(useToast.getState().toasts).toEqual([])
})
