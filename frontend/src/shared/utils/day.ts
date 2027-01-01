/** A day such as "14 Oct 2026", written the way this computer is set to.
    JavaScript takes a plain day as midnight in Greenwich, which is the day before in America. */
export const formatDay = (iso: string) =>
  new Date(iso.length === 10 ? `${iso}T00:00` : iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** "Today 15:02", "26 Dec", and the year too if it is another one. */
export function formatWhen(iso: string, now = new Date()): string {
  const date = new Date(iso)
  if (date.toDateString() === now.toDateString()) {
    return `Today ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
  }
  return date.getFullYear() === now.getFullYear()
    ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
    : formatDay(iso)
}

/** "14 Oct, 10:02", and the year too if it is another one. */
export const formatMoment = (iso: string, now = new Date()) =>
  new Date(iso).toLocaleString(undefined, {
    day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
    ...(new Date(iso).getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  })
