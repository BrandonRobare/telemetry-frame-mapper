/** Times of a drive, in microseconds from its start, written as mm:ss.s. */
export function formatTime(us: number): string {
  const tenths = Math.floor(us / 100_000)
  const seconds = ((tenths % 600) / 10).toFixed(1).padStart(4, '0')
  return `${String(Math.floor(tenths / 600)).padStart(2, '0')}:${seconds}`
}

export function parseTime(text: string): number | null {
  const found = /^(\d{1,4}):([0-5]?\d(\.\d)?)$/.exec(text.trim())
  return found ? Math.round((Number(found[1]) * 60 + Number(found[2])) * 10) * 100_000 : null
}
