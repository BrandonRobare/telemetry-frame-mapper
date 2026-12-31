import { SkeletonCard } from '../components/Skeleton'

/* Announced, not silent: a screen reader hears the screen is loading rather than
   landing in an empty region while the chunk arrives. */
export function ScreenLoading() {
  return (
    <div role="status" aria-live="polite" aria-busy="true" className="flex flex-1 p-4">
      <span className="sr-only">Loading tab…</span>
      <SkeletonCard style={{ flex: 1 }} />
    </div>
  )
}

/** The same for View, on the dark ground of the scene and the map: nothing white flashes before them. */
export function ViewLoading() {
  return (
    <div className="fm-ground" data-theme="dark">
      <p role="status" className="fm-scene-cover">Loading…</p>
    </div>
  )
}
