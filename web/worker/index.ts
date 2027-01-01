import { apiHeaders, allowedPort } from '../../src/shared/custom-route-address'

interface KVNamespaceLike {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

export interface Env {
  ASSETS: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> }
  PLAYLISTS?: KVNamespaceLike
}

interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void
}

const MAX_ROUTE_BYTES = 2 * 1024 * 1024
const MAX_PROXY_BYTES = 12 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
const MAX_URL_LENGTH = 16384
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const PLAYLIST_TTL_SECONDS = 24 * 60 * 60

const DEFAULT_MEDIA_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const HEADER_NAME = /^[!#$%&'*+.^_`|~a-z0-9-]+$/
const BLOCKED_HEADER = /^(?:host|connection|content-length$|transfer-encoding$|proxy-|x-panda-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$)/
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|onion)$/i
const MP4_FALLBACK_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'image/jpeg', 'image/png'])

const memoryPlaylists = new Map<string, { text: string; expires: number }>()

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]!)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function encodeBase64Url(text: string): string {
  return bytesToBase64Url(new TextEncoder().encode(text))
}

function decodeBase64Url(input: string): string | null {
  if (!input) return ''
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '')
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return null
  }
}

function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host) return false
  if (LOCAL_SUFFIX.test(host)) return false
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const [a, b, c, d] = ipv4.slice(1).map(Number) as [number, number, number, number]
    if ([a, b, c, d].some(value => value > 255)) return false
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 198 && (b === 18 || b === 19)) return false
    return true
  }
  if (host.includes(':')) {
    // IPv6 literal: allow only global unicast prefixes; reject loopback, link-local,
    // unique-local, multicast and documentation ranges.
    if (!/^[23][0-9a-f]{0,3}:/.test(host) && !/^[0-9a-f]*:[0-9a-f:]*:[0-9a-f:]*/.test(host)) return false
    if (host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || /^ff/.test(host) || host.startsWith('2001:db8:')) return false
    return true
  }
  // Single-label hostnames resolve on private networks only.
  return host.includes('.')
}

function validatePublicUrl(raw: string): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) throw new Error('Invalid URL')
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('Invalid URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Invalid URL')
  if (url.username || url.password) throw new Error('Invalid URL')
  if (!isPublicHost(url.hostname)) throw new Error('Invalid URL')
  if (url.port && !allowedPort(Number(url.port))) throw new Error('Invalid URL')
  url.hash = ''
  return url
}

function safeHeader(name: string, value: string): boolean {
  const lower = name.toLowerCase()
  const limit = lower === 'cookie' || lower === 'authorization' ? 16384 : 4096
  return HEADER_NAME.test(lower) && !BLOCKED_HEADER.test(lower) &&
    value.length >= 1 && value.length <= limit && /^[\x20-\x7E]+$/.test(value)
}

function textResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  })
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, character =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}

interface FetchResult {
  response: Response
  url: string
}

async function fetchWithTimeout(
  rawUrl: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ response: Response; url: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(timeoutMs, 45000)))
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    const url = validatePublicUrl(rawUrl)
    const response = await fetch(url.href, { ...init, redirect: 'manual', signal: controller.signal })
    return { response, url: url.href }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

/** Follows redirects manually so every hop is validated against the public-network guard. */
async function fetchFollowing(
  rawUrl: string,
  init: RequestInit,
  options: { timeoutMs: number; followRedirects: boolean; signal?: AbortSignal; maxRedirects?: number },
): Promise<FetchResult> {
  let currentUrl = validatePublicUrl(rawUrl).href
  let method = (init.method ?? 'GET').toUpperCase()
  let body = init.body
  const headers = new Headers(init.headers)
  const maxRedirects = options.maxRedirects ?? 5
  for (let depth = 0; depth <= maxRedirects; depth++) {
    const { response } = await fetchWithTimeout(currentUrl, { ...init, method, body, headers }, options.timeoutMs, options.signal)
    if (!REDIRECTS.has(response.status)) return { response, url: currentUrl }
    const location = response.headers.get('location')
    if (!options.followRedirects) return { response, url: currentUrl }
    if (!location) return { response, url: currentUrl }
    await response.body?.cancel().catch(() => undefined)
    if (depth === maxRedirects) throw new Error('Too many redirects')
    const next = new URL(location, currentUrl)
    validatePublicUrl(next.href)
    currentUrl = next.href
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
      headers.delete('content-type')
      headers.delete('content-length')
    }
  }
  throw new Error('Too many redirects')
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') || '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Upstream response too large')
  }
  if (!response.body) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Upstream response too large')
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

async function handleProxyFetch(request: Request): Promise<Response> {
  let payload: Record<string, unknown>
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid JSON')
    payload = parsed as Record<string, unknown>
  } catch {
    return textResponse(400, 'Invalid JSON')
  }
  const rawUrl = typeof payload.url === 'string' ? payload.url : ''
  let target: URL
  try { target = validatePublicUrl(rawUrl) } catch { return textResponse(400, 'Invalid URL') }
  const method = typeof payload.method === 'string' ? payload.method.toUpperCase() : 'GET'
  if (method !== 'GET' && method !== 'POST') return textResponse(400, 'Invalid method')
  const timeoutMs = typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
    ? Math.max(1000, Math.min(Math.floor(payload.timeoutMs), 45000)) : 8500
  const followRedirects = payload.followRedirects !== false
  const publicOnly = payload.publicOnly === true
  const bodyText = typeof payload.body === 'string' ? payload.body : undefined
  if (publicOnly && bodyText !== undefined && new TextEncoder().encode(bodyText).byteLength > MAX_ROUTE_BYTES) {
    return textResponse(400, 'Request too large')
  }
  const headers = new Headers()
  let contentType: string | undefined
  const rawHeaders = payload.headers
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    let count = 0
    for (const [name, raw] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (count++ >= 128) break
      if (typeof raw !== 'string') continue
      if (publicOnly && !safeHeader(name, raw)) continue
      if (!publicOnly && !safeHeader(name, raw.slice(0, 8192))) continue
      const value = raw.length > 8192 ? raw.slice(0, 8192) : raw
      if (name.toLowerCase() === 'content-type') contentType = value
      headers.set(name, value)
    }
  }
  if (publicOnly && !headers.has('sec-fetch-mode')) headers.set('Sec-Fetch-Mode', 'cors')
  if (method === 'POST') headers.set('Content-Type', contentType ?? 'application/json; charset=utf-8')
  const maxBytes = publicOnly ? MAX_ROUTE_BYTES : MAX_PROXY_BYTES

  try {
    const { response, url } = await fetchFollowing(target.href, {
      method, headers, body: method === 'POST' ? bodyText ?? '' : undefined,
      // Media/metadata are read as bytes; let Workers handle transport compression.
      redirect: 'manual',
    }, { timeoutMs, followRedirects, signal: request.signal })
    const lowerHeaders: Record<string, string> = {}
    const setCookies: string[] = []
    response.headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (lower === 'set-cookie') { setCookies.push(value); return }
      lowerHeaders[lower] = value
    })
    if (setCookies.length) lowerHeaders['set-cookie'] = setCookies.join('; ')
    let bytes: Uint8Array
    try {
      bytes = await readLimited(response, maxBytes)
    } catch (error) {
      return textResponse(200, error instanceof Error ? error.message : 'Network request failed', {
        'Content-Type': 'application/octet-stream',
        'X-Upstream-Status': '0',
        'X-Upstream-Url': url,
        'Cache-Control': 'no-store',
      })
    }
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Upstream-Status': String(response.status),
        'X-Upstream-Url': url,
        'X-Upstream-Headers': asciiJson(lowerHeaders),
        'Cache-Control': 'no-store',
      },
    })
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'Network request failed'
    const timedOut = error instanceof Error && (error.name === 'AbortError' || /timeout|timed out/i.test(message))
    const safeMessage = timedOut ? 'Request timeout' : /Invalid URL|Too many redirects/.test(message) ? message : 'Network request failed'
    return textResponse(200, safeMessage, {
      'Content-Type': 'application/octet-stream',
      'X-Upstream-Status': '0',
      'X-Upstream-Url': target.href,
      'Cache-Control': 'no-store',
    })
  }
}

async function handleImage(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const raw = decodeBase64Url(url.searchParams.get('u') ?? '')
  if (raw === null) return textResponse(400, 'Invalid image URL')
  let target: URL
  try { target = validatePublicUrl(raw) } catch { return textResponse(400, 'Invalid image URL') }
  try {
    const { response } = await fetchFollowing(target.href, {
      headers: {
        Referer: 'https://movie.douban.com/',
        'User-Agent': IMAGE_UA,
        Accept: 'image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Encoding': 'identity',
      },
    }, { timeoutMs: 15000, followRedirects: true, signal: request.signal })
    const bytes = await readLimited(response, MAX_IMAGE_BYTES)
    if (response.status < 200 || response.status >= 400) return textResponse(502, 'Bad Gateway')
    if (request.method === 'HEAD') return new Response(null, { status: response.status, headers: { 'Content-Type': response.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } })
    return new Response(bytes as unknown as BodyInit, {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('content-type') || 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
      },
    })
  } catch {
    return textResponse(502, 'Bad Gateway')
  }
}

function parseRange(header: string | null, total: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match) return 'invalid'
  const first = match[1] ?? ''
  const last = match[2] ?? ''
  if (!first && !last) return 'invalid'
  if (!first) {
    const suffix = Number(last)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    if (!Number.isFinite(total)) return null
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }
  const start = Number(first)
  if (!Number.isSafeInteger(start) || start < 0) return 'invalid'
  let end: number
  if (last) {
    end = Number(last)
    if (!Number.isSafeInteger(end) || end < start) return 'invalid'
  } else {
    end = Number.isFinite(total) ? total - 1 : Number.MAX_SAFE_INTEGER
  }
  if (Number.isFinite(total) && total >= 0) end = Math.min(end, total - 1)
  if (Number.isFinite(total) && start >= total) return 'invalid'
  return { start, end }
}

function sliceStream(body: ReadableStream<Uint8Array>, start: number, end: number | undefined): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let offset = 0
  let finished = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) { finished = true; controller.close(); return }
          if (!value || !value.byteLength) continue
          const chunkStart = offset
          const chunkEnd = offset + value.byteLength
          offset = chunkEnd
          if (chunkEnd <= start) continue
          const from = Math.max(0, start - chunkStart)
          const to = end === undefined ? value.byteLength : Math.min(value.byteLength, end - chunkStart + 1)
          if (to <= from) {
            if (end !== undefined && chunkStart > end) { finished = true; await reader.cancel().catch(() => undefined); controller.close(); return }
            continue
          }
          controller.enqueue(value.subarray(from, to))
          if (end !== undefined && chunkEnd > end) {
            finished = true
            await reader.cancel().catch(() => undefined)
            controller.close()
            return
          }
          return
        }
      } catch (error) {
        finished = true
        controller.error(error)
      }
    },
    cancel() {
      if (!finished) return reader.cancel()
    },
  })
}

function rewriteLive(body: string, base: URL, prefix: string): string {
  const text = body.replace(/^\uFEFF/, '').trimStart()
  if (!text.startsWith('#EXTM3U')) throw new Error('Not HLS')
  let variant = false
  let remaining = 8 * 1024 * 1024
  const uriPattern = /URI="([^"]+)"/g
  const wrap = (raw: string, manifest: boolean): string => {
    const resolved = new URL(raw, base)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') throw new Error('Invalid HLS reference')
    const encoded = encodeBase64Url(resolved.href)
    remaining -= prefix.length + encoded.length + 16
    if (remaining < 0) throw new Error('Live manifest too large')
    return prefix + (manifest ? '&live=1' : '') + '&u=' + encoded
  }
  return text.split(/\r?\n/).map(rawLine => {
    const line = rawLine.trim()
    if (!line) return ''
    if (!line.startsWith('#')) {
      const wrapped = wrap(line, variant)
      variant = false
      return wrapped
    }
    if (!line.startsWith('#EXT')) return ''
    if (line.startsWith('#EXT-X-STREAM-INF:')) variant = true
    const manifest = line.startsWith('#EXT-X-MEDIA:') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF:') ||
      line.startsWith('#EXT-X-RENDITION-REPORT:')
    return line.replace(uriPattern, (_whole, uri: string) => `URI="${wrap(uri, manifest)}"`)
  }).join('\n')
}

function liveReloadUrl(target: URL, query: URLSearchParams): URL {
  const numeric = (name: string) => {
    const value = query.get(name)
    return value && /^\d{1,20}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn ? value : undefined
  }
  const msn = numeric('_HLS_msn')
  const part = numeric('_HLS_part')
  const skipValue = query.get('_HLS_skip')
  const skip = skipValue === 'YES' || skipValue === 'v2' ? skipValue : undefined
  if (!msn && !skip) return target
  const next = new URL(target.href)
  next.searchParams.delete('_HLS_msn')
  next.searchParams.delete('_HLS_part')
  next.searchParams.delete('_HLS_skip')
  if (msn) {
    next.searchParams.set('_HLS_msn', msn)
    if (part) next.searchParams.set('_HLS_part', part)
  }
  if (skip) next.searchParams.set('_HLS_skip', skip)
  return next
}

async function handleSegment(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const query = url.searchParams
  const raw = decodeBase64Url(query.get('u') ?? '')
  if (raw === null || !raw) return textResponse(400, 'Invalid segment URL')
  let mediaUrl: URL
  try { mediaUrl = validatePublicUrl(raw) } catch { return textResponse(400, 'Invalid segment URL') }
  const live = query.get('public') === '1' && query.get('live') === '1'
  const publicOnly = query.get('public') === '1'
  const mp4 = !live && query.get('format') === 'mp4'
  const headers = new Headers()
  headers.set('User-Agent', DEFAULT_MEDIA_UA)
  const referer = decodeBase64Url(query.get('r') ?? '')
  if (referer && /^[\x20-\x7E]{1,4096}$/.test(referer)) headers.set('Referer', referer)
  if (publicOnly) {
    const agent = decodeBase64Url(query.get('a') ?? '')
    if (agent && /^[\x20-\x7E]{1,1024}$/.test(agent)) headers.set('User-Agent', agent)
    const accept = decodeBase64Url(query.get('accept') ?? '')
    if (accept && /^[\x20-\x7E]{1,1024}$/.test(accept)) headers.set('Accept', accept)
  }
  const customEncoded = decodeBase64Url(query.get('h') ?? '')
  if (customEncoded) {
    try {
      const custom = apiHeaders(JSON.parse(customEncoded))
      for (const [name, value] of Object.entries(custom)) headers.set(name, value)
    } catch { /* Ignore malformed header metadata. */ }
  }
  if (live) {
    const upstreamUrl = liveReloadUrl(mediaUrl, query)
    try {
      const { response, url: finalUrl } = await fetchFollowing(upstreamUrl.href, {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: { ...Object.fromEntries(headers.entries()), 'Accept-Encoding': 'identity' },
      }, { timeoutMs: 20000, followRedirects: true, signal: request.signal, maxRedirects: 5 })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return textResponse(502, 'Bad Gateway')
      }
      const bytes = await readLimited(response, MAX_ROUTE_BYTES)
      const text = new TextDecoder('utf-8').decode(bytes)
      const suffixKeys = ['a', 'r', 'accept', 'h']
      let suffix = ''
      for (const key of suffixKeys) {
        const value = query.get(key)
        if (value && /^[a-zA-Z0-9_-]{1,8000}$/.test(value)) suffix += `&${key}=${value}`
      }
      const prefix = `${url.origin}/__panda/seg?public=1${suffix}`
      const rewritten = rewriteLive(text, new URL(finalUrl), prefix)
      const output = new TextEncoder().encode(rewritten)
      const responseHeaders = {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(output.byteLength),
      }
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers: responseHeaders })
      return new Response(output, { status: 200, headers: responseHeaders })
    } catch {
      return textResponse(502, 'Bad Gateway')
    }
  }

  const incomingRange = request.headers.get('range')
  if (incomingRange) headers.set('Range', incomingRange)
  if (mp4 || incomingRange) headers.set('Accept-Encoding', 'identity')
  const probe = mp4 && request.method === 'HEAD' && !incomingRange
  if (probe) headers.set('Range', 'bytes=0-0')

  let upstream: Response
  let finalUrl: string
  try {
    const result = await fetchFollowing(mediaUrl.href, {
      method: probe ? 'GET' : request.method,
      headers,
    }, { timeoutMs: 30000, followRedirects: true, signal: request.signal, maxRedirects: 5 })
    upstream = result.response
    finalUrl = result.url
  } catch {
    return textResponse(502, 'Bad Gateway')
  }
  void finalUrl
  if (publicOnly && upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined)
    return textResponse(502, 'Bad Gateway')
  }
  const contentType = upstream.headers.get('content-type') || ''
  const encoding = upstream.headers.get('content-encoding')
  const identity = !encoding || encoding.toLowerCase() === 'identity'

  // Slice locally when the upstream ignores an explicit byte range.
  let status = upstream.status
  let body: ReadableStream<Uint8Array> | null = upstream.body
  let contentRange = upstream.headers.get('content-range')
  let contentLength = upstream.headers.get('content-length')
  if (!mp4 && incomingRange && upstream.status === 200 && identity) {
    const total = Number(contentLength || '')
    const range = parseRange(incomingRange, Number.isFinite(total) ? total : Number.NaN)
    if (range === 'invalid') {
      await body?.cancel().catch(() => undefined)
      return new Response(null, { status: 416, headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${Number.isFinite(total) ? total : '*'}`, 'Cache-Control': 'no-store' } })
    }
    if (range) {
      status = 206
      contentRange = `bytes ${range.start}-${range.end === undefined ? '' : range.end}/${Number.isFinite(total) ? total : '*'}`
      const length = range.end === undefined ? undefined : range.end - range.start + 1
      if (body) body = sliceStream(body, range.start, range.end)
      contentLength = length !== undefined ? String(length) : null
    }
  }
  if (probe) {
    const part = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange || '')
    const total = part && part[3] !== '*' ? part[3] : contentLength
    await body?.cancel().catch(() => undefined)
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': total || undefined,
        'Content-Range': part ? `bytes 0-0/${part[3]}` : undefined,
        'Cache-Control': 'no-store',
      } as Record<string, string>,
    })
  }
  const type = contentType.split(';')[0].trim().toLowerCase()
  const mediaType = mp4 && (status === 200 || status === 206) && MP4_FALLBACK_TYPES.has(type)
    ? 'video/mp4'
    : (contentType || 'video/mp2t')
  const headersOut = new Headers()
  headersOut.set('Content-Type', mediaType)
  headersOut.set('Accept-Ranges', 'bytes')
  headersOut.set('Cache-Control', 'no-store')
  if (contentRange && (status === 206 || status === 416)) headersOut.set('Content-Range', contentRange)
  if (contentLength && !upstream.headers.get('content-encoding')) headersOut.set('Content-Length', contentLength)
  if (request.method === 'HEAD') {
    await body?.cancel().catch(() => undefined)
    return new Response(null, { status, headers: headersOut })
  }
  if (!body) return new Response(null, { status, headers: headersOut })
  return new Response(body as unknown as BodyInit, { status, headers: headersOut })
}

async function handleRegisterPlaylist(request: Request, env: Env): Promise<Response> {
  const text = await request.text()
  if (!text) return textResponse(400, 'Empty playlist')
  if (new TextEncoder().encode(text).byteLength > MAX_PLAYLIST_BYTES) return textResponse(413, 'Playlist too large')
  const id = crypto.randomUUID().toLowerCase()
  if (env.PLAYLISTS) {
    await env.PLAYLISTS.put(`playlist:${id}`, text, { expirationTtl: PLAYLIST_TTL_SECONDS })
  } else {
    const now = Date.now()
    for (const [key, entry] of memoryPlaylists) if (entry.expires <= now) memoryPlaylists.delete(key)
    if (memoryPlaylists.size >= 64) memoryPlaylists.delete(memoryPlaylists.keys().next().value as string)
    memoryPlaylists.set(id, { text, expires: now + PLAYLIST_TTL_SECONDS * 1000 })
  }
  return jsonResponse({ id })
}

async function handleGetPlaylist(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const tail = url.pathname.slice('/__panda/playlist/'.length)
  const last = tail.split('/').pop() ?? ''
  const id = decodeURIComponent(last).replace(/\.m3u8$/i, '')
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return textResponse(404, 'Not Found')
  let text: string | null | undefined
  if (env.PLAYLISTS) {
    text = await env.PLAYLISTS.get(`playlist:${id}`)
  } else {
    const entry = memoryPlaylists.get(id)
    text = entry && entry.expires > Date.now() ? entry.text : null
    if (entry && entry.expires <= Date.now()) memoryPlaylists.delete(id)
  }
  if (text === null || text === undefined) return textResponse(404, 'Not Found')
  const headers = {
    'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
  return new Response(text, { status: 200, headers })
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContextLike): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    if (!path.startsWith('/__panda/')) return env.ASSETS.fetch(request)
    try {
      if (path === '/__panda/fetch' && request.method === 'POST') return await handleProxyFetch(request)
      if (path === '/__panda/img' && (request.method === 'GET' || request.method === 'HEAD')) return await handleImage(request)
      if (path === '/__panda/seg' && (request.method === 'GET' || request.method === 'HEAD')) return await handleSegment(request)
      if (path === '/__panda/playlist' && request.method === 'POST') return await handleRegisterPlaylist(request, env)
      if (path.startsWith('/__panda/playlist/') && (request.method === 'GET' || request.method === 'HEAD')) return await handleGetPlaylist(request, env)
      if (path.startsWith('/__panda/spider/')) return jsonResponse({ error: '网页版不支持 Android 专用 TVBox 插件' }, 501)
      if (path === '/__panda/config.json') {
        return jsonResponse({ token: '', platform: 'win32', version: 'web', arch: 'web' })
      }
      return textResponse(404, 'Not Found')
    } catch (error) {
      if (path === '/__panda/fetch') {
        return textResponse(200, error instanceof Error ? error.message : 'Network request failed', {
          'Content-Type': 'application/octet-stream',
          'X-Upstream-Status': '0',
          'Cache-Control': 'no-store',
        })
      }
      return textResponse(502, 'Bad Gateway')
    }
  },
}
