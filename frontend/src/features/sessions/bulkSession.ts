import type { BulkSessionOperation, ListedSession } from '../../types/api'

export function buildBulkRequest(
  operation: BulkSessionOperation,
  sessionIds: number[],
  options: { projectId?: number; tags?: string[]; confirm?: string } = {},
) {
  return {
    session_ids: sessionIds,
    operation,
    ...(options.projectId !== undefined ? { project_id: options.projectId } : {}),
    ...(options.tags !== undefined ? { tags: options.tags } : {}),
    ...(options.confirm !== undefined ? { confirm: options.confirm } : {}),
  }
}

export const nameOf = (sessions: Pick<ListedSession, 'name'>[]) =>
  sessions.length === 1 ? sessions[0]!.name : `${sessions.length} sessions`

/** What has been done, in a sentence. `files` are the zip files made. */
export function doneMessage(
  operation: BulkSessionOperation, sessions: Pick<ListedSession, 'name'>[], project: string, files: string[],
): string {
  const what = nameOf(sessions)
  switch (operation) {
    case 'add_tags': return `Tags added to ${what}`
    case 'replace_tags': return `Tags replaced on ${what}`
    case 'assign_project': return `${what} moved to ${project}`
    case 'archive': return files.length === 1
      ? `Saved as ${files[0]!.split(/[\\/]/).pop()} in the exports folder`
      : `${files.length} zip files saved in the exports folder`
    case 'delete': return `${what} deleted`
  }
}

export function deleteTitle(sessions: Pick<ListedSession, 'name' | 'project_id'>[]): string {
  if (sessions.length === 1) return `Delete ${sessions[0]!.name}?`
  const assigned = sessions.flatMap((s) => s.project_id == null ? [] : [s.project_id])
  const unassigned = sessions.length - assigned.length
  const count = new Set(assigned).size
  const projects = `${count} project${count === 1 ? '' : 's'}`
  const question = `Delete ${sessions.length} sessions`
  if (!assigned.length) return `${question} without a project?`
  if (!unassigned) return `${question} from ${projects}?`
  return `${question} (${assigned.length} from ${projects}, ${unassigned} without a project)?`
}
