// level: component; area: frontend-shared
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { jsonResponse, mockApi } from './test/api'
import { listed } from './test/sessions'
import type { ListedSession } from './types/api'
import { computer } from './test/computer'
import { settingsFixture } from './test/settings'
import { useMapStore } from './shared/stores/mapStore'
import { useSettingsStore } from './features/settings/settingsStore'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

const EMPTY_STORAGE = { total_bytes: 0, by_type: {}, by_session: [], errors: [] }

function renderAt(url: string, { storage = EMPTY_STORAGE as object, sessions = [] as ListedSession[] } = {}) {
  mockApi((path) => jsonResponse(
    path === '/system/resources' ? computer
      : path === '/settings' ? settingsFixture
      : path === '/storage/summary' ? storage
      : path === '/sessions' ? sessions
      // With nothing at all, the session's screens would only say how to begin.
      : path === '/projects' && !sessions.length ? [{ id: 1, name: 'Farm' }]
      : path === '/sessions/1' ? sessions[0]
      : ['/sessions/1/quick-report', '/coverage/results?session_id=1', '/reconstruction/preflight/1'].includes(path) ? null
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
    await screen.findByRole('group', { name: 'View views' })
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
    expect(window.location.search).toContain('?view=plan&panel=checklist')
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

  // The app's places are a popover in a narrow window, so hidden without the styles.
  const place = (name: string) => screen.getByRole('button', { name, hidden: true })

  it('marks the active navigation item', async () => {
    renderAt('/?tab=review')
    const current = () => screen.getAllByRole('button', { hidden: true })
      .filter((b) => b.getAttribute('aria-current') === 'page')
      .map((b) => b.textContent)
    expect(current()).toEqual(['Frames'])

    await userEvent.click(place('Activity'))
    expect(current()).toEqual(['Activity'])
    expect(window.location.search).toContain('view=activity')

    await userEvent.click(place('Export'))
    expect(current()).toEqual(['Export'])
  })

  it('follows the browser back to the screen before', async () => {
    renderAt('/?tab=checklist')
    await screen.findByRole('heading', { level: 1, name: 'Checklist' }, { timeout: 5000 })
    window.history.replaceState(null, '', '/?view=activity')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(await screen.findByRole('heading', { level: 1, name: 'Activity' }, { timeout: 5000 })).toBeTruthy()
  }, 15_000)

  it.each([
    ['overview', 'Open the log', 'Log', 'panel=session-log', 'Overview', 'Barn roof'],
    ['overview', 'Compare with another session', 'Compare', 'panel=compare', 'Projects'],
    ['projects', 'Compare', 'Compare', 'panel=compare', 'Projects'],
    ['plan', 'Checklist', 'Checklist', 'panel=checklist', 'Plan'],
  ])('opens a second screen from %s by "%s", and leads back', async (tab, button, title, address, back, heading = back) => {
    renderAt(`/?tab=${tab}`, { sessions: tab === 'plan' ? [] : [listed(1, 'Barn roof', { project_id: null })] })
    await userEvent.click(await within(screen.getByRole('main')).findByRole('button', { name: button }, { timeout: 5000 }))
    expect(await screen.findByRole('heading', { level: 1, name: title }, { timeout: 5000 })).toBeTruthy()
    expect(window.location.search).toContain(address)
    await expectOneMainAndHeading()
    await userEvent.click(within(screen.getByRole('main')).getByRole('button', { name: back }))
    expect(await screen.findByRole('heading', { level: 1, name: heading }, { timeout: 5000 })).toBeTruthy()
    expect(window.location.search).not.toContain('panel=')
  }, 15_000)

  it('keeps the rest of Settings when Storage cannot be drawn', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderAt('/?tab=storage', { storage: { total_bytes: 1 } })
    await screen.findByText(/This screen failed to render/, undefined, { timeout: 5000 })
    await userEvent.click(screen.getByTestId('settings-nav-general'))
    expect(await screen.findByRole('heading', { level: 1, name: 'General' })).toBeTruthy()
    expect(screen.queryByText(/This screen failed to render/)).toBeNull()
    logged.mockRestore()
  }, 15_000)

  it('keeps Storage in the list of Settings', async () => {
    renderAt('/?tab=storage')
    const storage = await screen.findByTestId('settings-nav-storage', undefined, { timeout: 5000 })
    expect(storage.getAttribute('aria-current')).toBe('true')
    expect(await screen.findByRole('heading', { level: 1, name: 'Storage' })).toBeTruthy()
    expect(await screen.findByRole('table', { name: 'What is kept' })).toBeTruthy()
    await userEvent.click(screen.getByTestId('settings-nav-general'))
    expect(screen.getByRole('heading', { level: 1, name: 'General' })).toBeTruthy()
    expect(window.location.search).toContain('section=general')
    expect(window.location.search).not.toContain('panel=')
    await userEvent.click(storage)
    expect(window.location.search).toContain('panel=storage')
  }, 15_000)
})
