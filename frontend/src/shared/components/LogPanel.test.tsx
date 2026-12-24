// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { LogPanel } from './LogPanel'

afterEach(cleanup)

it('opens from a focusable summary and names the output', async () => {
  const onOpenChange = vi.fn()
  render(<LogPanel label="Job 4 log" lines={['first', 'second']} emptyText="No log entries yet." onOpenChange={onOpenChange} />)

  await userEvent.tab()
  const summary = screen.getByText('Show log (2 lines)')
  expect(document.activeElement).toBe(summary)
  await userEvent.click(summary)

  await waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(true))
  expect(screen.getByText('Hide log (2 lines)')).toBeTruthy()
  const output = screen.getByRole('region', { name: 'Job 4 log' })
  expect(output.textContent).toBe('first\nsecond')
  expect(output.getAttribute('tabindex')).toBe('0')
})

it('says why it is empty and counts every line, not only the ones shown', async () => {
  render(<LogPanel label="Job 4 log" lines={[]} total={3} emptyText="No match." />)
  await userEvent.click(screen.getByText('Show log (3 lines)'))
  expect(screen.getByRole('region', { name: 'Job 4 log' }).textContent).toBe('No match.')
})
