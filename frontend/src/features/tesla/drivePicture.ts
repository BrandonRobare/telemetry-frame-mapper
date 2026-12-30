import { useEffect, useState } from 'react'
import { apiUrl } from '../../shared/api/client'

export type Answer = { url: string } | { message: string }

const FAILED = 'The picture could not be loaded.'
const AT_ONCE = 2 // the server reads no more than two pictures at the same time
const BUSY = 503 // and says so when another window has taken its turns
const TRIES = 5

let reading = 0
const waiting: (() => void)[] = []

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (reading >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve))
  else reading++
  try {
    return await work()
  } finally {
    const next = waiting.shift() // its turn passes on
    if (next) next()
    else reading--
  }
}

async function read(path: string, signal: AbortSignal): Promise<Answer> {
  for (let left = TRIES; ; left--) {
    const response = await fetch(apiUrl(path), { credentials: 'include', signal })
    if (response.ok) {
      const blob = await response.blob()
      signal.throwIfAborted() // nobody would take the picture out of memory again
      return { url: URL.createObjectURL(blob) }
    }
    if (response.status !== BUSY || left === 1) {
      const body = (await response.json().catch(() => null)) as { detail?: unknown } | null
      return { message: typeof body?.detail === 'string' ? body.detail : FAILED }
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

/** A picture of a drive, or why there is none; null once it is no longer wanted. */
export async function loadPicture(path: string, signal: AbortSignal): Promise<Answer | null> {
  const answer = await inTurn(async () => {
    if (signal.aborted) return null
    return read(path, signal).catch((): Answer => ({ message: FAILED }))
  })
  return signal.aborted ? null : answer
}

/** Gives a picture's memory back once another one took its place. */
export function useRevoke(shown: Answer | null) {
  useEffect(() => {
    const url = shown && 'url' in shown ? shown.url : null
    return () => {
      if (url) URL.revokeObjectURL(url)
    }
  }, [shown])
}

/** One camera at any time of a drive, once the time has stood still for `rest` ms. The picture
    before it stays until the new one is there. Without a path nothing is asked. */
export function useDrivePicture(path: string | null, role: string, time: number, rest: number) {
  const [shown, setShown] = useState<(Answer & { time: number }) | null>(null)
  useEffect(() => {
    if (path === null) return
    const stop = new AbortController()
    const timer = setTimeout(() => {
      void loadPicture(`${path}/picture?role=${role}&t_us=${time}&clock=drive`, stop.signal)
        .then((answer) => answer && setShown({ ...answer, time }))
    }, rest)
    return () => {
      clearTimeout(timer)
      stop.abort()
    }
  }, [path, role, time, rest])
  useRevoke(shown)
  return shown
}
