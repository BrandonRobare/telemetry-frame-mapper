import { formatTime } from './time'
import { ROLES, type TeslaTiming } from './useTeslaCapture'

type Minute = TeslaTiming['minutes'][number]

const GAP_US = 1_000_000 // files lose up to about half a second; a solver bridges up to one

export const rolesOf = (minutes: Minute[]) =>
  ROLES.filter(([role]) => minutes.some((m) => m.cameras.some((c) => c.role === role)))

/** "minute 2" or "minutes 2 to 5, 9". */
function numbered(indexes: number[]): string {
  const runs: [number, number][] = []
  for (const index of indexes) {
    const last = runs.at(-1)
    if (last && last[1] === index) last[1] = index + 1
    else runs.push([index + 1, index + 1])
  }
  const text = runs.map(([a, b]) => (a === b ? `${a}` : `${a} to ${b}`)).join(', ')
  return `${indexes.length > 1 ? 'minutes' : 'minute'} ${text}`
}

const COUNTS = ['No', 'The', 'Both', 'All three', 'All four', 'All five', 'All six']

/** How the cameras line up over the whole drive: the main thing first. */
export function timingWords(minutes: Minute[]): [string, ...string[]] {
  const roles = rolesOf(minutes)
  const unaligned = minutes.filter((m) => m.cameras.some((c) => c.offset_us === null))
  const missing = minutes.filter((m) => m.cameras.length < roles.length)
  const gaps = minutes.flatMap((m, i) => {
    const before = i ? minutes[i - 1]!.end_us : 0
    return m.start_us - before > GAP_US ? [`${formatTime(before)} to ${formatTime(m.start_us)}`] : []
  })
  const cameras = `${COUNTS[roles.length]} ${roles.length === 1 ? 'camera lines' : 'cameras line'} up`
  const without = numbered(missing.map((m) => m.index))
  return [
    unaligned.length
      ? `Not lined up: ${numbered(unaligned.map((m) => m.index))}.`
      : missing.length
        ? `The cameras line up, but one has no file: ${without}.`
        : `${cameras}${minutes.length > 1 ? ` in all ${minutes.length} minutes` : ''}.`,
    ...(unaligned.length && missing.length ? [`A camera has no file: ${without}.`] : []),
    ...(gaps.length ? [`Nothing recorded: ${gaps.join(', ')}.`] : []),
    ...(minutes.some((m) => m.cameras.some((c) => c.reason === 'not_enough_evidence'))
      ? ['Parked minutes often cannot be lined up, because their clips carry no telemetry. That is normal.']
      : []),
  ]
}
