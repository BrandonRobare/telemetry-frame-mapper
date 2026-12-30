import { useQueryClient } from '@tanstack/react-query'
import Button from './Button'

/** `what` could not be loaded, such as "the photos". */
export default function ReadError({ what = 'this' }: { what?: string }) {
  const client = useQueryClient()

  function retry() {
    // A stopped server can break several reads together, including the session picker.
    void client.refetchQueries({ type: 'active', predicate: (q) => q.state.status === 'error' })
  }

  return (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-3 p-4 text-sm" style={{ color: 'var(--text)' }}>
      <span>Could not load {what}. Is the app running?</span>
      <Button variant="ghost" onClick={retry}>Try again</Button>
    </div>
  )
}
