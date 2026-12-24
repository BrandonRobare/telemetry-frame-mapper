// level: component; area: frontend-shared
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { jsonResponse, mockApi } from './test/api'
import { useMapStore } from './shared/stores/mapStore'
import { useSettingsStore } from './features/settings/settingsStore'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

function renderAt(url: string) {
  mockApi((path) => jsonResponse(path === '/system/resources' ? { tools: [], workflows: [] } : []))
  useMapStore.setState({ selectedSessionId: null })
  useSettingsStore.setState({ lastActiveTab: null })
  window.history.replaceState(null, '', url)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  )
}

async function expectOneMainAndHeading() {
  await waitFor(() => expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1), { timeout: 5000 })
  expect(screen.getAllByRole('main')).toHaveLength(1)
}

async function expectSkipLinkReachesMain() {
  const skip = screen.getByRole('link', { name: 'Skip to content' })
  await userEvent.tab()
  expect(document.activeElement).toBe(skip)
  await userEvent.keyboard('{Enter}')
  expect(document.activeElement).toBe(screen.getByRole('main'))
}

describe('landmarks and headings', () => {
  it.each([
    'overview', 'map', 'gps-sync', 'review', 'plan', 'export', 'session-log', 'checklist',
    'reconstruct', 'jobs', 'storage', 'splat', 'compare', 'settings',
  ])('%s has one main and one h1', async (tab) => {
    renderAt(`/?tab=${tab}`)
    await expectOneMainAndHeading()
  }, 15_000)

  it('moves focus into main from the skip link', async () => {
    renderAt('/?tab=checklist')
    await expectSkipLinkReachesMain()
    expect(window.location.search).toContain('tab=checklist')
  })

  it('has the same on the phone page', async () => {
    renderAt('/mobile')
    await expectOneMainAndHeading()
    await expectSkipLinkReachesMain()
  })

  it('has one main and one h1 on a share page that cannot be opened', async () => {
    renderAt('/view/share/')
    await expectOneMainAndHeading()
  })

  it('marks the active navigation item', async () => {
    renderAt('/?tab=review')
    expect(screen.getByRole('button', { name: 'Review' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: 'Map' }).getAttribute('aria-current')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: /Tools/ }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Jobs' }))
    expect(screen.getByRole('button', { name: 'Review' }).getAttribute('aria-current')).toBeNull()
    const tools = screen.getByRole('button', { name: /^Jobs/ })
    expect(tools.getAttribute('aria-current')).toBe('true')
    await userEvent.click(tools)
    expect(screen.getByRole('menuitem', { name: 'Jobs' }).getAttribute('aria-current')).toBe('page')
  })
})
