// level: component; area: frontend-shared
// The same table as sessionState.test.ts, asserted against what each screen renders.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, screen, waitFor } from '@testing-library/react'
import { TopBar } from '../navigation/TopBar'
import { usePipelineStatus } from './usePipelineStatus'
import OverviewTab from '../../features/overview/OverviewTab'
import MobileQuickCheck from '../../features/mobile/MobileQuickCheck'
import JobsTab from '../../features/jobs/JobsTab'
import { useMapStore } from '../stores/mapStore'
import { mockApi, renderWithQuery } from '../../test/api'
import { SESSION_CASES, sessionApi, type SessionCase } from '../../test/sessionStates'

vi.mock('../api/reconstructionStatusEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/reconstructionStatusEvents')>()),
  useReconstructionStatusEvents: () => undefined,
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); useMapStore.setState({ selectedSessionId: null }) })

function Hud() {
  const status = usePipelineStatus(useMapStore((s) => s.selectedSessionId))
  return <TopBar screen="overview" status={status} onSelect={() => {}} onImport={() => {}} />
}

function show(testCase: SessionCase, ui: React.ReactElement) {
  mockApi(sessionApi(testCase))
  useMapStore.setState({ selectedSessionId: testCase.inputs.session === null ? null : 4 })
  return renderWithQuery(ui)
}

const line = ({ expected }: SessionCase) => `${expected.label} · Next: ${expected.next}`

// The phone page shows nothing without a loaded session.
const LOADED = SESSION_CASES.filter((c) => c.inputs.session != null)

/** Jobs shows placeholders until its own job list answers, and no line without a session. */
const WITH_JOBS = LOADED.filter((c) => c.inputs.jobs !== undefined)

async function expectLine(testCase: SessionCase) {
  await waitFor(() => expect(screen.getByTestId('session-state').textContent).toBe(line(testCase)))
}

describe.each([
  { screenName: 'phone page', ui: () => <MobileQuickCheck />, cases: LOADED },
  { screenName: 'Activity', ui: () => <JobsTab />, cases: WITH_JOBS },
])('$screenName', ({ ui, cases }) => {
  it.each(cases)('$name', async (testCase) => {
    show(testCase, ui())
    await expectLine(testCase)
  })
})

async function expectStep({ step }: SessionCase) {
  await waitFor(() => {
    const now = screen.getAllByRole('button').filter((b) => b.dataset.state && !['done', 'pending'].includes(b.dataset.state))
    expect(now.map((b) => b.lastElementChild!.textContent)).toEqual(step == null ? [] : [step])
  })
}

describe('Overview', () => {
  it.each(LOADED)('$name', async (testCase) => {
    show(testCase, <OverviewTab />)
    await expectStep(testCase)
    // The check's advice only speaks for itself when the photos are what needs attention.
    await screen.findByRole('region', { name: 'Photo check' })
    expect(!!screen.queryByText('Proceed with full reconstruction')).toBe(testCase.expected.state === 'needs_review')
  })

  it('shows no steps while the session is on its way', () => {
    show(SESSION_CASES.find((c) => c.name === 'session loading')!, <OverviewTab />)
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByRole('list')).toBeNull()
  })
})

describe('bar', () => {
  it.each(SESSION_CASES)('$name', async (testCase) => {
    show(testCase, <Hud />)
    await waitFor(() => expect(screen.getByTestId('session-condition').textContent).toBe(testCase.expected.condition))
    // Overview itself shows how far an import is.
    const next = testCase.expected.state === 'unknown' || testCase.inputs.importing ? null : testCase.expected.next
    await waitFor(() => expect(document.querySelector('.fm-next')?.textContent ?? null).toBe(next))
  })
})

describe('preflight', () => {
  const find = (name: string) => SESSION_CASES.find((c) => c.name === name)!

  it('is asked for again whenever the session is refreshed', async () => {
    const { client } = show(find('preflight caution'), <OverviewTab />)
    await expectStep(find('preflight caution'))

    mockApi(sessionApi(find('ready to run')))
    await client.invalidateQueries({ queryKey: ['session', 4] })

    await expectStep(find('ready to run'))
  })

  it('is not run for a session that already has a 3D scene', async () => {
    const testCase = find('complete and exported')
    const fetchMock = mockApi(sessionApi(testCase))
    useMapStore.setState({ selectedSessionId: 4 })
    renderWithQuery(<OverviewTab />)
    await expectStep(testCase)

    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/reconstruction/preflight/4')
  })
})
