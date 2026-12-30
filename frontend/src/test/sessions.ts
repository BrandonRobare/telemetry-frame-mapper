import type { ListedSession } from '../types/api'

/** A session as the lists have it. */
export function listed(id: number, name: string, over: Partial<ListedSession> = {}): ListedSession {
  return {
    id, name, project_id: 1, tags: [], notes: null, folder_path: null, source: 'drone',
    imported_at: '2026-09-01T10:00:00', taken_at: null, photo_count: 4, usable_count: 3,
    state: 'no_run', picture: null, ...over,
  }
}
