/** At most `n` of them, evenly apart, with the first and the last. */
export function evenly<T>(all: T[], n: number): T[] {
  if (all.length <= n) return all
  return Array.from({ length: n }, (_, i) => all[Math.round((i * (all.length - 1)) / (n - 1))]!)
}
