// level: unit; area: ingest-import
import { expect, it } from 'vitest'
import { foundIn } from './sessionSearch'

const session = { name: 'Barn roof', tags: ['baseline'], notes: 'First visit, light wind from the west, two people on site' }

it.each([
  ['the name says it', 'bar', [{ source: 'session' as const, snippet: '' }], []],
  ['a tag says it', 'BASE', [{ source: 'session' as const, snippet: '' }], []],
  ['the notes', 'roof wind', [{ source: 'session' as const, snippet: '' }], ['Notes: First visit, light wind from the west, two people on site']],
  ['far into the notes', 'people', [{ source: 'session' as const, snippet: '' }], ['Notes: …from the west, two people on site']],
  ['the log, without the kind of entry', 'wind', [{ source: 'log' as const, snippet: 'image_skipped Skipped wind.jpg' }], ['Log: Skipped wind.jpg']],
  ['a defect', 'crack', [{ source: 'defect' as const, snippet: 'crack high Edge of the path' }], ['Defect: crack high Edge of the path']],
])('names where the words were found: %s', (_, query, matches, lines) => {
  expect(foundIn(session, matches, query)).toEqual(lines)
})
