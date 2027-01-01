import { useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ApiError, apiUrl, get, post } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import { EmptyState } from '../../shared/components/EmptyState'
import { Field } from '../../shared/components/Field'
import type { ShareViewerPayload } from '../../types/api'
import SharedPage from './SharedPage'

/** The `code` GET /share/token/{token} sends with its 401 for a locked link. */
const SHARE_PASSWORD_REQUIRED = 'share_password_required'

/** What stands behind /view/share/ in the address. */
const tokenInAddress = () => window.location.pathname.split('/share/')[1] ?? ''

/** What a person sees who opens a link. Until the server allows it, that is nothing of the run. */
export default function ShareViewer() {
  const token = tokenInAddress()
  const { data, error, refetch } = useQuery<ShareViewerPayload>({
    queryKey: ['share', token],
    queryFn: () => get<ShareViewerPayload>(`/share/token/${token}`),
    enabled: !!token,
    // A refusal stays one.
    retry: (count, problem) => !(problem instanceof ApiError) && count < 1,
  })
  const unlock = useMutation({
    mutationFn: (password: string) => post<void>(`/share/token/${token}/unlock`, { password }),
    onSuccess: () => refetch(), // it is busy until the page is there
  })
  const title = data?.title ?? 'Shared scene'
  useEffect(() => { document.title = title }, [title])

  // Only links from before #376 have their token in every address.
  const address = (path: string) =>
    apiUrl(data?.legacy_token_required ? `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : path)

  if (data) return <SharedPage page={data} title={title} address={address} takeFocus={unlock.variables !== undefined} />

  const refused = error instanceof ApiError && error.status < 500 ? error : null
  return (
    <div className="fm-app">
      <main id="main" tabIndex={-1}>
        {unlock.isPending || refused?.code === SHARE_PASSWORD_REQUIRED ? (
          <PasswordForm
            busy={unlock.isPending}
            problem={unlock.error?.message ?? (unlock.isSuccess ? 'The password is right, but the browser did not keep it. Allow cookies for this page.' : undefined)}
            onSubmit={unlock.mutate}
          />
        ) : !token || refused ? (
          <EmptyState
            title="This link cannot be opened"
            description={refused?.message ?? 'A part of its address is missing. Open the whole link, or ask whoever sent it.'}
          />
        ) : error ? (
          <EmptyState
            title="This page could not be loaded" description="The computer it comes from may be switched off."
            actionLabel="Try again" onAction={() => void refetch()}
          />
        ) : (
          <EmptyState title="Shared scene" description="Loading…" />
        )}
      </main>
    </div>
  )
}

function PasswordForm({ busy, problem, onSubmit }: {
  busy: boolean; problem: string | undefined; onSubmit: (password: string) => void
}) {
  const [password, setPassword] = useState('')
  return (
    <form
      className="fm-panel fm-password"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy) onSubmit(password)
      }}
    >
      <h1>This page has a password</h1>
      <p>Whoever sent the link can tell you what it is.</p>
      <Field label="Password" error={problem}>
        {(control) => (
          <input
            {...control} type="password" autoComplete="current-password" autoFocus required
            value={password} onChange={(event) => setPassword(event.target.value)}
          />
        )}
      </Field>
      <Button type="submit" variant="primary" loading={busy} loadingLabel="Opening…">Open</Button>
    </form>
  )
}
