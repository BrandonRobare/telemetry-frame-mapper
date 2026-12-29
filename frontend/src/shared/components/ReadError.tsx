import { useQueryClient } from '@tanstack/react-query'
import Button from './Button'

export default function ReadError() {
  const client = useQueryClient()

  function retry() {
    // A stopped server can break several reads together, including the session picker.
    void client.refetchQueries({ type: 'active', predicate: (q) => q.state.status === 'error' })
  }

  return (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-3 p-4 text-sm" style={{ color: 'var(--text)' }}>
      <span>Could not load this. Is the app running?</span>
      <Button variant="ghost" onClick={retry}>Try again</Button>
    </div>
  )
}
