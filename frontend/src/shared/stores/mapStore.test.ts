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

  it('initializes from a saved dark theme and applies it to the document', async () => {
    localStorageMock.setItem('theme', 'dark')

    const { useMapStore } = await loadMapStore()

    expect(useMapStore.getState().theme).toBe('dark')
    expect(documentMock.documentElement.dataset.theme).toBe('dark')
  })

  it('falls back to light when saved theme is invalid', async () => {
    localStorageMock.setItem('theme', 'solarized')

    const { getSavedTheme, useMapStore } = await loadMapStore()

    expect(getSavedTheme()).toBe('light')
    expect(useMapStore.getState().theme).toBe('light')
    expect(localStorageMock.getItem('theme')).toBe('light')
  })

  it('toggleTheme updates state, document theme, and localStorage', async () => {
    const { useMapStore } = await loadMapStore()

    useMapStore.getState().toggleTheme()

    expect(useMapStore.getState().theme).toBe('dark')
    expect(documentMock.documentElement.dataset.theme).toBe('dark')
    expect(localStorageMock.getItem('theme')).toBe('dark')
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
