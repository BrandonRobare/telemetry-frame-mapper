// level: component; area: frontend-shared
import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { Table } from './Table'

afterEach(cleanup)

it('names the table and its columns', () => {
  render(
    <Table label="Job history" columns={['#', 'Status']}>
      <tr><td>1</td><td>Failed</td></tr>
    </Table>,
  )
  expect(screen.getByRole('table', { name: 'Job history' })).toBeTruthy()
  expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['#', 'Status'])
  expect(screen.getAllByRole('columnheader').every((th) => th.getAttribute('scope') === 'col')).toBe(true)
  expect(screen.getAllByRole('row')).toHaveLength(2)
})
