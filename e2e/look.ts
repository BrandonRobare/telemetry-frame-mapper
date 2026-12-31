import { expect, type Page } from '@playwright/test'

/** Measures the page as it is now, in the browser, and names what breaks the look. */
function faults() {
  const found = new Set<string>()
  const report = (what: string, text: string) => found.add(`${what}: ${text.trim().replace(/\s+/g, ' ').slice(0, 50)}`)
  const styles = (el: Element) => getComputedStyle(el)
  // An open window or menu lies over the rest of the page.
  const page = document.querySelector(':popover-open, dialog:modal, [role="dialog"][aria-modal="true"]') ?? document.body
  const parents = function* (el: Element | null) { for (; el; el = el.parentElement) yield el }

  const brush = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
  const rgba = (colour: string) => {
    brush.clearRect(0, 0, 1, 1)
    brush.fillStyle = colour
    brush.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = brush.getImageData(0, 0, 1, 1).data
    return { rgb: [r, g, b], alpha: a / 255 }
  }
  const mix = (top: number[], alpha: number, under: number[]) => top.map((v, i) => v * alpha + under[i] * (1 - alpha))
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map(v => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a: number[], b: number[]) => {
    const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y)
    return (high + 0.05) / (low + 0.05)
  }
  /** The colour behind an element: every ground up to the first one that hides the rest. */
  const ground = (el: Element | null) => {
    const layers = []
    for (const parent of parents(el)) {
      const layer = rgba(styles(parent).backgroundColor)
      layers.push(layer)
      if (layer.alpha === 1) break
    }
    return layers.reduceRight((under, layer) => mix(layer.rgb, layer.alpha, under), [255, 255, 255])
  }
  /** Text over a photo, map or scene needs a ground of its own: the picture changes behind it. */
  const onPicture = (el: Element, text: DOMRect) => {
    for (const parent of parents(el)) {
      if (rgba(styles(parent).backgroundColor).alpha === 1) return false
      for (const picture of parent.parentElement?.querySelectorAll('img, canvas, video') ?? []) {
        // A map's tiles reach past its edge, where it cuts them off.
        const box = (picture.closest('.leaflet-container') ?? picture).getBoundingClientRect()
        if (box.left < text.right && box.right > text.left && box.top < text.bottom && box.bottom > text.top) return true
      }
    }
    return false
  }
  /** What stands above the rest of the page may cover it. */
  const layer = (el: Element) => [...parents(el)].find(p => styles(p).position !== 'static' && styles(p).zIndex !== 'auto')

  if (document.documentElement.scrollWidth > innerWidth) report('sideways scroll', `${document.documentElement.scrollWidth - innerWidth} px`)

  const texts: { text: string; layer?: Element; boxes: { left: number; right: number; top: number; bottom: number }[] }[] = []
  const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const el = node.parentElement!
    if (!node.data.trim() || el.closest('script, style, option, .sr-only') || !el.checkVisibility({ visibilityProperty: true })) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const style = styles(el)
    const drawing = el instanceof SVGGraphicsElement ? Math.abs(el.getScreenCTM()?.a ?? 1) : 1
    const size = parseFloat(style.fontSize) * drawing
    if (size < 12.95) report(`text of ${size.toFixed(1)} px`, node.data)

    // The part of the text that shows. What is scrolled out of view is not cut off.
    const { left, right, top, bottom } = range.getBoundingClientRect()
    const shown = { left, right, top, bottom }
    for (const parent of parents(el)) {
      const { overflowX, overflowY, textOverflow, position } = styles(parent)
      if (overflowX !== 'visible' || overflowY !== 'visible') {
        const box = parent.getBoundingClientRect()
        const visible = shown.left < box.right && shown.top < box.bottom && shown.right > box.left && shown.bottom > box.top
        if (visible && overflowX === 'hidden' && textOverflow !== 'ellipsis' && shown.right > box.right + 1.5) report('cut off', node.data)
        if (visible && overflowY === 'hidden' && shown.bottom > box.bottom + 3) report('cut off below', node.data)
        // Nothing between the text and this edge scrolls. A map can be moved.
        if (overflowY === 'hidden' && shown.top >= box.bottom && shown.top < shown.bottom && !parent.matches('.leaflet-container')) report('out of reach', node.data)
        shown.left = Math.max(shown.left, box.left)
        shown.right = Math.min(shown.right, box.right)
        shown.top = Math.max(shown.top, box.top)
        shown.bottom = Math.min(shown.bottom, box.bottom)
      }
      if (position === 'fixed') break
    }
    const boxes = [...range.getClientRects()]
      .map(r => ({ left: Math.max(r.left, shown.left), right: Math.min(r.right, shown.right), top: Math.max(r.top, shown.top), bottom: Math.min(r.bottom, shown.bottom) }))
      .filter(r => r.right > r.left && r.bottom > r.top)
    if (!boxes.length) continue
    texts.push({ text: node.data, layer: layer(el), boxes })
    if (!el.closest('svg, [aria-hidden="true"]') && onPicture(el, range.getBoundingClientRect())) report('text on a picture', node.data)

    if (drawing === 1 && !el.closest('svg, :disabled, [aria-disabled="true"]')) {
      const behind = ground(el)
      const ink = rgba(style.color)
      const alpha = [...parents(el)].reduce((all, p) => all * parseFloat(styles(p).opacity), ink.alpha)
      const ratio = contrast(mix(ink.rgb, alpha, behind), behind)
      if (ratio < (size >= 24 ? 3 : 4.5)) report(`contrast ${ratio.toFixed(1)}`, node.data)
    }
  }
  for (const [i, a] of texts.entries()) {
    for (const b of texts.slice(i + 1)) {
      if (a.layer === b.layer && a.boxes.some(x => b.boxes.some(y =>
        Math.min(x.right, y.right) - Math.max(x.left, y.left) > 3 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 5))) {
        report('overlap', `${a.text.trim().slice(0, 22)} / ${b.text.trim().slice(0, 22)}`)
      }
    }
  }

  for (const el of page.querySelectorAll<HTMLElement>('button, a[href], select, input, textarea, summary, [role="button"]')) {
    const { width, height } = el.getBoundingClientRect()
    if (!width || !height || !el.checkVisibility({ visibilityProperty: true }) || el.matches('p a, li a') || el.closest('.sr-only, .fm-skip-link, .fm-target-exempt, .leaflet-control-attribution')) continue
    const name = `${Math.round(width)} x ${Math.round(height)} ${el.getAttribute('aria-label') ?? el.textContent ?? ''}`
    const field = el.matches('select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="color"])')
    // One that sets its own height is meant to be smaller.
    const least = (field || el.matches('.fm-button, .fm-option, .fm-nav-item, .fm-panel-item')) && !el.style.minHeight ? (innerWidth < 768 ? 44 : 36) : 24
    const reach = Math.max(height, el.closest('label')?.getBoundingClientRect().height ?? 0)
    if (reach < least - 0.5) report('too small', name)
    if (field && contrast(rgba(styles(el).borderTopColor).rgb, ground(el.parentElement)) < 3) report('weak edge', name)
  }
  return [...found]
}

export async function expectLook(page: Page, where: string) {
  // What measures itself is laid out anew in the next frame.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect.soft(await page.evaluate(faults), where).toEqual([])
}
