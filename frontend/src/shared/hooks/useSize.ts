import { useEffectEvent, useLayoutEffect } from 'react'
import type { RefObject } from 'react'
import { flushSync } from 'react-dom'

/** Says how large an element is, at first and after each change. A hidden one has no size, and says nothing. */
export function useSize(element: RefObject<Element | null>, onSize: (width: number, height: number) => void) {
  const measure = useEffectEvent(() => {
    const { width, height } = element.current!.getBoundingClientRect()
    if (width > 0) onSize(width, height)
  })
  useLayoutEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined') return // jsdom
    // At once, or one frame would show what was laid out for the old size.
    const watch = new ResizeObserver(() => flushSync(() => measure()))
    watch.observe(element.current!)
    return () => watch.disconnect()
  }, [element])
}
