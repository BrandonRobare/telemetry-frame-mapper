import { useMapStore } from '../../shared/stores/mapStore'

/** What choosing a footprint does, from the map and from the list beside it: the scene of
    its session. Side by side the scene is already there, so the panel stays. */
export function openFootprintScene(sceneBeside: boolean): void {
  const { selectedSessionId, setTargetSessionId, setRequestedTab } = useMapStore.getState()
  if (selectedSessionId == null) return
  setTargetSessionId(selectedSessionId)
  if (!sceneBeside) setRequestedTab('splat')
}
