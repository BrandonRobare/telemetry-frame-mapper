/** A day such as "14 Oct 2026", written the way this computer is set to. */
export const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
