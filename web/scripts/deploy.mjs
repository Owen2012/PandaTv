import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const webRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const configPath = resolve(webRoot, 'wrangler.jsonc')
const wrangler = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
const PLACEHOLDER = '"id": "00000000000000000000000000000000"'

let config = readFileSync(configPath, 'utf8')
if (config.includes(PLACEHOLDER)) {
  console.log('[deploy] Creating Cloudflare KV namespace for playlists...')
  let output
  try {
    output = execFileSync(wrangler, [
      'kv', 'namespace', 'create', 'panda-web-playlists', '--config', configPath,
    ], { cwd: webRoot, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (error.stdout) process.stderr.write(String(error.stdout))
    if (error.stderr) process.stderr.write(String(error.stderr))
    console.error('[deploy] Could not create KV namespace. Run "npx wrangler login" first, or set CLOUDFLARE_API_TOKEN.')
    process.exit(1)
  }
  const match = /[a-f0-9]{32}/i.exec(output)
  if (!match) {
    console.error(output)
    throw new Error('Could not read the new KV namespace id from wrangler output')
  }
  config = config.replace(PLACEHOLDER, `"id": "${match[0]}"`)
  writeFileSync(configPath, config)
  console.log('[deploy] Saved KV namespace id to wrangler.jsonc')
}

execFileSync(wrangler, ['deploy', '--config', configPath], {
  cwd: webRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
