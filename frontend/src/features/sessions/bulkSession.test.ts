// level: unit; area: ingest-import
import { describe, expect, it } from 'vitest'
import { buildBulkRequest, deleteTitle, doneMessage } from './bulkSession'

describe('changes to several sessions', () => {
  it('builds only the fields required by the selected operation', () => {
    expect(buildBulkRequest('assign_project', [1, 2], { projectId: 7 })).toEqual({
      session_ids: [1, 2],
      operation: 'assign_project',
      project_id: 7,
    })
    expect(buildBulkRequest('delete', [4], { confirm: 'DELETE' })).toEqual({
      session_ids: [4],
      operation: 'delete',
      confirm: 'DELETE',
    })
  })

  const one = [{ name: 'Barn roof' }]
  const two = [...one, { name: 'Creek' }]
  it.each([
    [doneMessage('assign_project', one, 'Creek crossing', []), 'Barn roof moved to Creek crossing'],
    [doneMessage('add_tags', two, '', []), 'Tags added to 2 sessions'],
    [doneMessage('replace_tags', one, '', []), 'Tags replaced on Barn roof'],
    [doneMessage('delete', two, '', []), '2 sessions deleted'],
    [doneMessage('archive', one, '', ['/Users/a/exports/session_1_archive.zip']), 'Saved as session_1_archive.zip in the exports folder'],
    [doneMessage('archive', one, '', ['C:\\exports\\session_1_archive.zip']), 'Saved as session_1_archive.zip in the exports folder'],
    [doneMessage('archive', two, '', ['/a/1.zip', '/a/2.zip']), '2 zip files saved in the exports folder'],
  ])('says "%s"', (message, expected) => expect(message).toBe(expected))

  it.each([
    [[1], 'Delete S1?'],
    [[1, 1], 'Delete 2 sessions from 1 project?'],
    [[null, null], 'Delete 2 sessions without a project?'],
    [[1, 2, 1, null], 'Delete 4 sessions (3 from 2 projects, 1 without a project)?'],
  ])('names what is deleted from projects %j', (projects, title) => {
    expect(deleteTitle(projects.map((project_id, i) => ({ name: `S${i + 1}`, project_id })))).toBe(title)
  })
})
