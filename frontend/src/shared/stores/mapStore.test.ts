/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store: Record<string, string> = {}
const localStorageMock = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => { store[key] = value },
  removeItem: (key: string) => { delete store[key] },
  clear: () => { for (const key in store) delete store[key] },
}
const documentMock = {
  documentElement: { dataset: {} as Record<string, string> },
}

vi.stubGlobal('localStorage', localStorageMock)
vi.stubGlobal('document', documentMock)

async function loadMapStore() {
  vi.resetModules()
  return await import('./mapStore')
}

describe('mapStore theme preference', () => {
  beforeEach(() => {
    localStorageMock.clear()
    documentMock.documentElement.dataset = {}
  })

  // What is stored, what the computer uses, what the page shows.
  it.each([
    [null, 'light', 'dark'],
    ['dark', 'light', 'dark'],
    ['light', 'dark', 'light'],
    ['system', 'light', 'light'],
    ['system', 'dark', 'dark'],
    ['solarized', 'light', 'dark'],
  ])('stored %s on a %s computer starts %s, before the first paint too', async (stored, computer, shown) => {
    if (stored) localStorageMock.setItem('theme', stored)
    vi.stubGlobal('matchMedia', () => ({ matches: computer === 'light', addEventListener() {} }))

    const page = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8')
    new Function(page.split('<script>')[1]!.split('</script>')[0]!)()
    expect(documentMock.documentElement.dataset.theme).toBe(shown)

    documentMock.documentElement.dataset = {}
    await loadMapStore()
    expect(documentMock.documentElement.dataset.theme).toBe(shown)
  })

  it('keeps the choice, and follows the computer only while that is chosen', async () => {
    const computer = { matches: false, change: () => {}, addEventListener(_: string, run: () => void) { this.change = run } }
    vi.stubGlobal('matchMedia', () => computer)
    const { useMapStore } = await loadMapStore()

    useMapStore.getState().setTheme('system')
    expect(useMapStore.getState().theme).toBe('system')
    expect(localStorageMock.getItem('theme')).toBe('system')
    expect(documentMock.documentElement.dataset.theme).toBe('dark')

    computer.matches = true
    computer.change()
    expect(documentMock.documentElement.dataset.theme).toBe('light')

    useMapStore.getState().setTheme('dark')
    computer.change()
    expect(documentMock.documentElement.dataset.theme).toBe('dark')
  })
})

describe('mapStore active layers', () => {
  it('has no layer key that nothing in frontend/src renders', async () => {
    const { useMapStore } = await loadMapStore()
    // Importing every module as ?raw makes V8 count untested files as loaded
    // with zero executable statements, so read the source as plain text.
    const sources = readdirSync(new URL('../../', import.meta.url), {
      recursive: true, withFileTypes: true,
    })
      .filter((file) => file.isFile() && /(?<!\.test)\.tsx?$/.test(file.name))
      .map((file) => readFileSync(join(file.parentPath, file.name), 'utf8'))

    // LayerControls renders a checkbox per key via the generic activeLayers[key],
    // so a key only earns its checkbox if some component reads it by name (#666).
    const unread = Object.keys(useMapStore.getState().activeLayers)
      .filter((key) => !sources.some((src) => src.includes(`activeLayers.${key}`)))

    expect(unread).toEqual([])
  })
})
