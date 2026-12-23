import type { Transition, Variants } from 'framer-motion'

/* Centralized motion presets so transitions stay consistent and subtle.
   Reduced motion (setting or system) skips them all; see App.tsx. */

export const easeOut = [0.22, 1, 0.36, 1] as const
export const durations = { fast: 0.12, base: 0.18, slow: 0.28 } as const

export const tabTransition: Transition = { duration: durations.base, ease: easeOut }

/** Cross-fade for tab panel transitions. */
export const fade: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
}
