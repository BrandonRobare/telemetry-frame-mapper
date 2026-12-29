// level: component; area: frontend-shared
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import { restoreSelection, useSelection } from './useSelection'
import { type ProjectScope, useMapStore } from '../stores/mapStore'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  useMapStore.setState({ selectedProjectId: null, selectedSessionId: null })
})

const PROJECTS = [{ id: 2, name: 'South' }, { id: 1, name: 'North' }]
const SESSIONS = [
  { id: 22, project_id: 2 },
  { id: 21, project_id: 2 },
  { id: 12, project_id: 1 },
  { id: 11, project_id: 1 },
  { id: 31, project_id: 3 },
  { id: 41, project_id: null },
]
const PROJECT_THREE = { id: 3, name: 'Empty of nothing' }

function reply(url: string, projects = [...PROJECTS, PROJECT_THREE]) {
  if (url === '/projects') return jsonResponse(projects)
  if (url === '/sessions') return jsonResponse(SESSIONS)
  const list = /^\/projects\/(\d+)\/sessions$/.exec(url)
  if (list) {
    const id = Number(list[1])
    if (!projects.some((p) => p.id === id)) return jsonResponse({ detail: 'Project not found' }, 404)
    return jsonResponse(SESSIONS.filter((s) => s.project_id === id))
  }
  const one = SESSIONS.find((s) => url === `/sessions/${s.id}`)
  return one ? jsonResponse(one) : jsonResponse({ detail: 'Session not found' }, 404)
}

function Harness() {
  useSelection()
  return null
}

function load(url = '/', stored?: { project: ProjectScope; session: number | null }) {
  if (stored) localStorage.setItem('fm-selection', JSON.stringify(stored))
  window.history.replaceState(null, '', url)
  restoreSelection()
  return renderWithQuery(<Harness />)
}

const selection = () => {
  const { selectedProjectId: project, selectedSessionId: session } = useMapStore.getState()
  return { project, session }
}

async function expectSelection(project: ProjectScope, session: number | null) {
  await waitFor(() => expect(selection()).toEqual({ project, session }))
  await waitFor(() => {
    const params = new URLSearchParams(window.location.search)
    expect([params.get('project'), params.get('session')]).toEqual([project && String(project), session && String(session)])
  })
  expect(JSON.parse(localStorage.getItem('fm-selection')!)).toEqual({ project, session })
}

describe('selection', () => {
  it('starts with the newest project and its newest session', async () => {
    mockApi((url) => reply(url))
    load()
    await expectSelection(2, 22)
  })

  it('comes back after a reload', async () => {
    mockApi((url) => reply(url))
    load('/', { project: 1, session: 11 })
    await expectSelection(1, 11)
  })

  it.each(['all', 'none'] as const)('keeps %s when choosing a session and reloading', async (project) => {
    mockApi((url) => reply(url))
    const session = project === 'all' ? 22 : 41
    const view = load(`/?project=${project}`, { project: 1, session: 11 })
    await expectSelection(project, session)
    view.unmount()
    useMapStore.setState({ selectedProjectId: null, selectedSessionId: null })
    load()
    await expectSelection(project, session)
  })

  it('finds the unassigned scope from a legacy session-only link', async () => {
    mockApi((url) => reply(url))
    load('/?session=41', { project: 2, session: 21 })
    await expectSelection('none', 41)
  })

  it('takes the address over what was stored', async () => {
    mockApi((url) => reply(url))
    load('/?project=1&session=11', { project: 2, session: 21 })
    await expectSelection(1, 11)
  })

  it.each(['abc', '-1', '1.5', '0', ''])('ignores the id %j', async (bad) => {
    mockApi((url) => reply(url))
    load(`/?project=${bad}&session=${bad}`)
    await expectSelection(2, 22)
  })

  it('ignores stored data that is not a selection', async () => {
    mockApi((url) => reply(url))
    localStorage.setItem('fm-selection', '{not json')
    load()
    await expectSelection(2, 22)
  })

  it('replaces a deleted session with the newest of its project', async () => {
    mockApi((url) => reply(url))
    load('/?project=1&session=99')
    await expectSelection(1, 12)
  })

  it('replaces a deleted project with the newest one', async () => {
    mockApi((url) => reply(url))
    load('/?project=9')
    await expectSelection(2, 22)
  })

  it('recovers when both the project and the session are gone', async () => {
    mockApi((url) => reply(url))
    load('/', { project: 9, session: 99 })
    await expectSelection(2, 22)
  })

  it("selects the session's project when the address names another", async () => {
    mockApi((url) => reply(url))
    load('/?project=2&session=11')
    await expectSelection(1, 11)
  })

  it('finds the project of a session given on its own', async () => {
    mockApi((url) => reply(url))
    load('/?session=11', { project: 2, session: 21 })
    await expectSelection(1, 11)
  })

  it('does not replace a remembered session while the lists load', async () => {
    let answer = () => {}
    const held = new Promise<void>((resolve) => { answer = resolve })
    mockApi(async (url) => {
      if (url !== '/projects') await held
      return reply(url)
    })
    load('/', { project: 1, session: 11 })
    await act(() => Promise.resolve())
    expect(selection()).toEqual({ project: 1, session: 11 })
    answer()
    await expectSelection(1, 11)
  })

  it('keeps the session when the server cannot answer for it', async () => {
    const fetchMock = mockApi((url) => (url === '/sessions/99' ? jsonResponse({ detail: 'boom' }, 500) : reply(url)))
    load('/?project=1&session=99')
    await waitFor(() => expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/sessions/99'))
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(selection()).toEqual({ project: 1, session: 99 })
  })

  it('clears the session when switching to a project with none', async () => {
    mockApi((url) => reply(url, [...PROJECTS, { id: 4, name: 'New' }]))
    load()
    await expectSelection(2, 22)
    act(() => {
      useMapStore.getState().setProject(4)
      useMapStore.getState().setSession(null)
    })
    await expectSelection(4, null)
  })
})
