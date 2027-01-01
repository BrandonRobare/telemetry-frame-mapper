/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FAILED_MARK, inkOn, MARK, MARK_LINE, PLAIN_MARK } from './shared/marks'

// Read from disk: vitest hands back an empty string for CSS imports.
const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8')

const declarations = (selector: string) => {
  const start = css.indexOf(`${selector} {`)
  const block = css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]!.trim()]))
}

const light = declarations(':root')
const themes = { light, dark: { ...light, ...declarations('[data-theme="dark"]') } }

type Rgb = [number, number, number]

function colour(tokens: Record<string, string>, token: string): Rgb {
  const value = tokens[token]
  if (!value) throw new Error(`${token} is not defined`)
  const alias = value.match(/^var\((--[\w-]+)\)$/)
  if (alias) return colour(tokens, alias[1]!)
  const hex = value.match(/^#([0-9a-f]{6})$/i)
  if (!hex) throw new Error(`${token}: cannot read ${value}`)
  return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) as Rgb
}

function luminance([r, g, b]: Rgb) {
  const [x, y, z] = [r, g, b].map((c) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!
}

function contrast(a: Rgb, b: Rgb) {
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (hi! + 0.05) / (lo! + 0.05)
}

/** [what stands on it, background, minimum] */
type Pair = [string, string, number]

const grounds = ['--bg', '--surface', '--surface-2']
const selected = '--accent-soft'
const on = (backgrounds: string[], min: number, ...tops: string[]): Pair[] =>
  tops.flatMap((top) => backgrounds.map((background): Pair => [top, background, min]))

const pairs: Pair[] = [
  ...on(grounds, 4.5, '--text', '--text-muted', '--text-faint', '--accent', '--accent-hover', '--danger'),
  // The least important text, red text and edges miss the minimum here, so they may not stand on it.
  ...on([selected], 4.5, '--text', '--text-muted', '--accent'),
  // The strong button: normal, under the pointer, pressed. Then the pressed Delete button.
  ...on(['--accent', '--accent-hover', '--text-muted'], 4.5, '--on-accent'),
  ...on(['--danger'], 4.5, '--surface'),
  // Edges, the focus line, marks for data.
  ...on(grounds, 3, '--border-strong', '--data-new', '--data-removed'),
  ...on([...grounds, selected], 3, '--focus'),
  ...on(['--mark-line'], 3, '--mark'),
]

describe.each(Object.entries(themes))('%s theme contrast', (_, tokens) => {
  it('meets the minimum for every pair', () => {
    const failures = pairs.flatMap(([top, background, min]) => {
      try {
        const ratio = contrast(colour(tokens, top), colour(tokens, background))
        return ratio >= min ? [] : [`${top} on ${background}: ${ratio.toFixed(2)} < ${min}`]
      } catch (error) {
        return [(error as Error).message]
      }
    })
    expect(failures).toEqual([])
  })
})

it('keeps the marks on maps and scenes equal to the variables', () => {
  expect(MARK).toBe(light['--mark'])
  expect(MARK_LINE).toBe(light['--mark-line'])
  expect(PLAIN_MARK).toBe(light['--surface'])
  expect(FAILED_MARK).toBe(light['--danger'])
})

it('gives the phone the colours of the dark theme', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'))
  expect(page).toContain(`name="theme-color" content="${themes.dark['--surface']}"`)
  expect(manifest.theme_color).toBe(themes.dark['--surface'])
  expect(manifest.background_color).toBe(themes.dark['--bg'])
})

it('writes a label in the colour that can be read on it', () => {
  expect(inkOn(MARK)).toBe(MARK_LINE)
  expect(inkOn('#ff6b35')).toBe(MARK_LINE)
  expect(inkOn('#8a3a28')).toBe(PLAIN_MARK)
})

// Read as text, not imported: raw imports blank these files in the coverage report.
const root = new URL('./', import.meta.url)
const sources = Object.fromEntries(
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(tsx?|css)$/.test(file) && !file.includes('.test.'))
    .map((file) => [file, readFileSync(new URL(file, root), 'utf8')]),
)

it('defines every CSS variable the app reads', () => {
  const all = Object.values(sources).join('\n')
  const defined = new Set([...all.matchAll(/(--[\w-]+)['"]?\s*:|setProperty\('(--[\w-]+)'/g)].map((m) => m[1] ?? m[2]))
  const missing = Object.entries(sources).flatMap(([file, source]) =>
    [...source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').matchAll(/var\((--[\w-]+)/g)]
      .filter((m) => !defined.has(m[1]))
      .map((m) => `${file}: ${m[1]}`),
  )
  expect([...new Set(missing)]).toEqual([])
})

// The look is set in index.css. What a component sets by hand does not follow it.
const byHand: [what: string, pattern: RegExp, except?: RegExp][] = [
  ['text size', /font-?size['"]?[=:]\s*\{?['"]?[\d.]|\btext-(\[|\dxl)/i],
  ['colour', /#([\da-f]{3}){1,2}\b|\b(rgb|hsl)a?\(\s*[\d.]|colou?r['"]?:\s*['"]?(white|black|gr[ae]y|red|green|blue|yellow|orange)\b/i, /^(shared\/marks|types\/api)\.ts$/],
  ['corner', /border-?radius['"]?:\s*['"]?(?!0\b|50%|999px)[\d.]|\brounded\b/i],
  ['panel edge', /\bborder['"]?:\s*['"`]?1px/i, /^index\.css$/],
  ['shadow', /(box|text|drop)-?shadow|\bshadow-/i, /^index\.css$/],
  ['capitals, wide letters or heavy type', /\buppercase\b|text-?transform|\btracking-|letter-?spacing|\bbold\b|font-?weight['"]?:\s*['"]?[7-9]00/i, /^index\.css$/],
  ['font', /font-?family['"]?:(?!\s*['"]?var\()|sans-serif|monospace/i],
  // Arrows left, up and right stay: between two values, and for the keys of that name.
  ['sign where an icon belongs', /[\u2193-\u21ff\u2300-\u27bf\u2b00-\u2bff\u3030]/],
]

it.each(byHand)('sets no %s by hand', (_, pattern, except) => {
  const found = Object.entries(sources).flatMap(([file, source]) =>
    source
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, (comment) => comment.replace(/[^\n]/g, ''))
      .split('\n')
      .flatMap((line, i) => (!except?.test(file) && !/^\s*--/.test(line) && pattern.test(line) ? [`${file}:${i + 1} ${line.trim()}`] : [])),
  )
  expect(found).toEqual([])
})
