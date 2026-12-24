import { create } from 'zustand'
import { createId } from '../id'

export type ToastType = 'success' | 'error' | 'info'
export interface ToastAction { label: string; onClick: () => void }
export interface Toast { id: string; message: string; type: ToastType; action?: ToastAction }

interface ToastState {
  toasts: Toast[]
  addToast: (message: string, type?: ToastType, action?: ToastAction) => void
  dismissToast: (id: string) => void
}

export const useToast = create<ToastState>((set) => ({
  toasts: [],
  addToast: (message, type = 'info', action) => {
    const id = createId('toast')
    set((s) => ({
      toasts: [
        // Errors stay until dismissed, so a repeat replaces the earlier copy.
        ...s.toasts.filter((t) => type !== 'error' || t.type !== 'error' || t.message !== message),
        { id, message, type, action },
      ],
    }))
    if (type === 'error') return
    // Actioned toasts (e.g. Undo) linger a little longer so they can be clicked.
    setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), action ? 6000 : 4000)
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}))
