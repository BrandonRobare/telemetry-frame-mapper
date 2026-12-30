// level: component; area: frontend-shared
import { afterEach, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import Picture from './Picture'

afterEach(cleanup)

it('waits until it comes into view, and shows the second picture when the first is missing', () => {
  const { rerender } = render(<Picture src="/a.jpg" fallback="/b.jpg" alt="Barn roof" />)
  const shown = () => screen.getByRole('img')
  expect(shown().getAttribute('loading')).toBe('lazy')
  expect(shown().getAttribute('src')).toBe('/a.jpg')
  fireEvent.error(shown())
  expect(shown().getAttribute('src')).toBe('/b.jpg')
  fireEvent.error(shown())
  expect(shown().tagName).toBe('SPAN')
  expect(shown().getAttribute('aria-label')).toBe('Barn roof: no picture')

  // A new picture, such as the scene of a run that has just finished, is tried on its own.
  rerender(<Picture src="/c.jpg" fallback="/b.jpg" alt="Barn roof" />)
  expect(shown().getAttribute('src')).toBe('/c.jpg')
})

it('is left out for a screen reader where the words beside it say what it is', () => {
  const { container } = render(<Picture src={null} alt="" />)
  expect(screen.queryByRole('img')).toBeNull()
  expect(container.querySelector('svg')).toBeTruthy()
})
