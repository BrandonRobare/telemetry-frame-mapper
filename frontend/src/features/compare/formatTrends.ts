import { formatDay } from '../../shared/utils/day'

export function formatTrendValue(value: number | null, digits = 1): string {
  return value === null ? '—' : value.toFixed(digits)
}

export function formatTrendPercent(value: number | null): string {
  return value === null ? '—' : `${formatTrendValue(value)}%`
}

export function formatTrendDate(value: string | null): string {
  return value ? formatDay(value) : 'Unknown date'
}
