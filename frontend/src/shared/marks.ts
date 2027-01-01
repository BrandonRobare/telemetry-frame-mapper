/* Marks on maps and scenes. Leaflet, canvas and three.js take plain values, so they stand
   here; index.css.test.ts compares them with the variables in index.css. */

/** What is selected, and what was drawn: notes, measurements, areas, gaps. */
export const MARK = '#FFD23F'
/** The dark line around a mark, and the ground of a label. */
export const MARK_LINE = '#17181A'
/** A photo or a flight line that is not selected. */
export const PLAIN_MARK = '#FFFFFF'
/** What a check refused, on a light map. */
export const FAILED_MARK = '#B3261E'

/** Dark or white, whichever can be read on a colour the user chose. */
export function inkOn(colour: string): string {
  const [r = 0, g = 0, b = 0] = (colour.match(/[\da-f]{2}/gi) ?? []).map((part) => parseInt(part, 16))
  return r * 0.299 + g * 0.587 + b * 0.114 > 140 ? MARK_LINE : PLAIN_MARK
}
