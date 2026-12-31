import { useMapStore } from '../../shared/stores/mapStore'

/** How strongly the slope of the ground covers the map. */
export default function SlopePanel({ loading, error }: { loading: boolean; error: Error | null }) {
  const opacity = useMapStore((s) => s.slopeOpacity)
  const setOpacity = useMapStore((s) => s.setSlopeOpacity)
  if (error) return <p role="alert">{error.message}</p>
  if (loading) return <p role="status">Loading the slope…</p>
  return (
    <label>
      Slope, opacity
      <input
        type="range" min="0" max="1" step="0.05" value={opacity}
        onChange={(event) => setOpacity(Number(event.target.value))}
      />
    </label>
  )
}
