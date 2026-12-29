import { useToast } from '../hooks/useToast'
import type { Toast } from '../hooks/useToast'
import { Icon } from './Icon'
import { Button } from './Button'

export function ToastStack() {
  const { toasts, dismissToast } = useToast()
  const list = (items: Toast[]) => items.map((t) => (
    <div
      key={t.id}
      className="px-4 py-2 flex items-center gap-3 text-sm"
      style={{
        background: 'var(--surface)',
        color: t.type === 'error' ? 'var(--danger)' : 'var(--text)',
        border: '1px solid var(--border-strong)',
        borderRadius: 'var(--radius-md)',
      }}
    >
      {t.type === 'error' && <Icon name="warn" />}
      <span style={{ flex: 1 }}>{t.message}</span>
      {t.action && (
        <Button variant="quiet" onClick={() => { t.action!.onClick(); dismissToast(t.id) }}>
          {t.action.label}
        </Button>
      )}
      <Button variant="quiet" onClick={() => dismissToast(t.id)} aria-label="Dismiss" className="fm-square">
        <Icon name="close" />
      </Button>
    </div>
  ))
  // Both regions stay mounted: a screen reader only announces changes to a region it already knows.
  return (
    <div data-theme="dark" className="fixed bottom-4 right-4 flex flex-col gap-2 z-50 overflow-y-auto overflow-x-hidden" style={{ maxWidth: 340, maxHeight: 'calc(100dvh - 2rem)' }}>
      <div role="alert" aria-atomic="false" aria-relevant="additions" className="flex flex-col gap-2">
        {list(toasts.filter((t) => t.type === 'error'))}
      </div>
      <div role="status" aria-atomic="false" aria-relevant="additions" className="flex flex-col gap-2">
        {list(toasts.filter((t) => t.type !== 'error'))}
      </div>
    </div>
  )
}
