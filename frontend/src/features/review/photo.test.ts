// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { captions, photoNumber, skipReason } from './photo'

it('finds the number of a drone photo, and leaves other names alone', () => {
  expect(photoNumber('DJI_0246.JPG')).toBe('0246')
  expect(photoNumber('DJI_20261014100205_0246_V.JPG')).toBe('0246')
  expect(photoNumber('roof.jpg')).toBe('roof.jpg')
})

it.each([
  ['the numbers of a camera', ['DJI_0246.JPG', 'DJI_0247.JPG'], ['0246', '0247']],
  ['the newer names, too', ['DJI_20261014100205_0246_V.JPG', 'DJI_20261014100207_0247_V.JPG'], ['0246', '0247']],
  ['numbers that repeat after 999', ['A_0001.JPG', 'A_0002.JPG', 'B_0001.JPG'], ['A_0001', 'A_0002', 'B_0001']],
  ['shared letters', ['north roof 1.jpg', 'north roof 12.jpg'], ['1', '12']],
  ['a number that is not cut', ['frame-101.jpg', 'frame-102.jpg'], ['101', '102']],
  ['a shared end', ['1-roof.jpg', '2-roof.jpg'], ['1', '2']],
  ['names inside one another', ['roof.jpg', 'roof2.jpg'], ['roof', '2']],
  ['the same name twice', ['a.jpg', 'a.png'], ['a', 'a']],
  ['one photo', ['roof.jpg'], ['roof']],
])('writes %s below the photos', (_, names, below) => {
  expect(captions(names)).toEqual(below)
})

it('says why a photo is left out', () => {
  expect(skipReason({ flag: 'blurry', usable: true })).toBeNull()
  expect(skipReason({ flag: 'blurry', usable: false })).toBe('Blurry, skipped')
  expect(skipReason({ flag: 'no_gps', usable: false })).toBe('No GPS, skipped')
  expect(skipReason({ flag: 'good', usable: false })).toBe('Skipped')
})
