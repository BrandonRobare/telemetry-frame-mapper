import type { SemanticClassName } from '../../types/api'

export const SEMANTIC_CLASS_NAMES: SemanticClassName[] = ['ground', 'vegetation', 'structure', 'vehicle', 'water', 'other']

export interface SemanticOverlayPoint {
  x: number
  y: number
  z: number
  label: number
}

export interface SemanticOverlay {
  points: SemanticOverlayPoint[]
}

export type ActiveTool = 'none' | 'annotate' | 'measure-dist' | 'measure-area' | 'measure-profile' | 'measure-volume'

export interface MeasurePoint {
  worldPos: { x: number; y: number; z: number }
  gps: { lat: number; lon: number; alt: number } | null
}

export interface FlythroughKeyframe {
  position: [number, number, number]
  target: [number, number, number]
  duration_s: number
}
