// The batteries flown in a session: reading them, and the form for a new one.
import { useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { FlightEntry } from '../../types/api'

export interface FlightEntryPayload {
  battery_id: string
  start_pct: number | null
  end_pct: number | null
  duration_s: number | null
  notes: string | null
}

export interface FlightEntryFormValues {
  batteryId: string
  startPct: string
  endPct: string
  durationMin: string
  notes: string
}

export type ParseResult =
  | { ok: true; payload: FlightEntryPayload }
  | { ok: false; error: string }

/** 750 is "12 min 30 s". */
export function formatDurationS(seconds: number | null | undefined): string {
  if (seconds == null) return '–'
  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  if (minutes === 0) return `${rest} s`
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`
}

/** "98% to 41%" */
export function chargeText({ start_pct: start, end_pct: end }: Pick<FlightEntry, 'start_pct' | 'end_pct'>): string {
  if (start === null && end === null) return '–'
  if (end === null) return `${start!.toFixed(0)}% at the start`
  if (start === null) return `${end.toFixed(0)}% at the end`
  return `${start.toFixed(0)}% to ${end.toFixed(0)}%`
}

function parseOptionalNumber(raw: string, label: string): number | null | string {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return `${label} must be a number.`
  return value
}

/** Validate the add-entry form and build the API payload (duration entered in minutes). */
export function parseFlightEntryForm(values: FlightEntryFormValues): ParseResult {
  const batteryId = values.batteryId.trim()
  if (!batteryId) return { ok: false, error: 'Name the battery.' }

  const pcts: Record<'start_pct' | 'end_pct', number | null> = {
    start_pct: null,
    end_pct: null,
  }
  for (const [key, raw, label] of [
    ['start_pct', values.startPct, 'The charge at the start'],
    ['end_pct', values.endPct, 'The charge at the end'],
  ] as const) {
    const parsed = parseOptionalNumber(raw, label)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    if (parsed !== null && (parsed < 0 || parsed > 100)) {
      return { ok: false, error: `${label} must be between 0 and 100.` }
    }
    pcts[key] = parsed
  }

  const durationMin = parseOptionalNumber(values.durationMin, 'The time')
  if (typeof durationMin === 'string') return { ok: false, error: durationMin }
  if (durationMin !== null && durationMin < 0) {
    return { ok: false, error: 'The time cannot be less than 0.' }
  }

  const notes = values.notes.trim()
  return {
    ok: true,
    payload: {
      battery_id: batteryId,
      start_pct: pcts.start_pct,
      end_pct: pcts.end_pct,
      duration_s: durationMin === null ? null : durationMin * 60,
      notes: notes === '' ? null : notes,
    },
  }
}

/** null asks nothing. */
export function useFlightEntries(sessionId: number | null) {
  return useQuery<FlightEntry[]>({
    queryKey: ['flight-entries', sessionId],
    queryFn: () => get<FlightEntry[]>(`/sessions/${sessionId}/flight-entries`),
    enabled: sessionId !== null,
  })
}
