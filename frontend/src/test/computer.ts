import type { SystemResources, SystemTool } from '../types/api'

/** What `/system/resources` says of a computer without a graphics card. */
export const computer: SystemResources = {
  cpu_pct: 0, ram_used_gb: 0, ram_total_gb: 1, disk_used_gb: 0, disk_total_gb: 1, disk_io_mbps: null,
  gpu_pct: null, vram_used_gb: null, vram_total_gb: null, gpu_name: null,
  accelerator: { kind: 'cpu', device: 'cpu', description: 'CPU', splat_backend: null, splat_backend_available: false },
  colmap_capabilities: {}, splat_transform_available: false, colmap_available: false, remote_worker_enabled: false,
  tools: [], workflows: [],
}

const LABELS: Partial<Record<SystemTool['key'], string>> = { exiftool: 'ExifTool', colmap: 'COLMAP', torch: 'PyTorch', sugar: 'SuGaR' }

export function program(key: SystemTool['key'], over: Partial<SystemTool> = {}): SystemTool {
  return {
    key, label: LABELS[key] ?? key, available: true, path: null, version: null,
    install_commands: {}, install_hint: null, error: null, ...over,
  }
}
