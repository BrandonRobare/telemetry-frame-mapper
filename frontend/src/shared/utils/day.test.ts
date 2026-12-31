// level: unit; area: frontend-shared
import { expect, it, vi } from 'vitest'
import { formatDay, formatMoment } from './day'

it('gives the year only when it is another one', () => {
  const now = new Date('2026-12-30T12:00:00')
  expect(formatMoment('2026-10-14T10:02:00', now)).not.toContain('2026')
  expect(formatMoment('2025-10-14T10:02:00', now)).toContain('2025')
})

it('keeps a plain day west of Greenwich', () => {
  vi.stubEnv('TZ', 'America/New_York')
  expect(formatDay('2026-06-01')).toBe(formatDay('2026-06-01T12:00:00'))
  vi.unstubAllEnvs()
})
