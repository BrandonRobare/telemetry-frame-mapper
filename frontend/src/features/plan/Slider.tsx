interface Props {
  label: string
  value: number
  min: number
  max: number
  step: number
  /** The value with its unit. */
  format: (value: number) => string
  onChange: (value: number) => void
  disabled?: boolean
}

/** A name and its value, and the slider that sets it. */
export default function Slider({ label, value, format, onChange, ...range }: Props) {
  return (
    <label className="fm-slider">
      {label}
      <strong>{format(value)}</strong>
      <input
        {...range}
        type="range"
        aria-label={label}
        aria-valuetext={format(value)}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  )
}
