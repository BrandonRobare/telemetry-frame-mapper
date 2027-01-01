import { describe, expect, it, vi, afterEach } from 'vitest'
import { ApiError, apiUrl, get, postForm, resolveApiBaseUrl, shareUrl } from './client'

describe('API URL resolver', () => {
  it('uses a nonblank trimmed VITE_API_URL', () => {
    expect(resolveApiBaseUrl({ viteApiUrl: ' https://build.example/ ' }))
      .toBe('https://build.example')
  })

  it('defaults to same-origin when VITE_API_URL is blank', () => {
    expect(resolveApiBaseUrl({ viteApiUrl: '   ' })).toBe('')
  })

  it('defaults API requests to a same-origin relative path', () => {
    expect(apiUrl('/health')).toBe('/health')
  })

  it('uses the frontend origin for copied share links', () => {
    vi.stubGlobal('location', { origin: 'https://mapper.example.test' })
    expect(shareUrl('/view/share/share-token')).toBe('https://mapper.example.test/view/share/share-token')
  })
})

describe('api client errors', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses JSON detail as the error message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'Import folder not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })))

    await expect(get('/missing')).rejects.toThrow('Import folder not found')
    expect(fetch).toHaveBeenCalledWith('/missing', expect.objectContaining({ credentials: 'include' }))
  })

  it('uses JSON message as the error message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'Bad request' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })))

    await expect(get('/bad')).rejects.toThrow('Bad request')
  })

  it('carries the status and a machine-readable code for callers to branch on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      detail: 'Share link password required',
      code: 'share_password_required',
    }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })))

    const error = await get('/share/token/t').catch((err: unknown) => err)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: 'Share link password required',
      status: 401,
      code: 'share_password_required',
    })
  })

  it('leaves code null when the response has none', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('gateway down', { status: 502 })))

    const error = await get('/down').catch((err: unknown) => err)
    expect(error).toMatchObject({ message: 'API error 502: gateway down', status: 502, code: null })
  })
})

describe('api client timeout', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('gives up when the response starts but its body never finishes', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => new Response(
      new ReadableStream({
        start(stream) {
          init.signal!.addEventListener('abort', () => stream.error(init.signal!.reason))
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )))

    const settled = vi.fn()
    get('/stalled').catch(settled)
    await vi.advanceTimersByTimeAsync(121_000)
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }))
  })
})

describe('postForm', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** A request that only ends when its signal aborts it. */
  function stubHangingFetch() {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
    }))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('sends the form as it is, leaving the multipart content type to the browser', async () => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () => new Response('{}', { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const form = new FormData()

    await postForm('/upload', form)

    const [, init] = fetchMock.mock.calls[0]!
    expect(init).toMatchObject({ method: 'POST', body: form, credentials: 'include' })
    expect(init.headers).toBeUndefined()
  })

  it('applies the client timeout', async () => {
    vi.useFakeTimers()
    stubHangingFetch()
    const settled = vi.fn()
    postForm('/upload', new FormData()).catch(settled)
    await vi.advanceTimersByTimeAsync(121_000)
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }))
  })

  it('never times out when timeoutMs is null, and still honours cancellation', async () => {
    vi.useFakeTimers()
    stubHangingFetch()
    const upload = new AbortController()
    const settled = vi.fn()
    postForm('/upload', new FormData(), { signal: upload.signal, timeoutMs: null }).catch(settled)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(settled).not.toHaveBeenCalled()

    upload.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }))
  })

  it('stops listening to the caller signal once a request is done', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    const { signal } = new AbortController()
    const add = vi.spyOn(signal, 'addEventListener')
    const remove = vi.spyOn(signal, 'removeEventListener')

    await postForm('/upload', new FormData(), { signal })

    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]![1])
  })

  it('joins the messages of an array-shaped 422 detail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      detail: [{ loc: ['body', 'file'], msg: 'Field required' }, { msg: 'Value error, storage paths cannot be empty' }],
    }), { status: 422, headers: { 'content-type': 'application/json' } })))

    await expect(postForm('/upload', new FormData())).rejects.toMatchObject({
      message: 'Field required; storage paths cannot be empty',
      status: 422,
    })
  })
})
