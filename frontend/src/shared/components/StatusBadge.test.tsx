// level: component; area: frontend-shared
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { StatusBadge } from './Badge'

afterEach(cleanup)

it('always carries text', () => {
  render(
    <>
      <StatusBadge label="Failed" color="red" />
      <StatusBadge label="" color="muted" />
    </>,
  )
  expect(screen.getByText('Failed')).toBeTruthy()
  expect(screen.getByText('Unknown')).toBeTruthy()
})
