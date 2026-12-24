import { AnimatePresence, motion } from 'framer-motion'
import { useToast } from '../hooks/useToast'
import type { Toast, ToastType } from '../hooks/useToast'
import { easeOut } from '../motion'

const styleByType: Record<ToastType, { bg: string; color: string; bar: string }> = {
  success: { bg: 'linear-gradient(var(--success-soft), var(--success-soft)), var(--surface)', color: 'var(--success)', bar: 'var(--sage)' },
  error: { bg: 'linear-gradient(var(--danger-soft), var(--danger-soft)), var(--surface)', color: 'var(--danger)', bar: 'var(--danger-accent)' },
  info: { bg: 'var(--surface)', color: 'var(--text)', bar: 'var(--accent)' },
}

export function ToastStack() {
  const { toasts, dismissToast } = useToast()
  const list = (items: Toast[]) => (
    <AnimatePresence initial={false}>
      {items.map((t) => {
        const s = styleByType[t.type]
        return (
          <motion.div
            key={t.id}
            layout
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ duration: 0.18, ease: easeOut }}
            className="px-4 py-2 flex items-center gap-3 text-sm"
            style={{
              background: s.bg,
              color: s.color,
              borderTop: '1px solid var(--border)',
              borderRight: '1px solid var(--border)',
              borderBottom: '1px solid var(--border)',
              borderLeft: `3px solid ${s.bar}`,
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-1)',
            }}
          >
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
              ✕
            </button>
          </motion.div>
        )
      })}
    </AnimatePresence>
  )
  // Both regions stay mounted: a screen reader only announces changes to a region it already knows.
  return (
    <div className="fixed bottom-4 right-4 flex flex-col gap-2 z-50 overflow-y-auto overflow-x-hidden" style={{ maxWidth: 340, maxHeight: 'calc(100dvh - 2rem)' }}>
      <div role="alert" aria-atomic="false" aria-relevant="additions" className="flex flex-col gap-2">
        {list(toasts.filter((t) => t.type === 'error'))}
      </div>
      <div role="status" aria-atomic="false" aria-relevant="additions" className="flex flex-col gap-2">
        {list(toasts.filter((t) => t.type !== 'error'))}
      </div>
    </div>
  )
}
