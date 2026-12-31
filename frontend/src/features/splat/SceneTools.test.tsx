// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import SceneTools from './SceneTools'
import { NO_SURFACE_SAMPLER_REASON, surfaceMeasurementGate } from './measurementMath'
import type { GeoTransform } from '../../types/api'

const GEO: GeoTransform = {
  scale: 1,
  rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  translation: [0, 0, 0],
  utm_zone: '17N',
  utm_origin: [500000, 3900000],
}

afterEach(() => {
  cleanup()
})

function renderToolbar(surfaceToolsUnavailableReason: string | null) {
  const onChoose = vi.fn()
  render(
    <SceneTools
      active="none" onChoose={onChoose} measuring surfaceReason={surfaceToolsUnavailableReason}
      drawn={false} onClear={() => {}} onReset={() => {}}
    />,
  )
  return { onChoose }
}

function button(name: RegExp): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement
}

// #953: profile and cut/fill volume used to sample a constant flat plane. Until
// the viewer has a real surface sampler they must not be startable at all.
describe('SceneTools surface-measurement gate', () => {
  it('disables profile and volume and says why when there is no surface sampler', async () => {
    const gate = surfaceMeasurementGate(null, GEO)
    const { onChoose } = renderToolbar(gate.available ? null : gate.reason)

    for (const name of [/Profile/, /Volume/]) {
      const tool = button(name)
      expect(tool.disabled).toBe(true)
      await userEvent.click(tool)
    }
    expect(onChoose).not.toHaveBeenCalled()
    expect(screen.getByText(NO_SURFACE_SAMPLER_REASON)).toBeTruthy()
  })

  it('leaves distance and area measurement available', async () => {
    const { onChoose } = renderToolbar(NO_SURFACE_SAMPLER_REASON)

    expect(button(/Distance/).disabled).toBe(false)
    expect(button(/Area/).disabled).toBe(false)
    await userEvent.click(button(/Distance/))
    expect(onChoose).toHaveBeenCalledWith('measure-dist')
  })

  it('enables profile and volume once a surface sampler is available', async () => {
    const gate = surfaceMeasurementGate(() => 10, GEO)
    const { onChoose } = renderToolbar(gate.available ? null : gate.reason)

    expect(button(/Profile/).disabled).toBe(false)
    expect(button(/Volume/).disabled).toBe(false)
    expect(screen.queryByText(NO_SURFACE_SAMPLER_REASON)).toBeNull()
    await userEvent.click(button(/Volume/))
    expect(onChoose).toHaveBeenCalledWith('measure-volume')
  })
})
