const TRAINERS: Record<string, string> = { metal_msplat: 'msplat', cuda_gsplat: 'gsplat' }
const number = new Intl.NumberFormat('en-US')

/** The settings a run was made with, in one line. */
export function settingsLine({ splat_backend: trainer, iterations, max_gaussians }: {
  splat_backend: string | null
  iterations: number
  max_gaussians: number
}): string {
  if (trainer === null) return 'Camera positions only: no splat trainer was found.'
  return `Settings: ${TRAINERS[trainer] ?? trainer}, ${number.format(iterations)} iterations, at most ${number.format(max_gaussians)} Gaussians.`
}
