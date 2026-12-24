// level: component; area: frontend-shared
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Progress } from './Progress'

afterEach(cleanup)

it('has a name and values', () => {
  render(<Progress label="Upload progress" value={42.4} />)
  const bar = screen.getByRole('progressbar', { name: 'Upload progress' })
  expect(bar.getAttribute('aria-valuemin')).toBe('0')
  expect(bar.getAttribute('aria-valuemax')).toBe('100')
  expect(bar.getAttribute('aria-valuenow')).toBe('42')
})

it('keeps the value inside the range', () => {
  render(<Progress label="Upload progress" value={140} />)
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
})

it('gives no value when progress is unknown', () => {
  render(<Progress label="Mesh export" />)
  const bar = screen.getByRole('progressbar', { name: 'Mesh export' })
  expect(bar.getAttribute('aria-valuenow')).toBeNull()
  expect(bar.querySelector('.tg-indeterminate')).toBeTruthy()
})
