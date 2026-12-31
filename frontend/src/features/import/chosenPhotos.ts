import { browserUploadDisplayPath, type BrowserUploadFilePlan } from '../../shared/api/browserUpload'

export interface Chosen {
  photos: BrowserUploadFilePlan[]
  /** The names of what is not a JPEG photo. */
  other: string[]
  /** The folder they came in, which a session can be named after. */
  folder: string
}

const isPhoto = ({ path }: BrowserUploadFilePlan) => /\.jpe?g$/i.test(path)
/* The computer's own files, such as .DS_Store, and the ._ twins that a Mac leaves on a memory card. */
const isHidden = ({ path }: BrowserUploadFilePlan) => /(^|\/)\./.test(path)

export function sortOut(files: BrowserUploadFilePlan[]): Chosen {
  const shown = files.filter((file) => !isHidden(file))
  return {
    photos: shown.filter(isPhoto),
    other: shown.filter((file) => !isPhoto(file)).map(({ path }) => path.replace(/^.*\//, '')),
    folder: /^([^/]+)\//.exec(shown[0]?.path ?? '')?.[1] ?? '',
  }
}

export const picked = (files: FileList): BrowserUploadFilePlan[] =>
  Array.from(files, (file) => ({ file, path: browserUploadDisplayPath(file) }))

async function filesIn(entry: FileSystemEntry): Promise<BrowserUploadFilePlan[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((done, fail) => (entry as FileSystemFileEntry).file(done, fail))
    return [{ file, path: entry.fullPath.slice(1) }]
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  const found: BrowserUploadFilePlan[] = []
  for (;;) {
    // It gives them in lots, and an empty one at the end.
    const some = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail))
    if (some.length === 0) return found
    for (const one of some) found.push(...await filesIn(one))
  }
}

/** What was dropped. A folder comes without its files, so they are looked up in it. */
export async function dropped({ items, files }: DataTransfer): Promise<BrowserUploadFilePlan[]> {
  // All at once: the browser takes the list away after the event.
  const entries = Array.from(items, (item) => item.webkitGetAsEntry?.() ?? null).filter((entry) => entry !== null)
  if (entries.length === 0) return picked(files)
  return (await Promise.all(entries.map(filesIn))).flat()
}
