// Line drawings in a box of 24, in the colour of the text beside them.
const PATHS = {
  area: 'M4 8 16 4l4 12-13 4z',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6 6 18',
  down: 'm6 9 6 6 6-6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  help: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7M12 16.5v.01',
  left: 'M19 12H5M11 6l-6 6 6 6',
  next: 'M6 5v14l9-7zM18 5v14',
  pause: 'M8 5v14M16 5v14',
  pin: 'M12 21s7-6.2 7-11.5a7 7 0 0 0-14 0C5 14.8 12 21 12 21zM12 7a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5',
  play: 'M7 5v14l11-7z',
  plus: 'M12 5v14M5 12h14',
  previous: 'M18 5v14l-9-7zM6 5v14',
  profile: 'M3 20h18M3 15l5-5 4 3 4-7 5 5',
  right: 'm9 6 6 6-6 6',
  ruler: 'M3.5 16.5 16.5 3.5l4 4-13 13zM7 13l2 2M10 10l2 2M13 7l2 2',
  volume: 'M12 3 4 7.5v9l8 4.5 8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  warn: 'M12 4 2.5 20h19zM12 10v5M12 17.5v.01',
} as const

export type IconName = keyof typeof PATHS

/** Decoration for a label: the words beside it, or the control's name, say the same. */
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}
    >
      <path d={PATHS[name]} />
    </svg>
  )
}

export default Icon
