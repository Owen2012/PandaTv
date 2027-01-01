import type { PandaBridge, WindowState } from '../../src/shared/api'

type FullscreenRequest = { enabled: boolean; locked?: boolean }

/**
 * Browser implementation of the desktop window controls. The app keeps the
 * Windows title bar layout; minimize/close are inert because the browser owns
 * the real window, while maximize/fullscreen toggles browser Fullscreen API.
 */
export function createWebWindow(): PandaBridge['window'] {
  const listeners = new Set<(state: WindowState) => void>()
  let state: WindowState = { maximized: false, fullscreen: false, fullscreenLocked: false }
  let pending: Promise<void> = Promise.resolve()

  const emit = () => {
    for (const listener of listeners) listener({ ...state })
  }

  const applyFullscreen = async (enabled: boolean): Promise<void> => {
    try {
      if (enabled) {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.()
      } else if (document.fullscreenElement) {
        await document.exitFullscreen?.()
      }
    } catch {
      /* Fullscreen is a best-effort enhancement; the in-page fullscreen layout still applies. */
    }
  }

  const change = (fullscreen: boolean, fullscreenLocked: boolean): Promise<void> => {
    state = { maximized: fullscreen, fullscreen, fullscreenLocked }
    emit()
    pending = pending.catch(() => {}).then(() => applyFullscreen(fullscreen))
    return pending
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('fullscreenchange', () => {
      const active = Boolean(document.fullscreenElement)
      if (active === state.fullscreen) return
      state = { maximized: active, fullscreen: active, fullscreenLocked: active ? state.fullscreenLocked : false }
      emit()
    })
  }

  return {
    minimize: async () => {},
    maximize: async () => {
      await change(!state.fullscreen, false)
    },
    close: async () => {
      try { window.close() } catch { /* Browser may refuse closing a tab it did not open. */ }
    },
    fullscreen: enabled => (state.fullscreen === enabled ? pending : change(enabled, false)),
    setFullscreenLocked: locked => {
      if (!state.fullscreen) return pending
      state = { ...state, fullscreenLocked: locked }
      emit()
      return pending
    },
    getState: async () => ({ ...state }),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
