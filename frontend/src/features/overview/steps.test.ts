// level: unit; area: platform-ops
import { expect, it } from 'vitest'
import { deriveSessionState, type SessionInputs } from '../../shared/pipeline/stages'
import type { SessionRun } from '../../shared/pipeline/usePipelineStatus'
import { countedRun, pictureLine, placedText, stepTexts } from './steps'

const run = (id: number, over: Partial<SessionRun> = {}): SessionRun => ({
  id, title: `Run ${id}`, name: `Run ${id}, quick`, status: 'complete', live: false, failed: false, error: null, picture: null, pictures: null, ...over,
})
const tools = { colmap_available: true, accelerator: { splat_backend_available: true } }
const preflight = { safe_to_reconstruct: 'yes', coverage: { footprint_count: 9 } } as const

type Over = Partial<Omit<Parameters<typeof stepTexts>[0], 'session'>>

/** A session as Overview gets it, from the same facts as in the app. */
function at(inputs: Partial<SessionInputs>, over: Over = {}) {
  const session = { photo_count: 75, usable_count: 71 }
  const { stages, ...status } = deriveSessionState({ session, jobs: [], tools, preflight, ...inputs })
  return {
    ...status, states: stages, source: inputs.source ?? 'drone', run: null, scene: null, exported: [], minutes: null,
    condition: 'No run yet', readFailed: false, ...over, session: { ...session, ...inputs.session },
  } as unknown as Parameters<typeof stepTexts>[0]
}

const blurry = Array.from({ length: 4 }, () => ({ usable: false, flag: 'blurry' }))
const complete = [{ id: 1, status: 'complete' as const, step: 'done' }]
const scene = run(1)

it('says of a finished flight what every step came to', () => {
  const status = at({ jobs: complete }, { run: scene, scene, condition: 'Scene ready' })
  const placed = placedText(status, { frames_registered: 69, frames_used: 71 })
  expect(stepTexts(status, blurry, placed)).toEqual({
    import: '75 photos',
    review: '71 used, 4 blurry ones skipped',
    align: '69 of 71 photos placed',
    train: 'Run 1, quick',
    view: 'Next: open the scene',
    export: 'Nothing exported yet',
  })
  expect(pictureLine(status, placed)).toEqual({ name: 'Run 1, quick.', text: '69 of 71 photos placed.' })
})

it('says of a new session what the steps ahead will do', () => {
  const texts = stepTexts(at({}), blurry, null)
  expect(texts.align).toBe('Next: start a run')
  expect(texts.train).toBe('The app builds the 3D scene from the placed photos.')
  expect(texts.view).toBe('Look around in the scene, measure, and add notes.')
  expect(texts.export).toBe('Make files for other programs, a report, or a link to share.')
})

it.each([
  [75, [], 'All used'],
  [74, ['blurry'], '74 used, 1 blurry one skipped'],
  [73, ['dark', 'dark'], '73 used, 2 dark ones skipped'],
  [73, ['bright', 'bright'], '73 used, 2 bright ones skipped'],
  [73, ['no_gps', 'no_gps'], '73 used, 2 without GPS skipped'],
  [73, ['blurry', 'dark'], '73 used, 2 skipped'],
  // Good ones that a person left out, and photos that have not arrived yet.
  [73, ['good', 'good'], '73 used, 2 skipped'],
  [73, [], '73 used, 2 skipped'],
])('%i usable photos of 75, the others %j: %s', (usable_count, flags, text) => {
  const photos = [{ usable: true, flag: 'dark' }, ...flags.map((flag) => ({ usable: false, flag }))]
  expect(stepTexts(at({ session: { photo_count: 75, usable_count } }), photos, null).review).toBe(text)
})

it('names a run that goes on, and the scene from before it', () => {
  const live = run(4, { status: 'running_gsplat', live: true })
  const status = at({ jobs: [...complete, { id: 4, status: 'running_gsplat' }] }, { run: live, scene, condition: 'Training, 62%' })
  const texts = stepTexts(status, [], '69 of 71 photos placed')
  // The number belongs to the older run.
  expect(texts.align).toBe('Photos placed')
  expect(texts.train).toBe('Now: training, 62%')
  expect(texts.view).toBe('Run 1 can still be opened')
  expect(texts.export).toBe('Nothing exported yet')
  expect(pictureLine(status, '69 of 71 photos placed')).toEqual({ name: 'Run 1, quick.', text: '69 of 71 photos placed. Run 4: training, 62%.' })
  expect(pictureLine({ ...status, scene: null }, null)).toEqual({ name: 'No scene yet.', text: 'Run 4: training, 62%.' })
})

it('names a run that failed', () => {
  const failed = run(4, { status: 'failed', failed: true })
  const status = at({ jobs: [{ id: 4, status: 'failed' }] }, { run: failed, condition: 'Last run failed' })
  expect(stepTexts(status, [], null).align).toBe('Run 4 failed')
  expect(pictureLine(status, null)).toEqual({ name: 'No scene yet.', text: 'Run 4 failed.' })
  expect(countedRun(status)).toBeNull()
  expect(pictureLine({ ...status, scene }, null)).toEqual({ name: 'Run 1, quick.', text: 'Run 4 failed.' })
})

it('counts the photos of a run that only placed them', () => {
  const status = at({ jobs: [{ id: 2, status: 'complete', step: 'colmap_only' }] }, { run: run(2) })
  const placed = placedText(status, { frames_registered: 14, frames_used: 14 })
  expect(stepTexts(status, [], placed)).toMatchObject({ align: '14 of 14 photos placed', train: 'Next: run again' })
  expect(pictureLine(status, placed)).toEqual({ name: 'No scene yet.', text: 'This is one of the photos.' })
})

it('says how many were placed only once that is known', () => {
  const status = at({ jobs: complete }, { run: scene, scene })
  expect(placedText(status)).toBeNull()
  expect(placedText(status, { frames_registered: null, frames_used: 71 })).toBeNull()
  expect(stepTexts(status, [], null).align).toBe('Photos placed')
})

it('names what was exported', () => {
  const status = at({ jobs: complete, exported: true }, { run: scene, scene, exported: ['orthomosaic', 'mesh'] })
  expect(stepTexts(status, [], null)).toMatchObject({ view: 'Open the scene', export: 'Orthomosaic, mesh' })
})

const minutes = { total: 4, complete: 3 }
const built = run(2, { title: 'Scene 2', name: 'Scene 2', pictures: 288 })

it.each<[string, Partial<SessionInputs>, Over, object]>([
  ['not inspected', { inspection: 'not_inspected' }, {}, { import: 'Clips added', review: 'Next: inspect the clips' }],
  ['being inspected', { inspection: 'running' }, {}, { review: 'Now: inspecting the clips' }],
  ['inspection failed', { inspection: 'failed' }, {}, { review: 'Failed. Next: inspect the clips again' }],
  ['being measured', { inspection: 'complete', drives: [{ measurement_state: 'running', window_saved: false, scene_possible: false }] }, { minutes },
    { import: '4 minutes of clips', review: 'Now: measuring the drive' }],
  ['with a window', { inspection: 'complete', drives: [{ measurement_state: 'complete', window_saved: true, scene_possible: true }] }, { minutes },
    { review: '3 of 4 minutes with every camera', align: 'Next: build a scene', export: 'A drive cannot be exported yet.' }],
  ['being built', { inspection: 'complete', scenes: [{ state: 'running' }] }, { minutes, run: { ...built, live: true }, condition: 'Building the scene, 40%' },
    { align: 'Part of the build', train: 'Now: building the scene, 40%' }],
  ['with a scene', { inspection: 'complete', scenes: [{ state: 'complete' }] }, { run: built, scene: built },
    { review: 'Clips inspected', align: '288 pictures placed', train: 'Scene 2', view: 'Next: open the scene', export: 'A drive cannot be exported yet.' }],
])('a drive, %s', (_, inputs, over, texts) => {
  const status = at({ source: 'tesla', session: { photo_count: 0, usable_count: 0 }, ...inputs }, over)
  expect(stepTexts(status, [], placedText(status))).toMatchObject(texts)
})

it('has no photo to name on a drive', () => {
  expect(pictureLine(at({ source: 'tesla', inspection: 'not_inspected' }), null)).toEqual({ name: 'No scene yet.', text: '' })
})

it('does not call a failed request loading', () => {
  expect(stepTexts(at({ jobs: undefined }), [], null).align).toBe('Loading…')
  expect(stepTexts(at({ jobs: undefined }, { readFailed: true }), [], null).align).toBe('Could not load')
})
