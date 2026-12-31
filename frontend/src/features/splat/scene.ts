import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import type { SceneFile } from './sceneFile'

/** What the panels on the scene need of it. */
export interface SceneControls {
  /** The scene is there and can be moved. */
  ready: boolean
  file: SceneFile
  /** Points placed or being placed in the current drawing. */
  corners: number
  clickNote: { kind: string; text: string } | null
  finish(): void
  undo(): void
  /** Back to the first view. */
  reset(): void
  /** Gives the canvas the keyboard. */
  focus(): void
  flythrough: ReactNode
  recording: boolean
  /** False when there is nothing to present yet, and the flythrough says what is missing. */
  present(): boolean
}

/** Given by SplatCanvas to what lies on it. */
export const SceneContext = createContext<SceneControls | null>(null)

/** null while there is no scene to do anything with. */
export const useScene = () => useContext(SceneContext)
