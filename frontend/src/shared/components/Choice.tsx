import { useId } from 'react'

interface Props<T extends string> {
  /** What is chosen. Read out, not shown. */
  label: string
  options: Record<T, string>
  /** null while nothing is chosen. */
  value: T | null
  onChange: (value: T) => void
  disabled?: boolean
}

/** A few answers side by side, of which one holds. */
export function Choice<T extends string>({ label, options, value, onChange, disabled }: Props<T>) {
  const name = useId()
  return (
    <fieldset className="fm-choice" disabled={disabled}>
      <legend className="sr-only">{label}</legend>
      {(Object.keys(options) as T[]).map((key) => (
        <label key={key} className="fm-option">
          <input type="radio" name={name} checked={key === value} onChange={() => onChange(key)} />
          {options[key]}
        </label>
      ))}
    </fieldset>
  )
}

export default Choice
