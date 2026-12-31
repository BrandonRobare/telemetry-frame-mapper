// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { timingWords } from './timingWords'

const minute = (index: number, roles: string[]) => ({
  index, start_us: index * 60e6, end_us: (index + 1) * 60e6, cameras: roles.map((role) => ({ role, offset_us: 0, reason: null })),
})
const words = (...minutes: ReturnType<typeof minute>[]) => timingWords(minutes as never)

it('claims every camera in every minute only when that is so', () => {
  expect(words(minute(0, ['front', 'back']), minute(1, ['front', 'back']))).toEqual(['Both cameras line up in all 2 minutes.'])
  expect(words(minute(0, ['front', 'back']), minute(1, ['front']))).toEqual(['The cameras line up, but one has no file: minute 2.'])
})
