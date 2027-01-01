// level: unit; area: platform-ops
import { describe, expect, it } from 'vitest'
import { settingsFixture } from '../../test/settings'
import { fieldsOf, isChanged, patchOf, problem, SECTION_IDS, SECTIONS, shown } from './fields'

const all = SECTION_IDS.flatMap((id) => fieldsOf(SECTIONS[id]))
const field = (path: string) => all.find((one) => one.path === path)!

it('takes what the server has as it is', () => {
  for (const one of all) {
    const value = shown(settingsFixture, one)
    expect(value, one.path).not.toBe('')
    expect(problem(one, value), one.path).toBeNull()
    expect(isChanged(settingsFixture, one, value), one.path).toBe(false)
    expect(isChanged(settingsFixture, one, undefined), one.path).toBe(false)
    if (one.options) expect(Object.keys(one.options), one.path).toContain(value)
  }
})

it('has every value of the server but those of the old look and those nobody can choose', () => {
  const paths = (value: object, at: string): string[] => Object.entries(value).flatMap(([key, inner]) => (
    at === 'reconstruction.' && key === 'presets' || at.startsWith('reconstruction.presets.') && typeof inner === 'object'
      ? paths(inner as object, `${at}${key}.`) : [`${at}${key}`]
  ))
  const kept = Object.entries(settingsFixture).flatMap(([section, values]) => paths(values as object, `${section}.`))
  expect(kept.filter((path) => !field(path))).toEqual([
    'general.basemap_providers', 'ingest.thumbnail_jpeg_quality', 'reconstruction.mapper',
    'reconstruction.spatial_matcher_min_images', 'reconstruction.single_camera', 'reconstruction.dense_rerun', 'reconstruction.camera_profiles',
  ])
})

it('sends only what was changed, as the server keeps it', () => {
  const edits = {
    'general.target_crs': ' EPSG:32618 ',
    'ingest.accepted_extensions': '.jpg, .tif,',
    'ingest.filter_zero_gps': false,
    'mission.mission_buffer_pct': '0.2',
    'reconstruction.presets.quick.max_gaussians': '400000',
  }
  expect(patchOf(Object.keys(edits).map(field), edits)).toEqual({
    general: { target_crs: 'EPSG:32618' },
    ingest: { accepted_extensions: ['.jpg', '.tif'], filter_zero_gps: false },
    mission: { mission_buffer_pct: 0.2 },
    reconstruction: { presets: { quick: { max_gaussians: 400000 } } },
  })
  expect(isChanged(settingsFixture, field('mission.mission_buffer_pct'), '0.10')).toBe(false)
})

// Mirrors backend/routers/settings.py.
describe('refuses what the server refuses', () => {
  it.each([
    ['general.target_crs', ['', '32617', 'EPSG:12'], ['EPSG:32618', 'epsg:4326']],
    ['general.imports_dir', ['', ' '], ['./in']],
    ['ingest.accepted_extensions', ['', 'jpg', '.jpg, tif'], ['.jpg', '.JPG,.tif']],
    ['ingest.blur_threshold', ['', 'x'], ['-1', '0', '99.5']],
    ['mission.altitude_ft', ['0', '-1', ''], ['0.1', '500']],
    ['mission.fov_horizontal_deg', ['0.9', '179.1', ''], ['1', '179']],
    ['mission.fov_vertical_deg', ['0.9', '179.1', ''], ['1', '179']],
    ['mission.image_width_px', ['0', '-1', '1.5'], ['1']],
    ['mission.image_height_px', ['0', '-1', '1.5'], ['1']],
    ['mission.desired_side_overlap', ['-0.01', '1', ''], ['0', '0.99']],
    ['mission.desired_forward_overlap', ['-0.01', '1', ''], ['0', '0.99']],
    ['mission.lane_spacing_ft', ['0', '-1'], ['0.1']],
    ['mission.default_video_fps', ['0.9', '60.1', ''], ['1', '60']],
    ['mission.battery_range_m', ['0', '-1', '1e999'], ['0.1']],
    ['mission.mission_buffer_pct', ['-0.01', '1', ''], ['0', '0.99']],
    ['mission.flight_log_match_tolerance_sec', ['-0.1', ''], ['0']],
    ['reconstruction.colmap_threads', ['0', '1.5'], ['1']],
    ['reconstruction.sift_max_features', ['0', '1.5'], ['1']],
    ['reconstruction.presets.quick.iterations', ['0', '1.5'], ['1']],
    ['reconstruction.presets.quick.max_gaussians', ['0', '1.5'], ['1']],
    ['reconstruction.presets.quick.sh_degree', ['0', '4', '1.5'], ['1', '3']],
    ['reconstruction.presets.quick.downscale_factor', ['0', '1.5'], ['1']],
    ['render.flythrough_fps', ['0', '61', '1.5'], ['1', '60']],
    ['render.flythrough_width', ['0', '1.5'], ['1']],
    ['render.flythrough_height', ['0', '1.5'], ['1']],
    ['render.lod_preview_ratio', ['-0.1', '1.1'], ['0', '1']],
    ['render.lod_medium_ratio', ['-0.1', '1.1'], ['0', '1']],
  ] as const)('%s', (path, refused, taken) => {
    for (const value of refused) expect(problem(field(path), value), value).toBeTruthy()
    for (const value of taken) expect(problem(field(path), value), value).toBeNull()
  })
})
