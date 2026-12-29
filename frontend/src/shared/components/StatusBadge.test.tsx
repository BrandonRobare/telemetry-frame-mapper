// level: component; area: frontend-shared
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Caution, StatusBadge } from './Badge'

afterEach(cleanup)

it('always carries text', () => {
  render(
    <>
      <StatusBadge label="Failed" kind="failed" />
      <StatusBadge label="" kind="plain" />
    </>,
  )
  expect(screen.getByText('Failed')).toBeTruthy()
  expect(screen.getByText('Unknown')).toBeTruthy()
})

it('puts a sign beside done, caution and failed, and none beside a plain state', () => {
  const signs = (['done', 'caution', 'failed', 'plain'] as const).map((kind) => {
    const { container } = render(<StatusBadge label={kind} kind={kind} />)
    return container.querySelector('path')?.getAttribute('d') ?? null
  })
  expect(signs[0]).toBeTruthy()
  expect(signs[1]).toBe(signs[2])
  expect(signs[1]).not.toBe(signs[0])
  expect(signs[3]).toBeNull()
})

it('keeps what a caution is given', () => {
  render(<Caution role="status">Not saved yet.</Caution>)
  expect(screen.getByRole('status').textContent).toBe('Not saved yet.')
})
