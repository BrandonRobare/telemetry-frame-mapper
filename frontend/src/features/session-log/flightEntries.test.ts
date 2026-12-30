import { describe, expect, it } from 'vitest'
import { chargeText, formatDurationS, parseFlightEntryForm } from './flightEntries'

describe('formatDurationS', () => {
  it('shows a dash for an unknown one', () => {
    expect(formatDurationS(null)).toBe('–')
    expect(formatDurationS(undefined)).toBe('–')
  })

  it('formats sub-minute durations as seconds', () => {
    expect(formatDurationS(42)).toBe('42 s')
  })

  it('formats whole minutes', () => {
    expect(formatDurationS(600)).toBe('10 min')
  })

  it('formats minutes and seconds', () => {
    expect(formatDurationS(750)).toBe('12 min 30 s')
  })

  it('rounds fractional seconds', () => {
    expect(formatDurationS(89.6)).toBe('1 min 30 s')
  })

  it('formats zero as 0 s', () => {
    expect(formatDurationS(0)).toBe('0 s')
  })
})

it('says what is known about the charge', () => {
  expect(chargeText({ start_pct: 98, end_pct: 41 })).toBe('98% to 41%')
  expect(chargeText({ start_pct: 98, end_pct: null })).toBe('98% at the start')
  expect(chargeText({ start_pct: null, end_pct: 0 })).toBe('0% at the end')
  expect(chargeText({ start_pct: null, end_pct: null })).toBe('–')
})

describe('parseFlightEntryForm', () => {
  it('builds a payload from filled fields (duration minutes -> seconds)', () => {
    const result = parseFlightEntryForm({
      batteryId: ' B-03 ',
      startPct: '98',
      endPct: '34',
      durationMin: '18',
      notes: ' windy ',
    })
    expect(result).toEqual({
      ok: true,
      payload: {
        battery_id: 'B-03',
        start_pct: 98,
        end_pct: 34,
        duration_s: 1080,
        notes: 'windy',
      },
    })
  })

  it('omits empty optional fields as null', () => {
    const result = parseFlightEntryForm({
      batteryId: 'B-01',
      startPct: '',
      endPct: '',
      durationMin: '',
      notes: '',
    })
    expect(result).toEqual({
      ok: true,
      payload: {
        battery_id: 'B-01',
        start_pct: null,
        end_pct: null,
        duration_s: null,
        notes: null,
      },
    })
  })

  it('requires a battery id', () => {
    const result = parseFlightEntryForm({
      batteryId: '   ',
      startPct: '',
      endPct: '',
      durationMin: '',
      notes: '',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/battery/i)
  })

  it('rejects percentages outside 0-100', () => {
    for (const [startPct, endPct] of [
      ['120', ''],
      ['', '-5'],
    ] as const) {
      const result = parseFlightEntryForm({
        batteryId: 'B-01',
        startPct,
        endPct,
        durationMin: '',
        notes: '',
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toMatch(/0.*100/)
    }
  })

  it('rejects non-numeric percentages and durations', () => {
    const bad = parseFlightEntryForm({
      batteryId: 'B-01',
      startPct: 'abc',
      endPct: '',
      durationMin: '',
      notes: '',
    })
    expect(bad.ok).toBe(false)

    const badDuration = parseFlightEntryForm({
      batteryId: 'B-01',
      startPct: '',
      endPct: '',
      durationMin: 'later',
      notes: '',
    })
    expect(badDuration.ok).toBe(false)
  })

  it('rejects negative durations', () => {
    const result = parseFlightEntryForm({
      batteryId: 'B-01',
      startPct: '',
      endPct: '',
      durationMin: '-3',
      notes: '',
    })
    expect(result.ok).toBe(false)
  })
})
