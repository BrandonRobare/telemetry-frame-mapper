// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Button } from './Button'

afterEach(cleanup)

it('does not submit a form unless told to', () => {
  render(<><Button>Clear</Button><Button type="submit">Save</Button></>)
  expect(screen.getByRole('button', { name: 'Clear' }).getAttribute('type')).toBe('button')
  expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('submit')
})

it('takes its look from index.css and keeps the classes it is given', () => {
  render(<Button variant="danger" className="w-full">Delete</Button>)
  const button = screen.getByRole('button', { name: 'Delete' })
  expect(button.className).toBe('fm-button w-full')
  expect(button.dataset.variant).toBe('danger')
})

it('keeps its name and cannot be pressed while it works', () => {
  render(<Button loading loadingLabel="Deleting…">Delete</Button>)
  const button = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement
  expect(button.textContent).toBe('Deleting…')
  expect(button.disabled).toBe(true)
})
