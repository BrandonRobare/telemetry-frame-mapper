import { useCallback, useEffect, useRef } from 'react'

/** Start stands further down than what it started, and is folded away with its form: the title
    of what is now being worked on gets the focus, and so comes into view. */
export function useStarted(liveId: number | undefined) {
  const started = useRef<number | null>(null)
  useEffect(() => {
    if (liveId !== undefined && liveId === started.current) document.getElementById('in-work')?.focus()
  }, [liveId])
  return useCallback((id: number) => { started.current = id }, [])
}
