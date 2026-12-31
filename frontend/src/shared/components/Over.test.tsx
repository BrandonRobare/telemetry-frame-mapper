// level: component; area: frontend-shared
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { OpenButton, Over, OverPanel } from './Over'
import { useOver } from './useOver'

let size = { width: 1000, height: 700 }
let resized = () => {}
beforeEach(() => {
  size = { width: 1000, height: 700 }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => size as DOMRect)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback }
    observe() {}
    disconnect() {}
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function Layers() {
  const { narrow, open, close } = useOver()
  return (
    <>
      <p>{narrow ? 'narrow' : 'wide'}</p>
      <OpenButton name="layers">Layers</OpenButton>
      {open === 'layers' && <OverPanel title="Layers" onClose={close}><input aria-label="Search" /></OverPanel>}
    </>
  )
}
const show = () => render(<div data-testid="map"><Over><Layers /></Over></div>)
const button = () => screen.getByRole('button', { name: 'Layers' })
const panel = () => screen.queryByRole('region', { name: 'Layers' })

it.each([
  ['the button', () => userEvent.click(button())],
  ['its own button', () => userEvent.click(screen.getByRole('button', { name: 'Close Layers' }))],
  ['Escape', () => userEvent.type(screen.getByRole('textbox'), '{Escape}')],
])('closes a panel with %s, which leaves the focus on the button that opened it', async (_how, close) => {
  show()
  await userEvent.click(button())
  expect(panel()).toBeTruthy()
  expect(button().getAttribute('aria-expanded')).toBe('true')
  await close()
  expect(panel()).toBeNull()
  expect(document.activeElement).toBe(button())
})

it('closes a panel with a press on the picture, but not with one on the panel', async () => {
  show()
  await userEvent.click(button())
  fireEvent.pointerDown(screen.getByRole('textbox'))
  expect(panel()).toBeTruthy()
  fireEvent.pointerDown(screen.getByTestId('map'))
  expect(panel()).toBeNull()
})

it('takes its form from its own size, and keeps it while it is hidden', () => {
  show()
  expect(screen.getByText('wide')).toBeTruthy()
  const now = (width: number, height: number) => { size = { width, height }; act(() => resized()) }
  now(720, 700)
  expect(screen.getByText('narrow')).toBeTruthy()
  now(0, 0)
  expect(screen.getByText('narrow')).toBeTruthy()
  now(1000, 700)
  expect(screen.getByText('wide')).toBeTruthy()
  now(1000, 400)
  expect(screen.getByText('narrow')).toBeTruthy()
})

it('brings a panel into view where there is little room: it opens at the bottom', async () => {
  const shown: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) { shown.push(this.getAttribute('aria-label')!) }
  try {
    size = { width: 300, height: 300 }
    show()
    expect(shown).toEqual([])
    await userEvent.click(button())
    expect(shown).toEqual(['Layers'])
  } finally {
    // jsdom has none.
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})

it('has its new form at once, before anything is drawn in the old one', () => {
  show()
  size = { width: 720, height: 700 }
  resized() // not in act(), which would wait for a later render
  expect(screen.getByText('narrow')).toBeTruthy()
})
