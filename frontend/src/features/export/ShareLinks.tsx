import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query'
import { get, post, request, shareUrl } from '../../shared/api/client'
import { Button } from '../../shared/components/Button'
import ConfirmDialog from '../../shared/components/ConfirmDialog'
import { Field } from '../../shared/components/Field'
import { Icon } from '../../shared/components/Icon'
import ReadError from '../../shared/components/ReadError'
import { useToast } from '../../shared/hooks/useToast'
import { runTitle } from '../../shared/jobs/status'
import { hasScene } from '../../shared/pipeline/stages'
import { formatDay } from '../../shared/utils/day'
import type { CreatedShareLink, Job, ShareLinkState } from '../../types/api'

const linksKey = (runId: number) => ['share-links', runId]

/** The server takes no longer one. */
const LONGEST_TITLE = 200

/** Those that still open: not revoked and not ended. */
const open = (links: ShareLinkState[]) =>
  links.filter((link) => link.revoked_at === null && Date.parse(link.expires_at) > Date.now())

/** The address of a new link. Only this once: the app keeps no copy that could be read again. */
function NewLink({ link }: { link: CreatedShareLink }) {
  const { addToast } = useToast()
  const address = useRef<HTMLParagraphElement>(null)
  const copyButton = useRef<HTMLButtonElement>(null)
  // The next thing to press, which may lie below the window.
  useEffect(() => copyButton.current?.focus(), [])
  const url = shareUrl(`/view/share/${link.share_token}`)

  async function copy() {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(url)
      } else {
        // Plain HTTP on a local network may lack the Clipboard API.
        window.getSelection()?.selectAllChildren(address.current!)
        if (!document.execCommand('copy')) throw new Error('Copy unavailable')
      }
      addToast('Link copied', 'success')
    } catch {
      addToast('Could not copy the link. Select the address and copy it manually.', 'error')
    }
  }

  return (
    <div className="fm-box fm-stack p-3">
      <p><strong>Link {link.share_link_id} is ready.</strong> Copy it now: the address is shown only this once.</p>
      <p ref={address} className="font-mono text-xs break-all select-all">{url}</p>
      <Button ref={copyButton} variant="ghost" onClick={() => void copy()}><Icon name="copy" />Copy link</Button>
    </div>
  )
}

/** Links to a page that shows a run to people without this app. */
export default function ShareLinks({ run, runs, name }: {
  /** The one that a new link shows. */
  run: Job
  /** All that are finished. */
  runs: Job[]
  /** The session's, which the page is called unless another title is typed. */
  name: string
}) {
  const { addToast } = useToast()
  const qc = useQueryClient()
  const [typed, setTyped] = useState<string | null>(null)
  const title = typed ?? name.slice(0, LONGEST_TITLE)
  const [password, setPassword] = useState('')
  const [revoking, setRevoking] = useState<ShareLinkState | null>(null)
  // The pending state reaches the button only on the next render, so a fast
  // double click could still make two public links without this guard.
  const creating = useRef(false)

  const found = useQueries({
    queries: runs.map(({ id }) => ({
      queryKey: linksKey(id),
      queryFn: () => get<ShareLinkState[]>(`/export/reconstructions/${id}/share-links`),
      select: open,
    })),
  })
  const links = found.flatMap(({ data }) => data ?? []).sort((a, b) => b.id - a.id)

  const create = useMutation({
    mutationFn: () =>
      // Making the point cloud for it can take longer than other requests may.
      request<CreatedShareLink>(`/export/reconstructions/${run.id}/share-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, password: password || undefined }),
      }, null),
    onSuccess: () => setPassword(''),
    onSettled: () => {
      creating.current = false
      return qc.invalidateQueries({ queryKey: linksKey(run.id) })
    },
  })
  const revoke = useMutation({
    mutationFn: (link: ShareLinkState) =>
      post<ShareLinkState>(`/export/reconstructions/${link.reconstruction_id}/share-links/${link.id}/revoke`),
    onSuccess: (gone) => {
      if (create.data?.share_link_id === gone.id) create.reset()
      addToast(`Link ${gone.id} revoked`, 'success')
    },
    onSettled: async (_gone, _error, link) => {
      await qc.invalidateQueries({ queryKey: linksKey(link.reconstruction_id) })
      setRevoking(null)
    },
  })

  return (
    <section aria-label="Share link" className="fm-stack">
      <div className="fm-head"><h2>Share link</h2></div>
      <p className="fm-muted">
        A page with {hasScene(run) ? 'the scene and the files' : 'the numbers'} of {runTitle(run.id).toLowerCase()}, for people without this app.
        {['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && ' The link opens only on this computer, unless you run the app on a server.'}
      </p>
      <form
        className="fm-stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (creating.current) return
          creating.current = true
          create.mutate()
        }}
      >
        <Field label="Title on the page" hint="Shown with the day of the flight. Leave it empty to show neither.">
          {(control) => <input {...control} type="text" maxLength={LONGEST_TITLE} value={title} onChange={(event) => setTyped(event.target.value)} />}
        </Field>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
          <Field label="Password, if you want one">
            {(control) => <input {...control} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />}
          </Field>
          <Button type="submit" variant="ghost" loading={create.isPending} loadingLabel="Creating…">Create link</Button>
        </div>
      </form>
      {create.error && <p role="alert" className="fm-error">The link was not created. {create.error.message}</p>}
      <div role="status">{create.data && <NewLink key={create.data.share_link_id} link={create.data} />}</div>
      {found.some((query) => query.isLoadingError) && <ReadError what="the links" />}
      {links.length > 0 && (
        <ul aria-label="Links that still open" className="fm-links">
          {links.map((link) => (
            <li key={link.id}>
              <div>
                <strong>Link {link.id}</strong>, ends {formatDay(link.expires_at)}
                <p>
                  {[link.title, runs.length > 1 && runTitle(link.reconstruction_id), link.password_protected && 'with a password'].filter(Boolean).join(', ')}
                </p>
              </div>
              <Button variant="danger" aria-label={`Revoke link ${link.id}`} onClick={() => setRevoking(link)}>Revoke</Button>
            </li>
          ))}
        </ul>
      )}
      {revoke.error && <p role="alert" className="fm-error">The link was not revoked. {revoke.error.message}</p>}
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke link ${revoking?.id}?`}
        description={`Whoever has it can no longer open the page about ${runTitle(revoking?.reconstruction_id ?? 0).toLowerCase()}. This cannot be undone, but you can create another link.`}
        confirmLabel="Revoke link"
        danger
        loading={revoke.isPending}
        onCancel={() => setRevoking(null)}
        onConfirm={() => { if (revoking) revoke.mutate(revoking) }}
      />
    </section>
  )
}
