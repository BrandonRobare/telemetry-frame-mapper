// What each step of a session has come to, and what to do now, in a few words.
import type { PipelineStatus } from '../../shared/pipeline/usePipelineStatus'
import type { StageKey, StageState } from '../../shared/pipeline/stages'
import { capital, lower } from '../../shared/utils/capital'
import { countOf } from '../../shared/utils/count'
import type { Image, Reconstruction } from '../../types/api'

type Status = Pick<
  PipelineStatus,
  'source' | 'session' | 'importing' | 'run' | 'scene' | 'exported' | 'minutes' | 'states' | 'stageList' | 'nextAction' | 'condition' | 'readFailed'
>

/** The run whose placed photos can be counted: the scene's, else a finished one that left none. */
export const countedRun = ({ run, scene }: Pick<Status, 'run' | 'scene'>) =>
  scene ?? (run && !run.live && !run.failed ? run : null)

/** "69 of 71 photos placed", once the run's details have arrived. */
export function placedText(status: Status, details?: Pick<Reconstruction, 'frames_registered' | 'frames_used'>): string | null {
  const pictures = countedRun(status)?.pictures
  if (pictures != null) return `${countOf(pictures, 'picture')} placed`
  return details?.frames_registered == null ? null : `${details.frames_registered} of ${countOf(details.frames_used, 'photo')} placed`
}

/* What the check found on the photos that are left out, if it is the same on all of them. */
const LEFT_OUT: Partial<Record<string, [one: string, more: string]>> = {
  blurry: ['blurry one', 'blurry ones'],
  dark: ['dark one', 'dark ones'],
  bright: ['bright one', 'bright ones'],
  no_gps: ['without GPS', 'without GPS'],
}

/** "4 blurry ones", or only "4" if they are left out for different reasons. */
export function leftOut(count: number, photos: Pick<Image, 'usable' | 'flag'>[]): string {
  const flags = [...new Set(photos.filter((p) => !p.usable).map((p) => p.flag))]
  const kind = flags.length === 1 && flags[0] ? LEFT_OUT[flags[0]]?.[count === 1 ? 0 : 1] : undefined
  return kind ? `${count} ${kind}` : String(count)
}

function usedText({ photo_count, usable_count }: NonNullable<Status['session']>, photos: Pick<Image, 'usable' | 'flag'>[]): string {
  const left = photo_count - usable_count
  return left === 0 ? 'All used' : `${usable_count} used, ${leftOut(left, photos)} skipped`
}

const WATCHED: Partial<Record<string, string>> = {
  'Watch the inspection': 'inspecting the clips',
  'Watch the measurement': 'measuring the drive',
}

function nowText({ run, importing, nextAction, condition, readFailed }: Status, state: StageState): string {
  if (state === 'unknown') return readFailed ? 'Could not load' : 'Loading…'
  if (run?.live || importing) return `Now: ${lower(condition)}`
  if (state === 'failed' && run?.failed) return `${run.title} failed`
  const watched = WATCHED[nextAction.label]
  if (watched) return `Now: ${watched}`
  return `${state === 'failed' ? 'Failed. ' : ''}Next: ${lower(nextAction.label)}`
}

/** A line for every step. One that has not begun says what it will do. */
export function stepTexts(status: Status, photos: Pick<Image, 'usable' | 'flag'>[], placed: string | null): Record<StageKey, string> {
  const { source, session, run, scene, exported, minutes, states, stageList } = status
  const drive = source === 'tesla'
  const done: Record<StageKey, string> = {
    import: drive ? (minutes ? `${countOf(minutes.total, 'minute')} of clips` : 'Clips added') : countOf(session?.photo_count ?? 0, 'photo'),
    review: drive
      ? (minutes ? `${minutes.complete} of ${countOf(minutes.total, 'minute')} with every camera` : 'Clips inspected')
      : session ? usedText(session, photos) : '',
    // A drive's build places its pictures itself, and does not say when it has.
    align: run?.live ? (drive ? 'Part of the build' : 'Photos placed') : placed ?? `${drive ? 'Pictures' : 'Photos'} placed`,
    train: scene?.name ?? '',
    view: 'Open the scene',
    export: '',
  }
  const files = exported.join(', ')
  const later: Partial<Record<StageKey, string>> = {
    view: scene ? `${scene.title} can still be opened` : undefined,
    export: files ? capital(files) : scene && !drive ? 'Nothing exported yet' : undefined,
  }
  done.export = later.export ?? ''
  return Object.fromEntries(stageList.map(({ key, description }) => {
    const state = states[key]
    return [key, state === 'done' ? done[key] : state === 'pending' ? later[key] ?? description : nowText(status, state)]
  })) as Record<StageKey, string>
}

/** The line on the picture: what it shows, and what a newer run is doing. null: not known yet. */
export function pictureLine(status: Status, placed: string | null): { name: string; text: string } | null {
  const { run, scene, condition, session, source } = status
  if (run === undefined) return null
  const newer = run && run.id !== scene?.id ? run : null
  const news = newer?.live ? `${newer.title}: ${lower(condition)}.` : newer?.failed ? `${newer.title} failed.` : ''
  if (scene) return { name: `${scene.name}.`, text: [placed && `${placed}.`, news].filter(Boolean).join(' ') }
  return { name: 'No scene yet.', text: news || (source === 'drone' && session?.photo_count ? 'This is one of the photos.' : '') }
}
