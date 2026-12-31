import { createContext, useContext } from 'react'

/** Too little room for all panels at once. */
export const isNarrow = (width: number, height: number) => width <= 800 || height < 540

interface OverState {
  /** The panels are behind buttons, and one is open at a time. */
  narrow: boolean
  /** The panel that was opened with its button. */
  open: string | null
  setOpen(name: string | null): void
  /** Closes it and gives the focus back to its button. */
  close(): void
  /** Gives the focus to the button of a panel. */
  toButton(name: string): void
}

export const OverContext = createContext<OverState | null>(null)

/** For the panels inside `Over`. */
export const useOver = () => useContext(OverContext)!
