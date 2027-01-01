import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { DRPY_FACTORY } from '../src/shared/drpy-runtime'
import licenseInventory from '../resources/dependency-licenses.json'

const rootDir = resolve(__dirname, '..')
const webRoot = resolve(__dirname)
const outDir = resolve(webRoot, 'dist')
const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8')) as { version: string }

// Only the repository rule is compiled. No uploaded or downloaded code enters the worker.
function bundledIkan(): Plugin {
  const id = 'virtual:panda-ikan'
  return {
    name: 'panda-bundled-ikan',
    resolveId(name) { if (name === id) return '\0' + id },
    load(name) {
      if (name !== '\0' + id) return
      const path = resolve(rootDir, 'resources/drpy/ikanpp.js')
      this.addWatchFile(path)
      const rule = readFileSync(path, 'utf8')
      return `export default function createIkan({ req, joinUrl, pdfa, pdfh, pd }) {
        ${DRPY_FACTORY}
        ${rule}
        return createSpider(rule)
      }`
    },
  }
}

const BUNDLED_RESOURCES = [
  'play-sources.json',
  'rule-calibration.json',
  'search-initials.json',
  'search-titles.tsv',
]

function copyWebResources(): Plugin {
  return {
    name: 'panda-copy-web-resources',
    closeBundle() {
      const target = resolve(outDir, 'resources')
      mkdirSync(target, { recursive: true })
      for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
        copyFileSync(resolve(rootDir, file), resolve(target, file))
      }
      cpSync(resolve(rootDir, 'resources/licenses'), resolve(target, 'licenses'), { recursive: true })
      writeFileSync(resolve(target, 'dependency-licenses.json'), JSON.stringify(licenseInventory, null, 2))
      for (const file of [
        ...BUNDLED_RESOURCES, 'third-party-sources.txt', 'LICENSE-lucide.txt', 'LICENSE-pinyin-pro.txt',
      ]) {
        copyFileSync(resolve(rootDir, 'resources', file), resolve(target, file))
      }
    },
  }
}

export default defineConfig({
  root: webRoot,
  base: '/',
  plugins: [react(), bundledIkan(), copyWebResources()],
  define: {
    __WEB_VERSION__: JSON.stringify(pkg.version),
  },
  worker: { plugins: () => [bundledIkan()] },
  resolve: {
    alias: [
      {
        find: /.*\/main\/danmu\/http(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /.*\/main\/danmu\/codec(?:\.ts)?$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\.\/http$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-http.ts'),
      },
      {
        find: /^\.\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\/codec$/,
        replacement: resolve(rootDir, 'src/mobile/danmu-codec.ts'),
      },
      {
        find: /^\.\/native-bridge$/,
        replacement: resolve(webRoot, 'src/native-bridge.ts'),
      },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      '/__panda': 'http://127.0.0.1:8787',
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    assetsInlineLimit: 0,
    minify: 'esbuild',
    rollupOptions: {
      output: {
        assetFileNames: 'assets/[name]-[hash][extname]',
        chunkFileNames: 'assets/[name]-[hash].js',
        entryFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
})
