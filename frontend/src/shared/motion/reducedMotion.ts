/** The in-app setting (carried to the root element by App) or the system's. */
export function prefersReducedMotion(): boolean {
  return document.documentElement.getAttribute('data-reduced-motion') === 'true' ||
    !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}
