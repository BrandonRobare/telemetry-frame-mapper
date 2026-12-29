import type { SystemResources } from '../../types/api'
import { formatInstallCommands } from '../jobs/systemHealth'

export interface RunOutcome {
  text: string
  /** The command that installs what is missing. */
  install?: string
  /** A run would fail, so it must not start. */
  blocked?: boolean
}

/** What a run started now ends with. null: not known yet. */
export function runOutcome(tools: SystemResources | undefined): RunOutcome | null {
  // Only an answer counts as "missing": a partial one must not block Start.
  if (tools?.colmap_available === undefined) return null
  if (tools.remote_worker_enabled) return { text: 'Runs on your remote worker, with the tools installed there.' }
  if (!tools.colmap_available) {
    const colmap = tools.tools.find((tool) => tool.key === 'colmap')
    return {
      text: 'Cannot start: COLMAP not found.',
      install: colmap && formatInstallCommands(colmap.install_commands),
      blocked: true,
    }
  }
  return {
    text: tools.accelerator.splat_backend_available
      ? 'Will produce a 3D scene.'
      : 'Camera positions only: no splat trainer found.',
  }
}
