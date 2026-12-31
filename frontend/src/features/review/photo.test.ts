// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { photoNumber } from './photo'

it('finds the number of a drone photo, and leaves other names alone', () => {
  expect(photoNumber('DJI_0246.JPG')).toBe('0246')
  expect(photoNumber('DJI_20261014100205_0246_V.JPG')).toBe('0246')
  expect(photoNumber('roof.jpg')).toBe('roof.jpg')
})
