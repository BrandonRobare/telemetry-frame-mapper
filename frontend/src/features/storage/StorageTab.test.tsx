// @vitest-environment jsdom
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import StorageTab from './StorageTab'
import { useToast } from '../../shared/hooks/useToast'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function renderStorageTab() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <StorageTab />
    </QueryClientProvider>,
  )
}

const storageSummary = {
  total_bytes: 0,
  by_type: { imports: 0, processed: 0, exports: 0, data: 0 },
  by_session: [],
  errors: [],
}

const dryRunResult = {
  mode: 'dry-run' as const,
  preview_id: 'reviewed',
  candidates: ['West', 'East', 'North'].map((name, i) => ({
    path: name, session_id: i + 1, session_name: name, action: 'delete', bytes: 400_000_000,
  })),
  summary: { total_items: 3, total_bytes: 1_200_000_000, actions: { delete: 3 } },
}

async function choosePhotos(rule = 'Disk %') {
  await userEvent.selectOptions(screen.getByRole('combobox'), 'Original photos')
  await userEvent.click(screen.getByRole('radio', { name: rule }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  useToast.setState({ toasts: [] })
})

describe('StorageTab lifecycle policy', () => {
  it('disables Execute when rules change after a dry run', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/storage/summary') return jsonResponse(storageSummary)
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [] })
      if (url === '/storage/apply-policy' && init?.method === 'POST') return jsonResponse(dryRunResult)
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderStorageTab()
    await screen.findByText('Lifecycle Policy')

    const dry = screen.getByRole<HTMLButtonElement>('button', { name: 'Dry Run' })
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('')
    expect(screen.getAllByRole<HTMLInputElement>('radio').every((r) => !r.checked)).toBe(true)
    expect(dry.disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Execute' }).disabled).toBe(true)
    expect(screen.getByText('Data')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'data' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '+ Add Rule' }))
    expect(screen.getAllByRole<HTMLSelectElement>('combobox')[1]?.value).toBe('')
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1]!)
    await choosePhotos('Age (days)')
    await userEvent.click(screen.getByRole('button', { name: 'Dry Run' }))
    const execute = screen.getByRole('button', { name: 'Execute' }) as HTMLButtonElement
    await waitFor(() => expect(execute.disabled).toBe(false))

    const ageInput = screen.getAllByRole('spinbutton').find((input) => !input.hasAttribute('disabled'))
    if (!(ageInput instanceof HTMLInputElement)) throw new Error('Age input not found')
    await userEvent.clear(ageInput)
    await userEvent.type(ageInput, '1')

    expect(execute.disabled).toBe(true)
  })
})

it('shows what fills the disk, the largest session first', async () => {
  const summary = {
    ...storageSummary,
    total_bytes: 1000,
    by_type: { imports: 900, processed: 100, exports: 0, data: 0 },
    by_session: [{ session_id: 1, bytes: 20 }, { session_id: 2, bytes: 80 }],
  }
  let down = true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url !== '/storage/summary') return jsonResponse(url.startsWith('/storage/files') ? { directory: 'imports', files: [] } : { enabled: false })
    return down ? new Response('unavailable', { status: 503 }) : jsonResponse(summary)
  }))
  renderStorageTab()
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByText('Disk Usage')).toBeNull()
  down = false
  await userEvent.click(retry)
  expect(await screen.findByText('From left to right: Imports 90%, Processed 10%')).toBeTruthy()
  expect(screen.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['Session 2', '80 B', 'Session 1', '20 B'])
})

it('adds a lifecycle rule, changes what it is for and removes it', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (
    jsonResponse(url === '/storage/summary' ? storageSummary : url.startsWith('/storage/files') ? { directory: 'imports', files: [] } : { enabled: false })
  )))
  renderStorageTab()
  await userEvent.click(await screen.findByRole('button', { name: '+ Add Rule' }))
  const rules = () => screen.getAllByRole<HTMLSelectElement>('combobox').filter((select) => select.querySelector('[value="raw_frames"]'))
  expect(rules()).toHaveLength(2)
  await userEvent.selectOptions(rules()[1]!, 'colmap_intermediates')
  await userEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!)
  expect(rules().map((select) => select.value)).toEqual(['colmap_intermediates'])
})

describe('StorageTab unreadable folders', () => {
  function stubSummary(errors: { location: string; error: string }[]) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/storage/summary') return jsonResponse({ ...storageSummary, errors })
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [] })
      throw new Error(`Unexpected request: ${url}`)
    }))
  }

  it('says which folders are missing from the totals', async () => {
    stubSummary([{ location: 'processed/3', error: 'Permission denied' }])
    renderStorageTab()
    const notice = (await screen.findByText(/totals are too low/)).closest('[role="status"]')!
    expect(notice.textContent).toContain('processed/3: Permission denied')
  })

  it('shows no notice when everything was read', async () => {
    stubSummary([])
    renderStorageTab()
    await screen.findByText('Disk Usage')
    expect(screen.queryByText(/totals are too low/)).toBeNull()
  })
})

describe('StorageTab executing a policy', () => {
  it('reads the storage totals again afterwards', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/storage/summary') return jsonResponse(storageSummary)
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [] })
      if (url === '/storage/apply-policy') {
        const { execute } = JSON.parse(String(init?.body)) as { execute: boolean }
        return jsonResponse(execute ? {
          ...dryRunResult, mode: 'execute', executed: { removed: ['a'], archived: [], failed: [], unrecorded: [] },
        } : dryRunResult)
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/storage/summary').length

    renderStorageTab()
    await screen.findByText('Lifecycle Policy')
    await choosePhotos()
    await userEvent.click(screen.getByRole('button', { name: 'Dry Run' }))
    const execute = screen.getByRole<HTMLButtonElement>('button', { name: 'Execute' })
    await waitFor(() => expect(execute.disabled).toBe(false))
    await userEvent.click(execute)
    const dialog = screen.getByRole('alertdialog').textContent
    expect(dialog).toContain('Delete the original photos of 3 sessions?')
    expect(dialog).toContain('West (#1)')
    expect(dialog).toContain('North (#3)')
    expect(dialog).toContain('cannot be undone')
    await userEvent.click(screen.getByRole('button', { name: 'Execute policy' }))

    await waitFor(() => expect(reads()).toBe(2))
    expect(execute.disabled).toBe(true)
    const request = fetchMock.mock.calls.filter(([url]) => url === '/storage/apply-policy')[1]?.[1]
    expect(JSON.parse(String(request?.body))).toMatchObject({ execute: true, preview_id: 'reviewed' })
  })

  it('names sessions, warns about same-disk moves and shows the actual destination', async () => {
    const archive_path = '/custom/exports/storage_archive/20261229/imports/West'
    const preview = {
      ...dryRunResult,
      candidates: [{ ...dryRunResult.candidates[0], action: 'archive' }],
      summary: { total_items: 1, total_bytes: 10, actions: { archive: 1 } },
    }
    const executed = { removed: [], archived: [{ path: 'West', archive_path }], failed: [], unrecorded: [] }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/storage/summary') return jsonResponse(storageSummary)
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [] })
      if (url === '/storage/apply-policy') {
        return jsonResponse(JSON.parse(String(init?.body)).execute ? { ...preview, mode: 'execute', executed } : preview)
      }
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderStorageTab()
    await screen.findByText('Lifecycle Policy')
    await choosePhotos('Age (days)')
    await userEvent.click(screen.getByRole('button', { name: 'Dry Run' }))
    await screen.findByText('Dry Run Result')
    await userEvent.click(screen.getByRole('button', { name: 'Execute' }))
    const dialog = screen.getByRole('alertdialog').textContent
    expect(dialog).toContain('Move the original photos of 1 session?')
    expect(dialog).toContain('West (#1)')
    expect(dialog).toContain('same disk')
    expect(dialog).not.toContain('cannot be undone')
    await userEvent.click(screen.getByRole('button', { name: 'Execute policy' }))
    expect(await screen.findByText('Moved: 1')).toBeTruthy()
    expect(screen.getByText(archive_path)).toBeTruthy()
    expect(useToast.getState().toasts[0]?.message).toContain('1 moved')
  })
})

describe('StorageTab deleting a file', () => {
  it('reads the folder and the totals again afterwards', async () => {
    const file = { name: 'old.zip', path: 'imports/old.zip', size_bytes: 10, modified: 0 }
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/storage/summary') return jsonResponse(storageSummary)
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [file] })
      if (init?.method === 'DELETE') return jsonResponse({})
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const reads = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path).length

    renderStorageTab()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete file' }))

    await waitFor(() => expect(reads('/storage/summary')).toBe(2))
    expect(reads('/storage/files?directory=imports')).toBe(2)
  })

  it('says when deleted files could not be recorded', async () => {
    const executed = { removed: ['a'], archived: [], failed: [], unrecorded: ['a'] }
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/storage/summary') return jsonResponse(storageSummary)
      if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
      if (url === '/storage/files?directory=imports') return jsonResponse({ directory: 'imports', files: [] })
      if (url === '/storage/apply-policy') {
        const { execute } = JSON.parse(String(init?.body)) as { execute: boolean }
        return jsonResponse(execute ? { ...dryRunResult, mode: 'execute', executed } : dryRunResult)
      }
      throw new Error(`Unexpected request: ${url}`)
    }))

    renderStorageTab()
    await screen.findByText('Lifecycle Policy')
    await choosePhotos()
    await userEvent.click(screen.getByRole('button', { name: 'Dry Run' }))
    const execute = screen.getByRole<HTMLButtonElement>('button', { name: 'Execute' })
    await waitFor(() => expect(execute.disabled).toBe(false))
    await userEvent.click(execute)
    await userEvent.click(screen.getByRole('button', { name: 'Execute policy' }))

    expect(await screen.findByText(/the record could not be/)).toBeTruthy()
  })
})

it('distinguishes an unavailable directory from an empty one', async () => {
  let down = true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/storage/summary') return jsonResponse(storageSummary)
    if (url === '/storage/backup-schedule') return jsonResponse({ enabled: false })
    return down ? new Response('unavailable', { status: 503 }) : jsonResponse({ directory: 'imports', files: [] })
  }))
  renderStorageTab()
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByText('No files in imports.')).toBeNull()
  down = false
  await userEvent.click(retry)
  expect(await screen.findByText('No files in imports.')).toBeTruthy()
})
