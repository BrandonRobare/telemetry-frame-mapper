import type { ReactNode } from 'react'

interface TableProps {
  /** Accessible name. */
  label: string
  /** An empty name for the column of the rows' buttons. */
  columns: string[]
  /** The body rows. */
  children: ReactNode
}

export function Table({ label, columns, children }: TableProps) {
  return (
    <table aria-label={label} className="fm-table">
      <thead>
        <tr>
          {columns.map((column) => (column ? <th key={column} scope="col">{column}</th> : <td key="" />))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  )
}

export default Table
