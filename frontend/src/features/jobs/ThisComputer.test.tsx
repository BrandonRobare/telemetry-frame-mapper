// level: component; area: reconstruction-splat
import userEvent from '@testing-library/user-event'
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { computer, program } from '../../test/computer'
import { useToast } from '../../shared/hooks/useToast'
import type { SystemResources } from '../../types/api'
import ThisComputer from './ThisComputer'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useToast.setState({ toasts: [] }) })

async function show(over: Partial<SystemResources>) {
  mockApi(() => jsonResponse({ ...computer, ...over }))
  renderWithQuery(<ThisComputer />)
  return within(await screen.findByRole('region', { name: 'Programs the app needs' }))
}

const metal = { kind: 'metal', device: 'mps', description: 'Apple Metal', splat_backend: 'metal_msplat', splat_backend_available: true } as const

it.each([
  [{ kind: 'cuda', device: 'cuda', description: 'NVIDIA RTX', splat_backend: 'cuda_gsplat', splat_backend_available: true }, false, '3D scenes are trained on: NVIDIA RTX.'],
  [metal, false, '3D scenes are trained on: Apple Metal.'],
  [{ ...metal, splat_backend_available: false }, false, 'Runs end with camera positions: no splat trainer was found for a 3D scene.'],
  [{ ...metal, splat_backend_available: false }, true, 'Runs go to your remote worker.'],
] as const)('says truthfully what trains a scene', async (accelerator, remote_worker_enabled, words) => {
  await show({ accelerator, remote_worker_enabled })
  expect(screen.getByText(words)).toBeTruthy()
})

it('shows how busy it is, and the graphics card only if that is known', async () => {
  await show({ cpu_pct: 64.4, ram_used_gb: 20.6, ram_total_gb: 32, disk_used_gb: 684, disk_total_gb: 926 })
  const loads = () => screen.getAllByRole('term').map((term) => `${term.textContent}: ${term.nextElementSibling!.textContent}`)
  expect(loads()).toEqual(['Processor: 64%', 'Memory: 21 of 32 GB', 'Disk: 684 of 926 GB used'])
  cleanup()
  await show({ gpu_pct: 91, vram_used_gb: 7.25, vram_total_gb: 24 })
  expect(loads()).toContain('Graphics card: 91%')
  expect(loads()).toContain('Graphics memory: 7.3 of 24 GB')
})

describe('the programs', () => {
  it.each([
    ['ffmpeg version 9.1 Copyright (c) 2000-2026 the FFmpeg developers', '9.1'],
    ['COLMAP 4.2.1 (Commit abc1234 on 2026-10-01 with CUDA)', '4.2.1'],
    ['13.68', '13.68'],
    [null, 'Found'],
  ])('shortens "%s" to "%s"', async (version, words) => {
    const list = await show({ tools: [program('colmap', { version, path: '/opt/bin/colmap' })] })
    expect(list.getByText(words).title).toBe([version, '/opt/bin/colmap'].filter(Boolean).join('\n'))
  })

  it('says what a missing one is needed for and copies the command that installs it', async () => {
    const user = userEvent.setup()
    const list = await show({ tools: [program('exiftool', { available: false, install_commands: { macos: 'brew install exiftool' } })] })
    expect(list.getByRole('listitem').textContent).toContain('ExifToolMissingNeeded for photos from videos.brew install exiftool')
    await user.click(list.getByRole('button', { name: 'Copy the command for ExifTool' }))
    expect(await navigator.clipboard.readText()).toBe('brew install exiftool')
    expect(useToast.getState().toasts.at(-1)!.message).toBe('Command copied')

    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('no'))
    await user.click(list.getByRole('button', { name: 'Copy the command for ExifTool' }))
    expect(useToast.getState().toasts.at(-1)!.message).toBe('Could not copy the command')
  })

  it('gives the hint, and no button, for one without a command', async () => {
    const list = await show({
      tools: [program('gsplat', {
        available: false, error: 'gsplat is not installed', install_hint: 'gsplat requires a usable CUDA accelerator.',
      })],
    })
    expect(list.getByText('Needed to train 3D scenes. gsplat requires a usable CUDA accelerator.')).toBeTruthy()
    expect(list.queryByRole('button')).toBeNull()
  })

  it('leaves out what this computer has no use for', async () => {
    const tools = (['colmap', 'torch', 'gsplat', 'msplat', 'sugar', 'transformers'] as const).map((key) => program(key, { available: false }))
    const names = (list: Awaited<ReturnType<typeof show>>) => list.getAllByRole('listitem').map((item) => item.children[1]!.textContent)
    expect(names(await show({ accelerator: metal, tools }))).toEqual(['COLMAP', 'msplat, for training'])
    cleanup()
    expect(names(await show({ tools }))).toEqual(['COLMAP', 'PyTorch', 'gsplat, for training', 'SuGaR', 'transformers'])
  })
})
