/** "90%", or null while it is not known. */
export const percent = (value: number | null | undefined) => (value == null ? null : `${value.toFixed(0)}%`)
