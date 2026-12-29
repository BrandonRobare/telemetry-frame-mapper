// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
// The way to the offset histogram, whose bars are too narrow to click (WCAG 2.2 SC 2.5.8, #606).
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { OffsetStepper } from './GpsSyncTab'

afterEach(() => {
  cleanup()
})

describe('OffsetStepper — the conformant path to the exempt histogram', () => {
  const offsets = [-2, -1, 0, 1, 2]

  function renderStepper(initial = 0) {
    function Harness() {
      const [value, setValue] = useState(initial)
      return <OffsetStepper offsets={offsets} value={value} onChange={setValue} />
    }
    return render(<Harness />)
  }

  it('exposes named controls rather than unlabelled glyphs', () => {
    renderStepper()
    expect(screen.getByRole('button', { name: 'Previous offset' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next offset' })).toBeTruthy()
    expect(screen.getByRole('group', { name: /step through previewed offsets/i })).toBeTruthy()
  })

  it('steps onto adjacent previewed offsets', async () => {
    renderStepper(0)
    await userEvent.click(screen.getByRole('button', { name: 'Next offset' }))
    expect(screen.getByText('1.0 s')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Previous offset' }))
    await userEvent.click(screen.getByRole('button', { name: 'Previous offset' }))
    expect(screen.getByText('-1.0 s')).toBeTruthy()
  })

  it('stops at both ends instead of stepping off the list', () => {
    renderStepper(-2)
    expect((screen.getByRole('button', { name: 'Previous offset' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    cleanup()
    renderStepper(2)
    expect((screen.getByRole('button', { name: 'Next offset' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('snaps an off-grid value onto the nearest previewed offset', async () => {
    renderStepper(0.6)
    await userEvent.click(screen.getByRole('button', { name: 'Next offset' }))
    expect(screen.getByText('1.0 s')).toBeTruthy()
  })
})
