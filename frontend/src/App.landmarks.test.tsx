// level: component; area: frontend-shared
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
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
  mockApi((path) => jsonResponse(
    path === '/system/resources' ? { tools: [], workflows: [] }
      : path === '/storage/summary' ? { total_bytes: 0, by_type: {}, by_session: [], errors: [] }
        : [],
  ))
  localStorage.removeItem('fm-selection')
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null })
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
    'reconstruct', 'jobs', 'storage', 'splat', 'compare', 'settings', 'projects',
  ])('%s has one main and one h1', async (tab) => {
    renderAt(`/?tab=${tab}`)
    await expectOneMainAndHeading()
  }, 15_000)

  it.each(['side-by-side'])('%s has one main and one h1', async (tab) => {
    renderAt(`/?tab=${tab}`)
    await expectOneMainAndHeading()
  }, 15_000)

  it('switches between the three panels of View', async () => {
    // The landing hero behind a map with no session asks about reduced motion.
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    renderAt('/?tab=map')
    const group = () => screen.getByRole('group', { name: 'View views' })
    expect(within(group()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Scene', 'Map', 'Side by side'])
    for (const [name, search] of [['Scene', 'panel=splat'], ['Side by side', 'panel=side-by-side'], ['Map', 'view=view']]) {
      await userEvent.click(within(group()).getByRole('button', { name }))
      expect(within(group()).getByRole('button', { name }).getAttribute('aria-current')).toBe('true')
      expect(window.location.search).toContain(search)
      await expectOneMainAndHeading()
    }
  }, 15_000)

  it('moves focus into main from the skip link', async () => {
    renderAt('/?tab=checklist')
    await expectSkipLinkReachesMain()
    expect(window.location.search).toBe('?view=plan&panel=checklist')
  })

  it('keeps the selection out of the phone and share addresses', async () => {
    for (const path of ['/mobile', '/view/share/']) {
      renderAt(path)
      await expectOneMainAndHeading()
      expect(window.location.search).toBe('')
      cleanup()
    }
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
    const current = (region: string) =>
      within(screen.getByRole('navigation', { name: region }))
        .getAllByRole('button')
        .filter((b) => b.getAttribute('aria-current') === 'page')
        .map((b) => b.textContent)
    expect(current('Session')).toEqual(['Frames'])
    expect(current('Main')).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Activity' }))
    expect(current('Main')).toEqual(['Activity'])
    expect(screen.queryByRole('navigation', { name: 'Session' })).toBeNull()
    expect(window.location.search).toBe('?view=activity')
  })

  it('returns to the session section last open', async () => {
    renderAt('/?tab=gps-sync')
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await userEvent.click(screen.getByRole('button', { name: 'Back to session' }))
    const address = new URLSearchParams(window.location.search)
    expect([address.get('view'), address.get('panel')]).toEqual(['frames', 'gps-sync'])
    expect(screen.queryByRole('button', { name: 'Back to session' })).toBeNull()
  })

  it.each([
    ['overview', 'Overview views', ['Summary', 'Log']],
    ['review', 'Frames views', ['Review', 'GPS Sync']],
    ['plan', 'Plan views', ['Mission', 'Checklist']],
    ['settings', 'Settings views', ['Preferences', 'Storage']],
    ['projects', 'Projects views', ['Sessions', 'Compare']],
  ])('switches between the two screens from %s', async (tab, group, labels) => {
    renderAt(`/?tab=${tab}`)
    const buttons = () => within(screen.getByRole('group', { name: group })).getAllByRole('button')
    expect(buttons().map((b) => b.textContent)).toEqual(labels)
    await userEvent.click(buttons()[1]!)
    expect(buttons()[1]!.getAttribute('aria-current')).toBe('true')
    expect(window.location.search).toContain('panel=')
    await expectOneMainAndHeading()
    await userEvent.click(buttons()[0]!)
    expect(window.location.search).not.toContain('panel=')
  }, 15_000)
})
