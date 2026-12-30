/** A day such as "14 Oct 2026", written the way this computer is set to. */
export const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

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
