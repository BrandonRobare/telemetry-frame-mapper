// level: component; area: platform-ops
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastStack } from '../../shared/components/ToastStack'
import { useToast } from '../../shared/hooks/useToast'
import { formatMoment } from '../../shared/utils/day'
import { jsonResponse, mockApi, renderWithQuery } from '../../test/api'
import { listed } from '../../test/sessions'
import type { PolicyResult } from '../../types/api'
import StorageTab from './StorageTab'

const SUMMARY = {
  total_bytes: 1000,
  by_type: { imports: 896, processed: 100, exports: 4, data: 0 },
  by_session: [{ session_id: '1', bytes: 20 }, { session_id: 'thumbs', bytes: 5 }, { session_id: '2', bytes: 80 }, { session_id: '9', bytes: 7 }, { session_id: '3', bytes: 0 }],
  orphaned_uploads: { count: 0, bytes: 0 },
  errors: [] as { location: string; error: string }[],
}

const photos = (name: string, action = 'delete') => ({
  path: `/data/imports/${name}`, bytes: 400_000_000, reason: '', action, directory: true, session_id: name.length, session_name: name,
})
const scene = (action: string) => ({ path: '/data/exports/4/splat.ply', bytes: 10, reason: '', action, directory: false, session_id: null, session_name: null })
const preview = (...candidates: PolicyResult['candidates']): PolicyResult => ({
  mode: 'dry-run', preview_id: 'reviewed', candidates,
  summary: { total_items: candidates.length, total_bytes: 1_200_000_000, actions: {} },
} as PolicyResult)
const nothing = { removed: [] as string[], archived: [] as object[], failed: [] as object[], unrecorded: [] as string[] }

let summary: () => Response
let files: Record<string, object[]>
let list: PolicyResult
let executed: Partial<typeof nothing>
let backup: object
let asked: ReturnType<typeof mockApi>
beforeEach(() => {
  summary = () => jsonResponse(SUMMARY)
  files = { imports: [], processed: [], exports: [{ name: 'old.zip', path: '/data/exports/old.zip', size_bytes: 10, modified: 0 }] }
  list = preview(photos('West'), photos('East side'))
  executed = {}
  backup = { enabled: false }
  asked = mockApi((url, init) => {
    if (url === '/storage/summary') return summary()
    if (url === '/storage/backup-schedule') return jsonResponse(backup)
    if (url === '/sessions') return jsonResponse([listed(1, 'North field'), listed(2, 'Barn roof')])
    if (url.startsWith('/storage/files')) return jsonResponse({ directory: '', files: files[url.split('=')[1]!] })
    if (url.startsWith('/storage/file?')) { files.exports = []; return jsonResponse({}) }
    if (url === '/storage/apply-policy') {
      return jsonResponse(JSON.parse(String(init.body)).execute ? { ...list, mode: 'execute', executed: { ...nothing, ...executed } } : list)
    }
    throw new Error(`Unexpected request: ${url}`)
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useToast.setState({ toasts: [] }) })

const show = async () => {
  renderWithQuery(<><StorageTab /><ToastStack /></>)
  await screen.findByRole('table', { name: 'What is kept' })
}
const rowsOf = (name: string) => within(screen.getByRole('table', { name })).getAllByRole('row').slice(1)
  .map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent.trim()))
const button = (name: string | RegExp) => screen.queryByRole<HTMLButtonElement>('button', { name })
const sent = () => asked.mock.calls.filter(([url]) => url === '/storage/apply-policy').map(([, init]) => JSON.parse(String(init!.body)))
const reads = (url: string) => asked.mock.calls.filter(([one]) => one === url).length

async function choose(what = 'Original photos', which = 'Old ones') {
  await userEvent.selectOptions(screen.getAllByLabelText('What').at(-1)!, what)
  await userEvent.click(screen.getAllByRole('radio', { name: which }).at(-1)!)
}

it('shows what fills the disk, and whose the small pictures are', async () => {
  await show()
  expect(rowsOf('What is kept').map(([, ...numbers]) => numbers)).toEqual([['896 B', '90%'], ['100 B', '10%'], ['4 B', 'under 1%'], ['0 B', '0%']])
  await waitFor(() => expect(rowsOf('Small pictures of each session')).toEqual([
    ['Barn roof', '80 B'], ['North field', '20 B'], ['Session 9, deleted', '7 B'], ['Pictures of scenes', '5 B'],
  ]))
})

it('offers to try again when nothing could be read, and names what is missing from the totals', async () => {
  summary = () => jsonResponse({}, 503)
  renderWithQuery(<StorageTab />)
  await screen.findByRole('button', { name: 'Try again' })
  expect(screen.queryByRole('table')).toBeNull()
  summary = () => jsonResponse({ ...SUMMARY, errors: [{ location: 'processed/3', error: 'Permission denied' }] })
  await userEvent.click(button('Try again')!)
  const notice = (await screen.findByText(/totals are too low/)).closest('[role="status"]')!
  expect(notice.textContent).toContain('processed/3: Permission denied')
})

describe('clearing out', () => {
  it('chooses nothing by itself, and says what is missing', async () => {
    await show()
    const look = button('Show what would go')!
    expect(screen.getByLabelText<HTMLSelectElement>('What').value).toBe('')
    expect(within(screen.getByRole('group', { name: 'Which of them' })).getAllByRole<HTMLInputElement>('radio').some((one) => one.checked)).toBe(false)
    expect(look.disabled).toBe(true)
    expect(document.getElementById(look.getAttribute('aria-describedby')!)!.textContent).toBe('Choose what, and which of them.')
    await choose()
    expect(look.disabled).toBe(false)
    const days = screen.getByLabelText('Older than (days)')
    fireEvent.change(days, { target: { value: '' } })
    expect(look.disabled).toBe(true)
    fireEvent.change(days, { target: { value: '366' } })
    expect(look.disabled).toBe(true)
  })

  it.each([
    ['Original photos', 'Old ones', /move to exports\/storage_archive, and the sessions keep working/],
    ['Original photos', 'All, on a full disk', /deleted, whatever their age. Their sessions cannot be run again/],
    [/^Working files/, 'Old ones', /They are deleted. Nothing needs them/],
    [/^3D scenes/, 'All, on a full disk', /Only a new run makes them again/],
  ])('says before it what happens to %s, %s', async (what, which, words) => {
    await show()
    const select = screen.getByLabelText<HTMLSelectElement>('What')
    await choose([...select.options].find((one) => one.text.match(what))!.text, which)
    const field = screen.getByRole('spinbutton')
    expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent).toMatch(words)
  })

  it('deletes only what was shown, after a question that names it', async () => {
    executed = { removed: ['a', 'b'] }
    await show()
    expect(button(/^Delete photos/)).toBeNull()
    await choose('Original photos', 'All, on a full disk')
    await userEvent.click(button('Show what would go')!)
    await waitFor(() => expect(rowsOf('What would go')).toEqual([
      ['Original photos of West', '381.5 MB', 'Is deleted'], ['Original photos of East side', '381.5 MB', 'Is deleted'],
    ]))
    await userEvent.click(button('Delete photos…')!)
    const dialog = screen.getByRole('alertdialog', { name: 'Delete the original photos of 2 sessions?' })
    expect(within(dialog).getAllByRole('listitem').map((one) => one.textContent)).toEqual(['West', 'East side'])
    expect(dialog.textContent).toContain('They cannot be brought back, and these sessions cannot be run again.')
    expect(dialog.textContent).toContain('1.12 GB in all.')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete photos' }))
    const said = await screen.findByText('2 items deleted.')
    await waitFor(() => expect(document.activeElement).toBe(said))
    expect(button(/^Delete photos/)).toBeNull()
    expect(sent()).toEqual([
      { rules: [{ target: 'raw_frames', age_days: null, disk_pct: 80 }], execute: false },
      { rules: [{ target: 'raw_frames', age_days: null, disk_pct: 80 }], execute: true, preview_id: 'reviewed' },
    ])
    await waitFor(() => expect(reads('/storage/summary')).toBe(2))
    expect(reads('/storage/files?directory=imports')).toBe(2)
  })

  it('calls a move a move, and says where the files are', async () => {
    list = preview(photos('West', 'archive'))
    executed = { archived: [{ path: 'West', archive_path: '/exports/storage_archive/1/imports/West' }] }
    await show()
    await choose()
    await userEvent.click(button('Show what would go')!)
    await userEvent.click(await screen.findByRole('button', { name: 'Move these files…' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Move the original photos of 1 session?' })
    expect(dialog.textContent).toContain('frees no space if exports is on the same disk')
    expect(dialog.textContent).not.toContain('brought back')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Move these files' }))
    expect(await screen.findByText('1 moved.')).toBeTruthy()
    expect(screen.getByText('/exports/storage_archive/1/imports/West')).toBeTruthy()
  })

  it('names both when some are deleted and some are moved, and what did not work', async () => {
    list = preview(photos('West', 'archive'), scene('delete'))
    executed = { removed: ['a'], failed: [{ path: '/data/x', reason: 'Permission denied' }], unrecorded: ['a'] }
    await show()
    await choose()
    await userEvent.click(button('Show what would go')!)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete and move these files…' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete and move these files?' })
    expect(dialog.textContent).toContain('This deletes 1 file of finished runs:They cannot be brought back.And it moves the original photos of 1 session:West')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete and move these files' }))
    expect(await screen.findByText('1 item deleted and 1 failed.')).toBeTruthy()
    expect(screen.getByText('/data/x: Permission denied')).toBeTruthy()
    expect(screen.getByText(/the record could not be updated/)).toBeTruthy()
  })

  it('takes the list away when a rule changes', async () => {
    await show()
    await choose()
    await userEvent.click(button('Show what would go')!)
    await screen.findByRole('table', { name: 'What would go' })
    fireEvent.change(screen.getByLabelText('Older than (days)'), { target: { value: '1' } })
    expect(screen.queryByRole('table', { name: 'What would go' })).toBeNull()
    expect(button(/^Delete photos/)).toBeNull()
  })

  it('takes more than one rule', async () => {
    await show()
    await choose()
    await userEvent.click(button('Add a rule')!)
    expect(button('Show what would go')!.disabled).toBe(true)
    await choose('Working files of finished runs (safe to delete)', 'All, on a full disk')
    await userEvent.click(button('Remove rule 1')!)
    expect(button(/^Remove/)).toBeNull()
    list = preview()
    await userEvent.click(button('Show what would go')!)
    expect(await screen.findByText('Nothing like this is there.')).toBeTruthy()
    expect(sent()).toEqual([{ rules: [{ target: 'colmap_intermediates', age_days: null, disk_pct: 80 }], execute: false }])
  })

  it('says why it was refused', async () => {
    await show()
    await choose()
    await userEvent.click(button('Show what would go')!)
    await userEvent.click(await screen.findByRole('button', { name: 'Delete photos…' }))
    asked.mockImplementation(async () => jsonResponse({ detail: 'The files have changed. Look at the list again.' }, 422))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete photos' }))
    expect((await screen.findByText('The files have changed. Look at the list again.')).getAttribute('role')).toBe('alert')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

describe('single files', () => {
  it('deletes one after asking, and reads the folder and the totals again', async () => {
    await show()
    expect(await screen.findByText('No files directly in Imports.')).toBeTruthy()
    await userEvent.click(screen.getByRole('radio', { name: 'Exports' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete old.zip' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain('This deletes old.zip (10 B). It cannot be brought back.')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete file' }))
    expect(await screen.findByText('No files directly in Exports.')).toBeTruthy()
    expect(asked.mock.calls.some(([url, init]) => url === '/storage/file?directory=exports&filename=old.zip' && init?.method === 'DELETE')).toBe(true)
    await waitFor(() => expect(reads('/storage/summary')).toBe(2))
  })

  it('keeps the question open and says so when it does not work', async () => {
    await show()
    await userEvent.click(screen.getByRole('radio', { name: 'Exports' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Delete old.zip' }))
    asked.mockImplementation(async () => jsonResponse({ detail: 'Permission denied' }, 403))
    await userEvent.click(button('Delete file')!)
    expect(await screen.findByText('Could not delete old.zip: Permission denied')).toBeTruthy()
    expect(screen.getByRole('alertdialog')).toBeTruthy()
  })
})

describe('daily backup', () => {
  const at = '2026-12-30T03:00:00Z'
  const next = '2026-12-31T03:00:00Z'
  it.each([
    [{ enabled: false }, 'Off. Set it up in config.yaml under backup.'],
    [{ enabled: true, daily_at: '03:00', next_run: next, last_run: at, result: { status: 'success', snapshot_id: 'a1' } }, `The last one was made on ${formatMoment(at)} (a1).`],
    [{ enabled: true, daily_at: '03:00', next_run: next, last_run: null, result: null }, `Every day at 03:00, by the clock of the server. The next one is on ${formatMoment(next)}.`],
    [{ enabled: true, daily_at: '03:00', next_run: null, last_run: at, result: { status: 'failed' }, running: true }, 'The last backup failed. Look in the log of the server, and at backup in config.yaml.'],
  ])('says how it stands: %o', async (state, words) => {
    backup = state
    await show()
    expect(await screen.findByText(words)).toBeTruthy()
  })
})
