import { AnimatePresence, motion } from 'framer-motion'
import { useToast } from '../hooks/useToast'
import type { Toast } from '../hooks/useToast'
import { easeOut } from '../motion'
import { Icon } from './Icon'

export function ToastStack() {
  const { toasts, dismissToast } = useToast()
  const list = (items: Toast[]) => (
    <AnimatePresence initial={false}>
      {items.map((t) => (
          <motion.div
            key={t.id}
            layout
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ duration: 0.18, ease: easeOut }}
            className="px-4 py-2 flex items-center gap-3 text-sm"
            style={{
              background: 'var(--surface)',
              color: t.type === 'error' ? 'var(--danger)' : 'var(--text)',
              border: '1px solid var(--border-strong)',
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-1)',
            }}
          >
            {t.type === 'error' && <Icon name="warn" />}
            <span style={{ flex: 1 }}>{t.message}</span>
            {t.action && (
              <button
                onClick={() => { t.action!.onClick(); dismissToast(t.id) }}
                className="shrink-0 cursor-pointer border-none bg-transparent"
                style={{ color: 'inherit', fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: 2, fontFamily: 'var(--font-display)' }}
              >
                {t.action.label}
              </button>
            )}
            <button
              onClick={() => dismissToast(t.id)}
              className="shrink-0 opacity-60 hover:opacity-100 cursor-pointer border-none bg-transparent"
              style={{ color: 'inherit' }}
              aria-label="Dismiss"
            >
              <Icon name="close" />
            </button>
          </motion.div>
      ))}
    </AnimatePresence>
  )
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
