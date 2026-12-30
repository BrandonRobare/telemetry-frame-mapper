import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { get } from '../../shared/api/client'
import type { ListedSession, SessionSearchMatch, SessionSearchResult } from '../../types/api'

/** The sessions, log entries and defects that hold all of these words, or their beginnings.
    Asks nothing for less than two characters. */
export function useSessionSearch(query: string) {
  const words = query.trim()
  const asked = words.length >= 2 && /[\p{L}\p{N}]/u.test(words)
  const search = useQuery<SessionSearchResult[]>({
    queryKey: ['session-search', words],
    queryFn: () => get<SessionSearchResult[]>(`/sessions/search?${new URLSearchParams({ q: words, limit: '1000' })}`),
    enabled: asked,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  })
  return {
    /** What was found in each session. undefined: not searching, or no answer yet. */
    found: asked && search.data ? new Map(search.data.map((r) => [r.id, r.matches])) : undefined,
    failed: asked && search.isError,
  }
}

/** Where the words were found, unless the name or a tag on the card shows it. */
export function foundIn(session: Pick<ListedSession, 'name' | 'tags' | 'notes'>, matches: SessionSearchMatch[], query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const shown = [session.name, ...(session.tags ?? [])].join(' ').toLowerCase()
  return matches.flatMap(({ source, snippet }) => {
    // The entry begins with its kind, such as image_skipped, which is no word for people.
    if (source === 'log') return [`Log: ${snippet.replace(/^[a-z]+(_[a-z]+)+ /, '')}`]
    if (source === 'defect') return [`Defect: ${snippet}`]
    const elsewhere = words.find((word) => !shown.includes(word))
    if (!elsewhere || !session.notes) return []
    const start = Math.max(0, session.notes.toLowerCase().indexOf(elsewhere) - 20)
    return [`Notes: ${start ? '…' : ''}${session.notes.slice(start, start + 100).trim()}`]
  })
}
