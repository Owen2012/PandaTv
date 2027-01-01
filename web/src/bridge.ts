import type { AppNotice, PandaBridge, SearchResults, UpdateDownloadProgress, UpdateResult } from '../../src/shared/api'
import { extra } from '../../src/copy.extra'
import type { CustomRoutes } from '../../src/shared/custom-routes'
import { CustomRoutes as CustomRoutesImpl } from '../../src/shared/custom-routes'
import type { DrpyRoutes } from '../../src/shared/drpy-routes'
import { CombinedPlaybackRoutes } from '../../src/shared/playback-routes'
import { MobileDoubanService } from '../../src/mobile/douban'
import { readRoute } from '../../src/mobile/custom-routes'
import { mobileDrpyRoutes } from '../../src/mobile/drpy-routes'
import { mobileLive } from '../../src/mobile/live'
import { mobileSpiders } from '../../src/mobile/tvbox-runtime'
import type { MobilePlaybackService } from '../../src/mobile/playback'
import { mobileUserStore } from '../../src/mobile/user-store'
import type { FindCredits } from '../../src/main/data/filmography'
import { restoreFavoriteListings } from '../../src/shared/user-state'
import { playbackMetrics } from '../../src/shared/playback-metrics'
import { releaseNotes } from '../../src/shared/update-manifest'
import { loadNativeConfig, proxyFetch, storageRead, storageWrite } from './native-bridge'
import { createWebWindow } from './window'

const RELEASES_PAGE = 'https://github.com/7788dev/PandaTv/releases/latest'
const RELEASES_API = 'https://api.github.com/repos/7788dev/PandaTv/releases/latest'
const WEB_VERSION = typeof __WEB_VERSION__ === 'string' ? __WEB_VERSION__ : '1.0.0'

function compareVersions(a: string, b: string): number {
  const left = a.replace(/^v/i, '').split('.').map(value => Number.parseInt(value, 10) || 0)
  const right = b.replace(/^v/i, '').split('.').map(value => Number.parseInt(value, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function createWebRoutes(): CustomRoutes {
  const key = 'custom-routes'
  const spiders = mobileSpiders()
  return new CustomRoutesImpl(
    { read: () => storageRead(key), write: value => storageWrite(key, value) },
    readRoute,
    spiders,
    { jarUnsupportedMessage: '此站点使用 TVBox JAR 插件，网页版暂不支持' },
  )
}

function createWebUpdater() {
  let pending: { version: string; url: string; notes?: string } | undefined
  const progressListeners = new Set<(progress: UpdateDownloadProgress) => void>()
  const checkUpdate = async (): Promise<UpdateResult> => {
    pending = undefined
    let text = ''
    try {
      const response = await proxyFetch(RELEASES_API, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `PandaWeb/${WEB_VERSION}` },
        timeoutMs: 8500,
      })
      if (response.status < 200 || response.status >= 300) throw new Error('HTTP ' + response.status)
      text = response.text
    } catch {
      throw new Error(extra.updateFailed)
    }
    let latest: { tag_name?: unknown; html_url?: unknown; body?: unknown } | undefined
    try {
      latest = JSON.parse(text) as typeof latest
    } catch {
      throw new Error(extra.updateFailed)
    }
    const tag = typeof latest?.tag_name === 'string' ? latest.tag_name : ''
    if (!/^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(tag)) return { status: 'unpublished' }
    const version = tag.replace(/^v/i, '')
    if (compareVersions(version, WEB_VERSION) > 0) {
      const releaseUrl = typeof latest?.html_url === 'string' && latest.html_url.startsWith(RELEASES_PAGE)
        ? latest.html_url : `${RELEASES_PAGE}/tag/${tag}`
      pending = { version, url: releaseUrl, notes: releaseNotes(latest?.body) }
      return {
        status: 'available', version, canOpenReleases: true, canDownload: true,
        notes: pending.notes, url: releaseUrl, external: true,
      }
    }
    return { status: 'current', version: WEB_VERSION, canOpenReleases: true }
  }
  const openUrl = (url: string) => {
    try { window.open(url, '_blank', 'noopener,noreferrer') } catch { /* popup blocked */ }
  }
  return {
    checkUpdate,
    downloadUpdate: async (_route?: number) => {
      if (!pending) throw new Error(extra.updateDownloadFailed)
      openUrl(pending.url)
      return false
    },
    stopUpdate: async (_discard: boolean) => {},
    installUpdate: async () => {
      if (pending) openUrl(pending.url)
    },
    openReleases: async () => { openUrl(RELEASES_PAGE) },
    onUpdateProgress: (listener: (progress: UpdateDownloadProgress) => void) => {
      progressListeners.add(listener)
      return () => { progressListeners.delete(listener) }
    },
  }
}

export async function installWebBridge(): Promise<PandaBridge> {
  await loadNativeConfig()
  const { user, listing } = mobileUserStore()
  const findCredits: FindCredits = (query, signal) => withPlayback(playback => playback.findCredits(query, signal))
  const douban = new MobileDoubanService(listing, findCredits)
  void restoreFavoriteListings(user, id => douban.cachedListing(id)).catch(() => console.info('[metadata] Could not restore favorites'))

  let routesFlight: Promise<CustomRoutes> | undefined
  let drpyFlight: Promise<DrpyRoutes> | undefined
  let playbackFlight: Promise<MobilePlaybackService> | undefined
  const catalogueListeners = new Set<(id: string) => void>()
  const getRoutes = () => routesFlight ??= Promise.resolve().then(createWebRoutes).catch(error => {
    routesFlight = undefined
    throw error
  })
  const getDrpy = () => drpyFlight ??= Promise.resolve().then(mobileDrpyRoutes).catch(error => {
    drpyFlight = undefined
    throw error
  })
  const getPlayback = () => playbackFlight ??= Promise.all([import('../../src/mobile/playback'), getRoutes(), getDrpy()])
    .then(([{ MobilePlaybackService }, routes, drpy]) => {
      const playback = new MobilePlaybackService(douban, new CombinedPlaybackRoutes(routes, drpy), routes.spiders)
      playback.onCatalogueUpdate(id => { for (const listener of catalogueListeners) listener(id) })
      return playback
    }).catch(error => {
      playbackFlight = undefined
      throw error
    })
  const withRoutes = <T>(call: (routes: CustomRoutes) => Promise<T>) => getRoutes().then(call)
  const withDrpy = <T>(call: (drpy: DrpyRoutes) => Promise<T>) => getDrpy().then(call)
  const withPlayback = <T>(call: (playback: MobilePlaybackService) => Promise<T>) => getPlayback().then(call)
  const searchResults = (q: string, preview?: (results: SearchResults) => void) => douban.searchResults(q, false, findCredits, preview)

  let danmu: Promise<InstanceType<typeof import('../../src/main/danmu/service').DanmuService>> | undefined
  const danmuStarts = new Map<string, AbortController>()

  const noticeListeners = new Set<(notice: AppNotice) => void>()
  const beforeCloseListeners = new Set<() => void | Promise<void>>()
  beforeCloseListeners.add(async () => { await (await playbackFlight)?.flush() })

  const flushBeforeClose = () => {
    for (const listener of beforeCloseListeners) {
      try { void Promise.resolve(listener()).catch(() => {}) } catch { /* ignore */ }
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushBeforeClose()
    })
  }
  if (typeof window !== 'undefined') window.addEventListener('pagehide', flushBeforeClose)

  const updater = createWebUpdater()
  const bridge: PandaBridge = {
    live: {
      get: () => mobileLive.get(),
      input: id => mobileLive.input(id),
      change: action => mobileLive.change(action),
      tune: (source, channel, line, start) => mobileLive.tune(source, channel, line, start),
    },
    routes: {
      get: () => withRoutes(routes => routes.get()),
      config: id => withRoutes(routes => routes.config(id)),
      builtInSources: () => withPlayback(playback => playback.builtInSources()),
      add: (name, input) => withRoutes(routes => routes.add(name, input)),
      edit: (id, name, input) => withRoutes(routes => routes.edit(id, name, input)),
      setEnabled: (id, enabled) => withRoutes(routes => routes.setEnabled(id, enabled)),
      selectChild: (id, childUrl) => withRoutes(routes => routes.selectChild(id, childUrl)),
      remove: id => withRoutes(routes => routes.remove(id)),
      plugins: (id: string) => withRoutes(routes => routes.plugins(id)),
      approvePlugin: (id: string, review: Parameters<CustomRoutes['approvePlugin']>[1]) => withRoutes(routes => routes.approvePlugin(id, review)),
      cloudDrives: (id: string) => withRoutes(routes => routes.cloudDrives(id)),
      loginCloudDrive: (id: string, provider: Parameters<CustomRoutes['loginCloudDrive']>[1]) => withRoutes(routes => routes.loginCloudDrive(id, provider)),
      saveCloudDrive: (id: string, provider: Parameters<CustomRoutes['saveCloudDrive']>[1], credential: string) => withRoutes(routes => routes.saveCloudDrive(id, provider, credential)),
      logoutCloudDrive: (id: string, provider: Parameters<CustomRoutes['logoutCloudDrive']>[1]) => withRoutes(routes => routes.logoutCloudDrive(id, provider)),
    },
    drpy: {
      get: () => withDrpy(drpy => drpy.get()),
      config: groupId => withDrpy(drpy => drpy.config(groupId)),
      setEnabled: enabled => withDrpy(drpy => drpy.setEnabled(enabled)),
      setGroupEnabled: (groupId, enabled) => withDrpy(drpy => drpy.setGroupEnabled(groupId, enabled)),
      setSiteEnabled: (siteId, enabled) => withDrpy(drpy => drpy.setSiteEnabled(siteId, enabled)),
      upload: (name, input) => withDrpy(drpy => drpy.upload(name, input)),
      refresh: groupId => withDrpy(drpy => drpy.refresh(groupId)),
      remove: groupId => withDrpy(drpy => drpy.remove(groupId)),
    },
    data: {
      home: () => douban.home(),
      filters: type => douban.filters(type),
      channel: (type, query, cursor) => douban.channel(type, query, cursor),
      detail: id => douban.detail(id),
      subject: id => douban.subject(id),
      related: id => douban.related(id),
      byIds: ids => douban.byIds(ids),
      libraryPage: (ids, cursor, request, cachedOnly) => douban.libraryPage(ids, cursor, request, cachedOnly),
      cancelLibrary: async request => { douban.cancelLibrary(request) },
      search: async q => (await searchResults(q)).items,
      searchResults,
      suggest: q => douban.suggest(q),
      titleHints: q => douban.titleHints(q),
      hotSearches: () => douban.hotSearches(),
      person: id => douban.person(id),
      personWorks: (id, cursor) => douban.personWorks(id, cursor),
      availability: (id, episode, key, userRetry) => withPlayback(playback => playback.availability(id, episode, key, userRetry)),
      playback: (id, episode, quality, episodeKey) => withPlayback(playback => playback.playback(id, episode, quality, episodeKey)),
      retryPlayback: (id, episode, quality, failure) => withPlayback(playback => playback.retryPlayback(id, episode, quality, failure)),
      sources: (id, episode, episodeKey) => withPlayback(playback => playback.sources(id, episode, episodeKey)),
      playbackRules: () => withPlayback(playback => playback.playbackRules()),
      prepareSwitch: (id, episode, options) => withPlayback(playback => playback.prepareSwitch(id, episode, options)),
      acceptSwitch: (id, episode, selectionId, episodeKey) => withPlayback(playback => playback.acceptSwitch(id, episode, selectionId, episodeKey)),
      confirmPlayback: (id, episode, line, key) => withPlayback(playback => playback.confirmPlayback(id, episode, line, key)),
      align: (input, attempt) => withPlayback(playback => playback.align(input, attempt)),
      playbackFrom: (id, episode, source, quality) => withPlayback(playback => playback.playbackFrom(id, episode, source, quality)),
      onHome: listener => douban.onHome(listener),
      onCatalogueUpdate: listener => { catalogueListeners.add(listener); return () => { catalogueListeners.delete(listener) } },
    },
    sources: {
      health: workId => withPlayback(playback => playback.health(workId)),
      metrics: async workId => playbackMetrics(workId),
      observe: (sourceKey, playSeconds, stallSeconds) => withPlayback(playback => playback.observe(sourceKey, playSeconds, stallSeconds)),
    },
    danmu: {
      fetch: async input => {
        const requestKey = input.requestKey || 'player'
        danmuStarts.get(requestKey)?.abort()
        const start = new AbortController()
        danmuStarts.set(requestKey, start)
        danmu ??= import('../../src/main/danmu/service').then(({ DanmuService }) => new DanmuService()).catch(error => {
          danmu = undefined
          throw error
        })
        const checkCurrent = () => {
          if (start.signal.aborted) throw new DOMException('Danmu request cancelled', 'AbortError')
        }
        try {
          const service = await danmu
          checkCurrent()
          service.cancel(requestKey)
          const subject = await douban.subject(input.id, start.signal)
          checkCurrent()
          const meta = douban.getMetadata(input.id)
          return service.fetch({
            workId: input.id,
            title: subject.title,
            originalTitle: subject.originalTitle,
            aliases: meta?.aliases,
            year: subject.year,
            type: meta?.kind === 'movie' && subject.type === 'anime' ? 'movie' : subject.type,
            episode: input.episode,
            episodeTitle: input.episodeTitle,
            keyword: input.keyword,
            platform: input.platform,
            candidateId: input.candidateId,
            requestKey,
          })
        } finally {
          if (danmuStarts.get(requestKey) === start) danmuStarts.delete(requestKey)
        }
      },
      cancel: async key => {
        const requestKey = key || 'player'
        danmuStarts.get(requestKey)?.abort()
        danmuStarts.delete(requestKey)
        const service = await danmu?.catch(() => undefined)
        service?.cancel(requestKey)
      },
    },
    user,
    window: createWebWindow(),
    app: {
      platform: 'win32',
      info: async () => ({ version: WEB_VERSION, platform: 'win32', arch: 'web' }),
      checkUpdate: () => updater.checkUpdate(),
      downloadUpdate: route => updater.downloadUpdate(route),
      stopUpdate: discard => updater.stopUpdate(discard),
      installUpdate: () => updater.installUpdate(),
      onUpdateProgress: listener => updater.onUpdateProgress(listener),
      openReleases: () => updater.openReleases(),
      subscribe: listener => {
        noticeListeners.add(listener)
        return () => { noticeListeners.delete(listener) }
      },
      onBeforeClose: listener => {
        beforeCloseListeners.add(listener)
        return () => { beforeCloseListeners.delete(listener) }
      },
    },
  }

  window.panda = bridge
  return bridge
}
