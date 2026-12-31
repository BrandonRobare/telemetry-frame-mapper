/* Every setting the server keeps: its name on the screen, what it does, and what it may hold. */
import { BASEMAPS } from '../map/basemaps'
import type {
  AppSettings, GeneralSettings, IngestSettings, MissionSettings, PresetConfig, ReconstructionSettings, RenderSettings, SettingsPatchBody,
} from './api'

type Path =
  | `general.${keyof GeneralSettings}`
  | `ingest.${keyof IngestSettings}`
  | `mission.${keyof MissionSettings}`
  | `reconstruction.${Exclude<keyof ReconstructionSettings, 'presets'>}`
  | `reconstruction.presets.${'quick' | 'full'}.${keyof PresetConfig}`
  | `render.${keyof RenderSettings}`

export interface SettingField {
  /** Where the server keeps it. */
  path: Path
  label: string
  hint?: string
  /** A number, unless it says something else or has `options`. */
  kind?: 'text' | 'tick'
  options?: Record<string, string>
  /* The bounds are those of backend/routers/settings.py. */
  min?: number
  max?: number
  above?: number
  below?: number
  whole?: boolean
  step?: number
  /** What is wrong with a text. */
  check?: (text: string) => string | null
}

interface Group {
  title?: string
  fields: SettingField[]
}

export interface Section {
  label: string
  intro?: string
  groups: Group[]
  /** Kept by the server, but nothing reads them. */
  unused?: SettingField[]
}

export type SectionId = 'general' | 'ingest' | 'mission' | 'reconstruction' | 'splat' | 'render'

const folder = (text: string) => (text ? null : 'Write a folder.')
const files = (text: string) => (listOf(text).every((one) => /^\.[A-Za-z0-9]+$/.test(one)) && listOf(text).length
  ? null : 'Write each with a dot in front, such as .jpg.')

const training = (preset: 'quick' | 'full', title: string): Group => {
  const at = `reconstruction.presets.${preset}` as const
  return {
    title,
    fields: [
      { path: `${at}.iterations`, label: 'Iterations', hint: 'More are sharper and take longer.', above: 0, whole: true, step: 100 },
      {
        path: `${at}.max_gaussians`, label: 'Gaussians, at most', above: 0, whole: true, step: 10000,
        hint: 'The points a scene is made of. More are sharper and need more graphics memory.',
      },
      {
        path: `${at}.sh_degree`, label: 'Colour detail', min: 1, max: 3, whole: true,
        hint: 'How well colours change with the angle you look from, 1 to 3. More needs more memory.',
      },
      {
        path: `${at}.downscale_factor`, label: 'Make photos smaller by', above: 0, whole: true,
        hint: '1 is full size, 2 is half the width. Smaller is faster.',
      },
    ],
  }
}

/** In the order of the list beside them. */
export const SECTIONS: Record<SectionId, Section> = {
  general: {
    label: 'General',
    groups: [
      {
        title: 'Map',
        fields: [
          {
            path: 'general.default_basemap', label: 'Map picture', hint: 'Until you choose another one on the map.',
            options: Object.fromEntries(Object.entries(BASEMAPS).map(([id, { label }]) => [id, label])),
          },
          {
            path: 'general.target_crs', label: 'Coordinate system for exports', hint: 'An EPSG code, such as EPSG:32617.', kind: 'text',
            check: (text) => (/^EPSG:\d{4,6}$/i.test(text) ? null : 'Write it like EPSG:32617.'),
          },
        ],
      },
      {
        title: 'Folders',
        fields: [
          { path: 'general.imports_dir', label: 'Imports', kind: 'text', check: folder },
          {
            path: 'general.processed_dir', label: 'Processed files', kind: 'text', check: folder,
            hint: 'Restart the app after a change. Until then the old folder stays in use. Files are not moved.',
          },
          { path: 'general.exports_dir', label: 'Exports', kind: 'text', check: folder },
          {
            path: 'general.data_dir', label: 'App data', kind: 'text', check: folder,
            hint: "Also holds the database, which is not moved for you. Before a change, stop the app and move drone_mapping.db to the new folder. A database in the app's own data folder stays in use.",
          },
        ],
      },
    ],
  },
  ingest: {
    label: 'Import',
    groups: [{
      fields: [
        {
          path: 'ingest.accepted_extensions', label: 'Kinds of files', hint: 'With commas between them, such as .jpg, .jpeg, .tif.',
          kind: 'text', check: files,
        },
        { path: 'ingest.blur_threshold', label: 'Blurry below', hint: 'Photos with a sharpness below this number are marked blurry.', step: 0.1 },
        {
          path: 'ingest.dark_threshold', label: 'Dark below', step: 0.1,
          hint: 'Photos with a brightness below this number are marked dark. 0 is black, 255 is white.',
        },
        { path: 'ingest.bright_threshold', label: 'Bright above', hint: 'Photos with a brightness above this number are marked bright.', step: 0.1 },
        {
          path: 'ingest.filter_zero_gps', label: 'Leave out photos at position 0, 0', kind: 'tick',
          hint: 'Cameras write 0, 0 when they do not know where they are.',
        },
      ],
    }],
  },
  mission: {
    label: 'Plan',
    groups: [
      {
        title: "The drone's camera",
        fields: [
          { path: 'mission.fov_horizontal_deg', label: 'Field of view, across (°)', hint: 'It says how much ground a photo covers.', min: 1, max: 179, step: 0.1 },
          { path: 'mission.fov_vertical_deg', label: 'Field of view, up and down (°)', min: 1, max: 179, step: 0.1 },
          { path: 'mission.image_width_px', label: 'Photo width (px)', hint: 'For photos that do not say their size.', above: 0, whole: true },
          { path: 'mission.image_height_px', label: 'Photo height (px)', above: 0, whole: true },
        ],
      },
      {
        title: 'Battery',
        fields: [
          { path: 'mission.battery_range_m', label: 'Range of one battery (m)', hint: 'A longer plan is split into one part for each battery.', above: 0, step: 100 },
          { path: 'mission.mission_buffer_pct', label: 'Reserve', hint: 'A plan that leaves less of the range gets a warning. 0.1 is 10%.', min: 0, below: 1, step: 0.01 },
        ],
      },
      {
        title: 'Flight log',
        fields: [{
          path: 'mission.flight_log_match_tolerance_sec', label: 'Match tolerance (seconds)', min: 0, step: 0.5,
          hint: 'How far a photo may lie before the start or after the end of the log. GPS Sync starts with it.',
        }],
      },
    ],
    unused: [
      { path: 'mission.altitude_ft', label: 'Flight height (ft)', above: 0 },
      { path: 'mission.desired_side_overlap', label: 'Side overlap', hint: '0.7 is 70%.', min: 0, below: 1, step: 0.01 },
      { path: 'mission.desired_forward_overlap', label: 'Forward overlap', hint: '0.8 is 80%.', min: 0, below: 1, step: 0.01 },
      { path: 'mission.lane_spacing_ft', label: 'Space between lanes (ft)', above: 0 },
      { path: 'mission.default_video_fps', label: 'Photos per second of video', min: 1, max: 60, step: 0.5 },
    ],
  },
  reconstruction: {
    label: 'Reconstruction',
    intro: 'For new runs. A run that has started keeps its settings.',
    groups: [{
      fields: [
        {
          path: 'reconstruction.default_preset', label: 'Preset', hint: 'New run starts with it.',
          options: { quick: 'Quick: fewer iterations, faster', full: 'Full: best quality, slower' },
        },
        { path: 'reconstruction.colmap_threads', label: 'Processor threads for COLMAP', hint: 'More are faster, and leave less for other programs.', above: 0, whole: true },
        {
          path: 'reconstruction.sift_max_features', label: 'Features per photo, at most', above: 0, whole: true, step: 256,
          hint: 'Points by which photos are matched. More give more detail and take longer. 8192 is a good number.',
        },
        {
          path: 'reconstruction.matcher', label: 'Which photos are matched',
          hint: 'Neighbours are enough for photos taken in order, such as those of a video. A second pass can find more matches.',
          options: {
            exhaustive: 'Every pair (best quality)',
            exhaustive_guided: 'Every pair, with a second pass (slowest)',
            sequential: 'Neighbours (faster)',
            sequential_guided: 'Neighbours, with a second pass',
          },
        },
      ],
    }],
    unused: [{
      path: 'reconstruction.camera_model', label: 'Camera model', hint: 'The app chooses it from the photos.',
      options: { PINHOLE: 'PINHOLE (fx, fy, cx, cy)', SIMPLE_PINHOLE: 'SIMPLE_PINHOLE (f, cx, cy)' },
    }],
  },
  splat: {
    label: 'Training',
    intro: 'For new runs. A run that has started keeps its settings.',
    groups: [training('quick', 'Quick'), training('full', 'Full')],
  },
  render: {
    label: 'Video and pictures',
    intro: 'For new videos and scenes. Those already made stay as they are.',
    groups: [
      {
        title: 'Flight through a scene',
        fields: [
          { path: 'render.flythrough_fps', label: 'Frames per second', min: 1, max: 60, whole: true },
          { path: 'render.flythrough_width', label: 'Width (px)', above: 0, whole: true, step: 2 },
          { path: 'render.flythrough_height', label: 'Height (px)', above: 0, whole: true, step: 2 },
        ],
      },
      {
        title: 'Smaller files of a scene',
        fields: [
          { path: 'render.lod_preview_ratio', label: 'Preview', hint: 'The part that View shows first. 0.1 is 10%.', min: 0, max: 1, step: 0.01 },
          { path: 'render.lod_medium_ratio', label: 'Middle size', hint: '0.5 is half of the scene.', min: 0, max: 1, step: 0.01 },
        ],
      },
    ],
  },
}

export const SECTION_IDS = Object.keys(SECTIONS) as SectionId[]

export const fieldsOf = ({ groups, unused = [] }: Section) => [...groups.flatMap((group) => group.fields), ...unused]

/** What was typed or chosen, by the path of its field. */
export type Edits = Record<string, string | boolean>

const listOf = (text: string) => text.split(',').map((one) => one.trim()).filter(Boolean)

/** What the server has, as its control shows it. */
export function shown(settings: AppSettings, { path }: Pick<SettingField, 'path'>): string | boolean {
  const value = path.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], settings)
  if (typeof value === 'boolean') return value
  return Array.isArray(value) ? value.join(', ') : String(value ?? '')
}

function valueOf(field: SettingField, raw: string | boolean): string | boolean | number | string[] {
  if (typeof raw === 'boolean') return raw
  if (field.path === 'ingest.accepted_extensions') return listOf(raw)
  if (field.kind === 'text' || field.options) return raw.trim()
  return raw.trim() === '' ? NaN : Number(raw)
}

/** Whether it differs from what the server has: "0.70" is still 0.7. */
export const isChanged = (settings: AppSettings, field: SettingField, raw: string | boolean | undefined) =>
  raw !== undefined && String(valueOf(field, raw)) !== String(valueOf(field, shown(settings, field)))

/** Why the server would refuse it, or null. */
export function problem(field: SettingField, raw: string | boolean): string | null {
  const value = valueOf(field, raw)
  if (typeof raw === 'string' && field.check) return field.check(raw.trim())
  if (typeof value !== 'number') return null
  if (!Number.isFinite(value)) return 'Write a number.'
  if (field.whole && !Number.isInteger(value)) return 'Write a whole number.'
  if (field.min !== undefined && value < field.min) return `Write ${field.min} or more.`
  if (field.above !== undefined && value <= field.above) return `Write more than ${field.above}.`
  if (field.max !== undefined && value > field.max) return `Write ${field.max} or less.`
  if (field.below !== undefined && value >= field.below) return `Write less than ${field.below}.`
  return null
}

/**
 * Only what was changed. A preset's iterations can come from what this computer can do (#820):
 * sent back untouched, they would be fixed at that number.
 */
export function patchOf(fields: SettingField[], edits: Edits): SettingsPatchBody {
  const body: Record<string, unknown> = {}
  for (const field of fields) {
    const keys = field.path.split('.')
    const last = keys.pop()!
    let at = body
    for (const key of keys) at = (at[key] ??= {}) as Record<string, unknown>
    at[last] = valueOf(field, edits[field.path]!)
  }
  return body
}
