import { describe, expect, it } from 'vitest'
import { validateImportPath } from './validateImportPath'

describe('validateImportPath', () => {
  it('accepts simple relative paths', () => {
    expect(validateImportPath('2026-05-02-field-a')).toBeNull()
    expect(validateImportPath('site-a/flight-1')).toBeNull()
    expect(validateImportPath('  padded  ')).toBeNull()
  })

  it('rejects absolute paths (F4 regression: backend requires relative-under-imports/)', () => {
    expect(validateImportPath('C:\\flights\\site-a')).toMatch(/as seen from imports/)
    expect(validateImportPath('/flights/site-a')).toMatch(/as seen from imports/)
    expect(validateImportPath('\\\\server\\share')).toMatch(/as seen from imports/)
  })

  it('rejects traversal and dot segments', () => {
    expect(validateImportPath('../escape')).toMatch(/has to lie in imports/)
    expect(validateImportPath('a/../b')).toMatch(/has to lie in imports/)
    expect(validateImportPath('./a')).toMatch(/has to lie in imports/)
  })

  it('rejects empty input', () => {
    expect(validateImportPath('')).toMatch(/first/)
    expect(validateImportPath('   ')).toMatch(/first/)
  })
})
