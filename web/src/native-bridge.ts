import type { MobilePlatform } from '../../src/shared/api'
import { extra } from '../../src/copy.extra'
import { MAX_ROUTE_BYTES } from '../../src/shared/custom-route-constants'
import { toBase64Url } from '../../src/shared/hash'
import { apiHeaders } from '../../src/shared/custom-route-address'
import { nativeMediaUrl } from '../../src/shared/tvbox-service'

export interface NativeHostConfig {
  token: string
  platform: MobilePlatform
  version: string
  arch: string
  origin: string
  fixturePort?: number
  tablet?: boolean
  ipaTransfer?: boolean
  rotatePlayerInPage?: boolean
  animatePlayerRotation?: boolean
}

function webConfig(): NativeHostConfig {
  return {
    token: '',
    // The shared renderer selects the Windows desktop layout for non-mobile platforms.
    platform: 'win32' as unknown as MobilePlatform,
    version: typeof __WEB_VERSION__ === 'string' ? __WEB_VERSION__ : '1.0.0',
    arch: 'web',
    origin: typeof window !== 'undefined' ? window.location.origin : '',
  }
}

let cachedConfig: NativeHostConfig | null = null

export async function loadNativeConfig(): Promise<NativeHostConfig> {
  return cachedConfig ??= webConfig()
}

export function getNativeConfigSync(): NativeHostConfig {
  return cachedConfig ??= webConfig()
}

export interface ProxyFetchOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  followRedirects?: boolean
  binary?: boolean
  decompress?: 'auto' | 'br' | 'none'
  publicOnly?: boolean
  signal?: AbortSignal
}

export interface ProxyFetchResult {
  status: number
  url: string
  headers: Record<string, string>
  bytes: Uint8Array
  text: string
}

const utf8Decoder = new TextDecoder('utf-8')

function endpoint(path: string): string {
  const origin = getNativeConfigSync().origin || (typeof window !== 'undefined' ? window.location.origin : '')
  return origin + path
}

export async function proxyFetch(url: string, options: ProxyFetchOptions = {}): Promise<ProxyFetchResult> {
  let res: Response
  try {
    res = await fetch(endpoint('/__panda/fetch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
        body: options.body,
        timeoutMs: options.timeoutMs ?? 8500,
        followRedirects: options.followRedirects !== false,
        decompress: options.decompress ?? 'auto',
        ...(options.publicOnly ? { publicOnly: true } : {}),
      }),
      signal: options.signal,
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw new Error(extra.networkError)
  }

  if (!res.ok) throw new Error(`Proxy rejected request (${res.status})`)
  const upstreamStatus = Number(res.headers.get('x-upstream-status') || res.status)
  const upstreamUrl = res.headers.get('x-upstream-url') || url
  const headers: Record<string, string> = {}
  const rawHeaders = res.headers.get('x-upstream-headers')
  if (rawHeaders) {
    try {
      const parsed = JSON.parse(rawHeaders) as Record<string, string>
      for (const [key, value] of Object.entries(parsed)) headers[key.toLowerCase()] = String(value)
    } catch {
      /* Ignore malformed upstream header metadata. */
    }
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (options.publicOnly && bytes.byteLength > MAX_ROUTE_BYTES) throw new Error('Upstream response too large')
  if (upstreamStatus === 0) {
    const errText = utf8Decoder.decode(bytes).trim() || 'Network request failed'
    if (/timeout|timed out/i.test(errText)) throw new Error('请求超时')
    if (/too large/i.test(errText)) throw new Error(extra.unavailable)
    throw new Error('网络请求失败')
  }
  const text = options.binary ? '' : utf8Decoder.decode(bytes).replace(/^\uFEFF/, '')
  return { status: upstreamStatus, url: upstreamUrl, headers, bytes, text }
}

export function proxyImageUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('/')) return rawUrl
  if (!/^https?:\/\//i.test(rawUrl)) return rawUrl
  return endpoint(`/__panda/img?u=${encodeURIComponent(toBase64Url(rawUrl))}`)
}

export function createMediaProxy(
  referer: string, customHeaders: Record<string, string>, nativeBase?: string, format?: 'mp4' | 'hls' | 'live-hls',
) {
  const r = referer ? `&r=${encodeURIComponent(toBase64Url(referer))}` : ''
  const headers = apiHeaders(customHeaders)
  const agent = headers['user-agent']
  const userAgent = agent ? `&a=${encodeURIComponent(toBase64Url(agent))}` : ''
  const accept = headers.accept ? `&accept=${encodeURIComponent(toBase64Url(headers.accept))}` : ''
  const h = Object.keys(headers).length ? `&h=${encodeURIComponent(toBase64Url(JSON.stringify(headers)))}` : ''
  const mediaFormat = format === 'live-hls' ? '&live=1' : format === 'mp4' ? '&format=mp4' : ''
  const suffix = r + '&public=1' + userAgent + accept + h + mediaFormat
  return (rawUrl: string) => {
    const url = nativeBase ? nativeMediaUrl(rawUrl, nativeBase).href : rawUrl
    return `${endpoint('/__panda/seg')}?u=${encodeURIComponent(toBase64Url(url))}${suffix}`
  }
}

export async function registerPlaylist(m3u8Text: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(endpoint('/__panda/playlist'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' },
    body: m3u8Text,
    signal,
  })
  if (!res.ok) throw new Error(`Playlist registration failed (${res.status})`)
  const data = (await res.json()) as { id: string }
  return endpoint(`/__panda/playlist/${encodeURIComponent(data.id)}.m3u8`)
}

export async function storageRead(key: string): Promise<string | null> {
  try {
    return window.localStorage.getItem(`panda:${key}`)
  } catch {
    return null
  }
}

export async function storageWrite(key: string, value: string): Promise<void> {
  window.localStorage.setItem(`panda:${key}`, value)
}

export async function nativeAction(name: 'fullscreen' | 'open-url', payload: Record<string, unknown>): Promise<void> {
  if (name === 'open-url' && typeof payload.url === 'string') {
    window.open(payload.url, '_blank', 'noopener,noreferrer')
    return
  }
  if (name === 'fullscreen') {
    const enabled = payload.enabled === true
    try {
      if (enabled) {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen?.()
      } else if (document.fullscreenElement) {
        await document.exitFullscreen?.()
      }
    } catch {
      /* Browsers require a user gesture for fullscreen; in-page layout still works. */
    }
  }
}
