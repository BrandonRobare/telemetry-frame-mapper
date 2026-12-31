import { useEffectEvent, useLayoutEffect } from 'react'
import type { RefObject } from 'react'

/** Says how large an element is, at first and after each change. A hidden one has no size, and says nothing. */
export function useSize(element: RefObject<Element | null>, onSize: (width: number, height: number) => void) {
  const measure = useEffectEvent(() => {
    const { width, height } = element.current!.getBoundingClientRect()
    if (width > 0) onSize(width, height)
  })
  useLayoutEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined') return // jsdom
    const watch = new ResizeObserver(() => measure())
    watch.observe(element.current!)
    return () => watch.disconnect()
  }, [element])
}
