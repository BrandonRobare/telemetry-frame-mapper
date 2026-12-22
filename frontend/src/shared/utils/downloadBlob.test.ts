// level: unit; area: platform-ops
import { afterEach, expect, it, vi } from 'vitest'
import { downloadBlob } from './downloadBlob'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('revokes the object URL after the click tick, not during it', () => {
  vi.useFakeTimers()
  const link = { href: '', download: '', click: vi.fn() }
  vi.stubGlobal('document', { createElement: () => link })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  downloadBlob(new Blob(['a']), 'a.csv')

  expect(link).toMatchObject({ href: 'blob:x', download: 'a.csv' })
  expect(link.click).toHaveBeenCalledTimes(1)
  expect(revoke).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(revoke).toHaveBeenCalledWith('blob:x')
})
