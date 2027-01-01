// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { dropped, sortOut } from './chosenPhotos'

const at = (path: string) => ({ path, file: new File(['x'], path.split('/').at(-1)!) })

it('takes the JPEG photos, names the rest and leaves the hidden files of the computer out', () => {
  const { photos, other, folder } = sortOut(
    ['Field/a.JPG', 'Field/sub/b.jpeg', 'Field/clip.mp4', 'Field/._a.JPG', 'Field/.DS_Store'].map(at),
  )
  expect(photos.map(({ path }) => path)).toEqual(['Field/a.JPG', 'Field/sub/b.jpeg'])
  expect(other).toEqual(['clip.mp4'])
  expect(folder).toBe('Field')
  expect(sortOut([at('a.jpg')]).folder).toBe('')
  expect(sortOut([])).toEqual({ photos: [], other: [], folder: '' })
})

const fileEntry = (fullPath: string) => ({ isFile: true, fullPath, file: (done: (f: File) => void) => done(at(fullPath).file) })
/** A folder gives its entries in lots of two, as Chromium does with a hundred. */
const folderEntry = (fullPath: string, entries: object[]) => ({
  isFile: false, fullPath,
  createReader: () => { let from = 0; return { readEntries: (done: (e: object[]) => void) => done(entries.slice(from, (from += 2))) } },
})

it('looks for the files in a dropped folder and in the folders below it', async () => {
  const folder = folderEntry('/Field', [fileEntry('/Field/a.jpg'), fileEntry('/Field/b.jpg'), folderEntry('/Field/sub', [fileEntry('/Field/sub/c.jpg')])])
  const drop = { items: [{ webkitGetAsEntry: () => folder }], files: [] }
  expect((await dropped(drop as unknown as DataTransfer)).map(({ path }) => path)).toEqual(['Field/a.jpg', 'Field/b.jpg', 'Field/sub/c.jpg'])
})

it('takes dropped files as they are where a browser cannot look into folders', async () => {
  const drop = { items: [{}], files: [at('a.jpg').file] }
  expect((await dropped(drop as unknown as DataTransfer)).map(({ path }) => path)).toEqual(['a.jpg'])
})
