/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Read from disk: vitest hands back an empty string for CSS imports.
const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8')

const declarations = (selector: string) => {
  const start = css.indexOf(`${selector} {`)
  const block = css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]!.trim()]))
}

const light = declarations(':root')
const themes = { light, dark: { ...light, ...declarations('[data-theme="dark"]') } }

type Rgba = [number, number, number, number]

function colour(tokens: Record<string, string>, token: string): Rgba {
  const value = tokens[token]
  if (!value) throw new Error(`${token} is not defined`)
  const alias = value.match(/^var\((--[\w-]+)\)$/)
  if (alias) return colour(tokens, alias[1]!)
  const hex = value.match(/^#([0-9a-f]{6})$/i)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(1) as Rgba
  const rgba = value.match(/^rgba\(([^)]+)\)$/)
  if (rgba) return rgba[1]!.split(',').map(Number) as Rgba
  throw new Error(`${token}: cannot read ${value}`)
}

const over = (top: Rgba, bottom: Rgba): Rgba =>
  [0, 1, 2].map((i) => top[i]! * top[3] + bottom[i]! * (1 - top[3])).concat(1) as Rgba

function luminance([r, g, b]: Rgba) {
  const [x, y, z] = [r, g, b].map((c) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!
}

function contrast(a: Rgba, b: Rgba) {
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (hi! + 0.05) / (lo! + 0.05)
}

/** [text, background, minimum]. A background list is painted last-over-first. */
type Pair = [string, string[], number]

const surfaces = ['--bg', '--surface', '--surface-2']
const onSurfaces = (text: string, min = 4.5): Pair[] => surfaces.map((s) => [text, [s], min])
const tinted = (tint: string, texts: string[]): Pair[] =>
  surfaces.flatMap((s) => texts.map((text): Pair => [text, [s, tint], 4.5]))

const pairs: Pair[] = [
  ...['--text', '--text-muted', '--text-faint', '--accent-strong', '--accent-hover',
    '--success', '--warning', '--danger', '--tan-text'].flatMap((t) => onSurfaces(t)),
  ...tinted('--accent-soft', ['--text', '--text-muted', '--accent-strong']),
  ...tinted('--success-soft', ['--text', '--text-muted', '--success']),
  ...tinted('--warning-soft', ['--text', '--text-muted', '--warning']),
  ...tinted('--danger-soft', ['--text', '--text-muted', '--danger']),
  ...tinted('--tan-soft', ['--text', '--tan-text']),
  // Filled buttons, the info tooltip.
  ['--on-accent', ['--accent-strong'], 4.5],
  ['--on-accent', ['--accent-hover'], 4.5],
  ['--surface', ['--text'], 4.5],
  // Focus ring, active-tab underline and other non-text marks.
  ...onSurfaces('--accent-strong', 3),
  ['--accent', ['--surface'], 3],
  // Border of an invalid form control.
  ['--danger-accent', ['--surface'], 3],
  // Panels floating over the 3D canvas.
  ...['--scene-text', '--scene-text-muted', '--scene-text-soft', '--scene-accent', '--scene-danger']
    .map((text): Pair => [text, ['--scene-bg', '--scene-panel'], 4.5]),
]

describe.each(Object.entries(themes))('%s theme contrast', (_, tokens) => {
  it('meets WCAG AA for every text and background pair', () => {
    const failures = pairs.flatMap(([text, backgrounds, min]) => {
      try {
        const background = backgrounds.map((b) => colour(tokens, b)).reduce((below, top) => over(top, below))
        const ratio = contrast(over(colour(tokens, text), background), background)
        return ratio >= min ? [] : [`${text} on ${backgrounds.join(' + ')}: ${ratio.toFixed(2)} < ${min}`]
      } catch (error) {
        return [(error as Error).message]
      }
    })
    expect([...new Set(failures)]).toEqual([])
  })

  // Pipeline dots are filled with the light brand colours in both themes (STAGE_COLORS).
  it('keeps stage dot numbers readable', () => {
    for (const fill of ['--tan', '--accent', '--sage', '--warning-accent']) {
      expect(contrast(colour(tokens, '--on-stage'), colour(light, fill)), fill).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(colour(tokens, '--on-stage-failed'), colour(light, '--danger-accent'))).toBeGreaterThanOrEqual(4.5)
  })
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
