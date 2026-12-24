// level: component; area: frontend-shared
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Field } from './Field'

afterEach(cleanup)

describe('Field', () => {
  it('names the control with its label and is reachable by keyboard', async () => {
    render(<Field label="Altitude">{(control) => <input {...control} />}</Field>)
    const input = screen.getByRole('textbox', { name: 'Altitude' })
    expect(input.getAttribute('aria-invalid')).toBeNull()
    expect(input.getAttribute('aria-describedby')).toBeNull()
    await userEvent.tab()
    expect(document.activeElement).toBe(input)
  })

  it('describes the control with the hint and error and marks it invalid', () => {
    render(
      <Field label="Altitude" hint="In feet" error="Must be positive">
        {(control) => <input {...control} />}
      </Field>,
    )
    const input = screen.getByRole('textbox', { name: 'Altitude' })
    const described = input.getAttribute('aria-describedby')!.split(' ')
    expect(described.map((id) => document.getElementById(id)!.textContent)).toEqual([
      'In feet',
      'Must be positive',
    ])
    expect(input.getAttribute('aria-invalid')).toBe('true')
  })

  it('keeps the help button out of the control name', async () => {
    render(<Field label="Threads" info="Parallel work">{(control) => <input {...control} />}</Field>)
    expect(screen.getByRole('textbox', { name: 'Threads' })).toBeTruthy()
    await userEvent.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More info' }))
  })

  it('shows a caption, not a label, when there is no control to name', () => {
    const { container } = render(<Field label="Watch folders"><span>Status</span></Field>)
    expect(screen.getByText('Watch folders')).toBeTruthy()
    expect(container.querySelector('label')).toBeNull()
  })
})
