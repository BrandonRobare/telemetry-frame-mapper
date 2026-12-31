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
  { screenName: 'Overview', ui: () => <OverviewTab />, cases: SESSION_CASES },
  { screenName: 'phone page', ui: () => <MobileQuickCheck />, cases: LOADED },
  { screenName: 'Activity', ui: () => <JobsTab />, cases: WITH_JOBS },
])('$screenName', ({ ui, cases }) => {
  it.each(cases)('$name', async (testCase) => {
    show(testCase, ui())
    await expectLine(testCase)
  })
})

describe('bar', () => {
  it.each(SESSION_CASES)('$name', async (testCase) => {
    show(testCase, <Hud />)
    await waitFor(() => expect(screen.getByTestId('session-condition').textContent).toBe(testCase.expected.condition))
    const next = testCase.expected.state === 'unknown' ? null : testCase.expected.next
    await waitFor(() => expect(document.querySelector('.fm-next')?.textContent ?? null).toBe(next))
  })
})

describe('quality card', () => {
  it.each(LOADED)('$name', async (testCase) => {
    show(testCase, <OverviewTab />)
    await expectLine(testCase)
    // Its recommendation only speaks for itself when the frames are what needs attention.
    const advice = testCase.expected.state === 'needs_review'
      ? 'Proceed with full reconstruction'
      : testCase.expected.next
    await waitFor(() =>
      expect(screen.getByText('Recommended:').parentElement!.textContent).toBe(`Recommended: ${advice}`),
    )
  })
})

describe('preflight', () => {
  const find = (name: string) => SESSION_CASES.find((c) => c.name === name)!

  it('is asked for again whenever the session is refreshed', async () => {
    const { client } = show(find('preflight caution'), <OverviewTab />)
    await expectLine(find('preflight caution'))

    mockApi(sessionApi(find('ready to run')))
    await client.invalidateQueries({ queryKey: ['session', 4] })

    await expectLine(find('ready to run'))
  })

  it('is not run for a session that already has a 3D scene', async () => {
    const testCase = find('complete and exported')
    const fetchMock = mockApi(sessionApi(testCase))
    useMapStore.setState({ selectedSessionId: 4 })
    renderWithQuery(<OverviewTab />)
    await expectLine(testCase)

    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/reconstruction/preflight/4')
  })
})

it('describes the current stage on Overview once it is known', async () => {
  const testCase = SESSION_CASES.find((c) => c.name === 'no usable frames')!
  show(testCase, <OverviewTab />)
  expect(screen.getByText('1. Import')).toBeTruthy()

  await expectLine(testCase)

  expect(screen.getByText('2. Review')).toBeTruthy()
})
