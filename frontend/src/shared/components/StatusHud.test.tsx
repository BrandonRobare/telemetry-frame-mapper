// level: component; area: frontend-shared
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StatusHud } from './StatusHud'
import { usePipelineStatus } from '../pipeline/usePipelineStatus'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function Hud({ onGoToTab }: { onGoToTab: (tab: string) => void }) {
  return <StatusHud status={usePipelineStatus(4)} onGoToTab={onGoToTab} />
}

it('says a failed run failed and links to it, not that the pipeline is complete', async () => {
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (url === '/jobs/') return jsonResponse([{ id: 3, session_id: 4, status: 'failed' }])
    return jsonResponse(null)
  })
  const onGoToTab = vi.fn()
  renderWithQuery(<Hud onGoToTab={onGoToTab} />)
  const stage = await screen.findByTitle('Go to the failed reconstruction')
  expect(stage.textContent).toBe('STAGE3/6Failed · Next: Check the failed run')
  expect(screen.queryByText('Complete')).toBeNull()
  await userEvent.click(stage)
  expect(onGoToTab).toHaveBeenCalledWith('reconstruct')
})

it('names a remote run as the mobile view does', async () => {
  mockApi((url) => {
    if (url === '/sessions/4') return jsonResponse({ id: 4, name: 'Roof', photo_count: 32, usable_count: 25 })
    if (url === '/jobs/') return jsonResponse([{ id: 3, session_id: 4, status: 'running_remote' }])
    return jsonResponse(null)
  })
  renderWithQuery(<Hud onGoToTab={() => {}} />)
  expect(await screen.findByText('Remote worker')).toBeTruthy()
})
