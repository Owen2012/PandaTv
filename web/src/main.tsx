import '../../src/mobile/compat'
import '@fontsource-variable/inter'
import '@fontsource-variable/noto-sans-sc'
import '../../src/renderer/styles/index.css'
import '../../src/renderer/app.css'
import './styles.css'

declare function pandaBootFailed(): void

const bootPanel = document.querySelector('.web-boot')
let root: import('react-dom/client').Root | undefined
let failed = false

function showBootError() {
  if (failed) return
  failed = true
  root?.unmount()
  root = undefined
  const container = document.getElementById('root')
  if (!container || !bootPanel) return
  container.textContent = ''
  container.appendChild(bootPanel)
  pandaBootFailed()
}

async function boot() {
  document.documentElement.dataset.web = ''
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = (await import('resize-observer-polyfill')).default
  }
  const [{ StrictMode, createElement }, { createRoot }, { App }, { installWebBridge }] = await Promise.all([
    import('react'), import('react-dom/client'), import('../../src/renderer/App'), import('./bridge'),
  ])
  await installWebBridge()
  root = createRoot(document.getElementById('root')!, {
    onUncaughtError: () => { queueMicrotask(showBootError) },
  })
  root.render(createElement(StrictMode, null, createElement(App)))
}

void boot().catch(showBootError)
