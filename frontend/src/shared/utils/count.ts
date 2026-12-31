/** "1 photo", "4 photos". */
export const countOf = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : more}`
