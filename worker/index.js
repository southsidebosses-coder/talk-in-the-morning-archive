import { getFeed } from './feed.js'
import { snapshots } from './feed-snapshot.js'
import { DEFAULT_SHOW, SHOWS, showById, showList } from './shows.js'
import {
  RETAIN_DAYS,
  activeEntries,
  mergeEpisodes,
  readIndex,
  seedArchive,
  syncArchive,
  validAudioName,
  versionOf,
} from './archive.js'

const FEED_TTL_MS = 2 * 60 * 1000
const INDEX_TTL_MS = 30 * 1000
const SYNC_GAP_MS = 60 * 1000

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' }

const feedCache = new Map()
const indexCache = new Map()
const lastSyncAt = new Map()
const syncing = new Map()

// Longest public path first, so /audio/power-hour/x.m4a is not read as a
// morning-show file called "power-hour/x.m4a".
const AUDIO_ROUTES = [...SHOWS].sort((a, b) => b.audioPath.length - a.audioPath.length)

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_TYPE, 'cache-control': 'no-store', ...extra },
  })
}

/** R2 implementation of the store the archive module expects. */
function storeFor(env) {
  const bucket = env.FILES
  return {
    read: async (key) => {
      const object = await bucket.get(key)
      return object ? object.text() : null
    },
    write: (key, text, { contentType } = {}) =>
      bucket.put(key, text, { httpMetadata: { contentType: contentType || 'application/json' } }),
    put: (key, body, { contentType } = {}) =>
      bucket.put(key, body, { httpMetadata: { contentType: contentType || 'application/octet-stream' } }),
    head: (key) => bucket.head(key),
    remove: (key) => bucket.delete(key),
    slice: async (key, offset, length) => {
      const object = await bucket.get(key, { range: { offset, length } })
      return object ? new Uint8Array(await object.arrayBuffer()) : null
    },
    list: async (prefix) => {
      const listed = await bucket.list({ prefix })
      return listed.objects.map((object) => ({
        key: object.key,
        uploaded: object.uploaded ? object.uploaded.getTime() : 0,
      }))
    },
  }
}

async function getFeedCached(show) {
  const now = Date.now()
  const cached = feedCache.get(show.id)
  if (cached && now - cached.at < FEED_TTL_MS) return cached.feed
  const feed = await getFeed(show)
  feedCache.set(show.id, { at: now, feed })
  return feed
}

async function getIndex(store, show, { refresh = false } = {}) {
  const now = Date.now()
  const cached = indexCache.get(show.id)
  if (!refresh && cached && now - cached.at < INDEX_TTL_MS) return cached.index
  const index = await readIndex(store, show)
  indexCache.set(show.id, { at: now, index })
  return index
}

function remember(show, index) {
  indexCache.set(show.id, { at: Date.now(), index })
}

function syncShow(store, show, feed, { force = false } = {}) {
  const promise = syncArchive({ store, feed, show, force })
    .then((result) => {
      remember(show, result.index)
      return result
    })
    .finally(() => {
      if (syncing.get(show.id) === promise) syncing.set(show.id, null)
    })
  syncing.set(show.id, promise)
  return promise
}

/** Archive one show's newly published broadcast, or housekeep in the background. */
async function keepArchiveCurrent(store, show, feed, waitUntil) {
  const index = await getIndex(store, show)
  const missing = (feed?.episodes || []).filter(
    (episode) => episode.audioUrl && !index.episodes.some((entry) => entry.version === versionOf(episode)),
  )

  if (!missing.length) {
    const last = lastSyncAt.get(show.id) || 0
    if (Date.now() - last > SYNC_GAP_MS && !syncing.get(show.id)) {
      lastSyncAt.set(show.id, Date.now())
      waitUntil(syncShow(store, show, feed).catch(() => {}))
    }
    return getIndex(store, show)
  }

  // A brand new show: capture it before handing the page back, so playback goes
  // to our copy rather than the station. Once per minute at most.
  const last = lastSyncAt.get(show.id) || 0
  if (!syncing.get(show.id) && Date.now() - last > 60_000) {
    lastSyncAt.set(show.id, Date.now())
    await syncShow(store, show, feed).catch(() => {})
    return getIndex(store, show, { refresh: true })
  }

  return index
}

function parseRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value || '').trim())
  if (!match) return null

  let start = match[1] === '' ? null : Number(match[1])
  let end = match[2] === '' ? null : Number(match[2])

  if (start === null && end === null) return null
  if (start === null) {
    const suffix = Math.min(end, size)
    start = size - suffix
    end = size - 1
  } else if (end === null || end >= size) {
    end = size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true }
  return { start, end }
}

async function audioResponse(request, env, show, name) {
  if (!validAudioName(name)) return new Response('Not found', { status: 404 })

  const key = `${show.audioPrefix}${name}`
  const head = await env.FILES.head(key)
  if (!head) return new Response('Not found', { status: 404 })

  const size = head.size
  const headers = {
    'content-type': head.httpMetadata?.contentType || 'audio/mp4',
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000, immutable',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-length, content-range, accept-ranges',
    etag: head.httpEtag,
  }

  if (request.method === 'HEAD') return new Response(null, { headers })

  const range = parseRange(request.headers.get('range'), size)
  if (range?.invalid) {
    return new Response(null, {
      status: 416,
      headers: { ...headers, 'content-range': `bytes */${size}` },
    })
  }
  if (range) {
    const object = await env.FILES.get(key, {
      range: { offset: range.start, length: range.end - range.start + 1 },
    })
    if (!object) return new Response('Not found', { status: 404 })
    return new Response(object.body, {
      status: 206,
      headers: {
        ...headers,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': String(range.end - range.start + 1),
      },
    })
  }

  const object = await env.FILES.get(key)
  if (!object) return new Response('Not found', { status: 404 })
  return new Response(object.body, { headers: { ...headers, 'content-length': String(size) } })
}

function audioRoute(pathname) {
  for (const show of AUDIO_ROUTES) {
    if (pathname.startsWith(show.audioPath)) {
      return { show, name: pathname.slice(show.audioPath.length) }
    }
  }
  return null
}

// The token only ever travels in the Authorization header. It is never read
// from the URL, so it cannot leak into access logs or referrers.
function authorized(request, env) {
  const token = env.ARCHIVE_TOKEN
  if (!token) return false
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim()
  if (!given || given.length !== token.length) return false
  let diff = 0
  for (let index = 0; index < token.length; index += 1) {
    diff |= token.charCodeAt(index) ^ given.charCodeAt(index)
  }
  return diff === 0
}

function selectedShow(url) {
  const id = url.searchParams.get('show') || DEFAULT_SHOW
  return showById(id)
}

function archiveStatus(show, index) {
  const newest = activeEntries(index)[0]
  const newestArchivedAt = newest?.publishedAt || ''
  const age = newestArchivedAt ? Date.now() - Date.parse(newestArchivedAt) : Infinity
  return {
    retentionDays: RETAIN_DAYS,
    saved: activeEntries(index).length,
    stored: index.episodes.length,
    stallHours: show.stallHours,
    newestArchivedAt,
    stalled: !newestArchivedAt || age > show.stallHours * 3_600_000,
  }
}

async function feedPayload(env, show, waitUntil) {
  const feed = await getFeedCached(show)
  const store = env.FILES ? storeFor(env) : null
  const index = store ? await keepArchiveCurrent(store, show, feed, waitUntil) : { episodes: [] }
  const episodes = mergeEpisodes(feed, index, show)
  const status = archiveStatus(show, index)

  return json(
    {
      show: {
        id: show.id,
        title: show.title,
        shortTitle: show.shortTitle,
        eyebrow: show.eyebrow,
        description: show.description,
        cover: show.cover,
        link: feed.show?.link || '',
        feedUrl: show.feedUrl,
      },
      shows: showList(),
      episodes,
      source: feed.source || 'live',
      archive: {
        ...status,
        pending: episodes.filter((episode) => !episode.archived).length,
        enabled: Boolean(store),
      },
    },
    200,
    { 'cache-control': 'public, max-age=60' },
  )
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    const { pathname } = url

    if (pathname === '/api/feed') {
      const show = selectedShow(url)
      if (!show) return json({ error: 'Unknown show', shows: showList() }, 400)
      try {
        return await feedPayload(env, show, ctx.waitUntil.bind(ctx))
      } catch {
        return json({ error: 'Feed unavailable' }, 502)
      }
    }

    if (pathname.startsWith('/audio/')) {
      if (!env.FILES) return new Response('Archive storage is not configured', { status: 503 })
      const route = audioRoute(pathname)
      if (!route) return new Response('Not found', { status: 404 })
      return audioResponse(request, env, route.show, route.name)
    }

    // Housekeeping sweep. `/api/archive/check` is the manual, always-attempt
    // version; `/api/archive/cron` is what the scheduler in
    // `.github/workflows/archive-cron.yml` pings. Both authenticate with the
    // `authorization: Bearer <ARCHIVE_TOKEN>` header only.
    if (pathname === '/api/archive/check' || pathname === '/api/archive/cron') {
      const force = pathname === '/api/archive/check'
      if (force && request.method !== 'POST') return json({ error: 'Use POST' }, 405)
      if (!authorized(request, env)) return json({ error: 'Unauthorized' }, 401)
      if (!env.FILES) return json({ error: 'Archive storage is not configured' }, 503)

      const store = storeFor(env)
      const shows = {}
      const added = []
      const removed = []
      for (const show of SHOWS) {
        const feed = await getFeedCached(show)
        const result = await syncShow(store, show, feed, { force })
        shows[show.id] = {
          added: result.added,
          removed: result.removed,
          saved: result.index.episodes.length,
        }
        added.push(...result.added.map((name) => `${show.id}/${name}`))
        removed.push(...result.removed.map((name) => `${show.id}/${name}`))
      }

      return json({ added, removed, shows, checkedAt: new Date().toISOString() })
    }

    if (pathname === '/api/archive/seed') {
      if (request.method !== 'POST') return json({ error: 'Use POST' }, 405)
      if (!authorized(request, env)) return json({ error: 'Unauthorized' }, 401)
      if (!env.FILES) return json({ error: 'Archive storage is not configured' }, 503)

      const show = selectedShow(url)
      if (!show) return json({ error: 'Unknown show', shows: showList() }, 400)

      const version = url.searchParams.get('version') || ''
      const episode = (snapshots[show.id]?.episodes || []).find((item) => versionOf(item) === version)
      if (!episode) return json({ error: 'Unknown version for seed' }, 400)

      const body = await request.arrayBuffer()
      if (!body.byteLength) return json({ error: 'Empty body' }, 400)

      const { entry, index } = await seedArchive({ store: storeFor(env), episode, show, body })
      remember(show, index)
      return json({
        show: show.id,
        saved: entry.name,
        bytes: entry.bytes,
        version: entry.version,
        saved_total: index.episodes.length,
      })
    }

    return env.ASSETS.fetch(request)
  },

  // Fired by the cron trigger (and by any scheduler that calls the Worker), so a
  // new broadcast is copied even when nobody has the app open.
  async scheduled(controller, env) {
    if (!env.FILES) return
    const store = storeFor(env)
    for (const show of SHOWS) {
      const feed = await getFeedCached(show)
      await syncShow(store, show, feed, { force: true })
    }
  },
}
