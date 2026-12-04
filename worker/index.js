import { getFeed } from './feed.js'
import { snapshot } from './feed-snapshot.js'
import {
  AUDIO_PREFIX,
  INDEX_KEY,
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

let feedCache = null
let indexCache = null
let lastSyncAt = 0
let syncing = null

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
    list: async (prefix) => {
      const listed = await bucket.list({ prefix })
      return listed.objects.map((object) => ({
        key: object.key,
        uploaded: object.uploaded ? object.uploaded.getTime() : 0,
      }))
    },
  }
}

async function getFeedCached() {
  const now = Date.now()
  if (feedCache && now - feedCache.at < FEED_TTL_MS) return feedCache.feed
  const feed = await getFeed()
  feedCache = { at: now, feed }
  return feed
}

async function getIndex(store, { refresh = false } = {}) {
  const now = Date.now()
  if (!refresh && indexCache && now - indexCache.at < INDEX_TTL_MS) return indexCache.index
  const index = await readIndex(store)
  indexCache = { at: now, index }
  return index
}

function remember(index) {
  indexCache = { at: Date.now(), index }
}

/** Archive a newly published broadcast, or housekeep in the background. */
async function keepArchiveCurrent(store, feed, waitUntil) {
  const index = await getIndex(store)
  const missing = (feed?.episodes || []).filter(
    (episode) => episode.audioUrl && !index.episodes.some((entry) => entry.version === versionOf(episode)),
  )

  if (!missing.length) {
    if (Date.now() - lastSyncAt > SYNC_GAP_MS && !syncing) {
      lastSyncAt = Date.now()
      syncing = syncArchive({ store, feed })
        .then(({ index: fresh }) => remember(fresh))
        .catch(() => {})
        .finally(() => {
          syncing = null
        })
      waitUntil(syncing)
    }
    return getIndex(store)
  }

  // A brand new show: capture it before handing the page back, so playback goes
  // to our copy rather than the station. Once per minute at most.
  if (!syncing && Date.now() - lastSyncAt > 60_000) {
    lastSyncAt = Date.now()
    syncing = syncArchive({ store, feed })
      .then(({ index: fresh }) => remember(fresh))
      .catch(() => {})
      .finally(() => {
        syncing = null
      })
    await syncing
    return getIndex(store, { refresh: true })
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

async function audioResponse(request, env) {
  if (!env.FILES) return new Response('Archive storage is not configured', { status: 503 })

  const name = new URL(request.url).pathname.slice('/audio/'.length)
  if (!validAudioName(name)) return new Response('Not found', { status: 404 })

  const key = `${AUDIO_PREFIX}${name}`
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

async function feedPayload(env, waitUntil) {
  const feed = await getFeedCached()
  const store = env.FILES ? storeFor(env) : null
  const index = store ? await keepArchiveCurrent(store, feed, waitUntil) : { episodes: [] }
  const episodes = mergeEpisodes(feed, index)

  return json(
    {
      show: feed.show,
      episodes,
      source: feed.source || 'live',
      archive: {
        retentionDays: RETAIN_DAYS,
        saved: activeEntries(index).length,
        stored: index.episodes.length,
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
      try {
        return await feedPayload(env, ctx.waitUntil.bind(ctx))
      } catch {
        return json({ error: 'Feed unavailable' }, 502)
      }
    }

    if (pathname.startsWith('/audio/')) return audioResponse(request, env)

    // Housekeeping sweep. `/api/archive/check` is the manual, always-attempt
    // version; `/api/archive/cron` is what the scheduler in
    // `.github/workflows/archive-cron.yml` pings. Both authenticate with the
    // `authorization: Bearer <ARCHIVE_TOKEN>` header only.
    if (pathname === '/api/archive/check' || pathname === '/api/archive/cron') {
      const force = pathname === '/api/archive/check'
      if (force && request.method !== 'POST') return json({ error: 'Use POST' }, 405)
      if (!authorized(request, env)) return json({ error: 'Unauthorized' }, 401)
      if (!env.FILES) return json({ error: 'Archive storage is not configured' }, 503)

      const feed = await getFeedCached()
      const { index, added, removed } = await syncArchive({ store: storeFor(env), feed, force })
      remember(index)
      return json({ added, removed, saved: index.episodes.length, checkedAt: index.lastCheck })
    }

    if (pathname === '/api/archive/seed') {
      if (request.method !== 'POST') return json({ error: 'Use POST' }, 405)
      if (!authorized(request, env)) return json({ error: 'Unauthorized' }, 401)
      if (!env.FILES) return json({ error: 'Archive storage is not configured' }, 503)

      const version = new URL(request.url).searchParams.get('version') || ''
      const episode = snapshot.episodes.find((item) => versionOf(item) === version)
      if (!episode) return json({ error: 'Unknown version for seed' }, 400)

      const body = await request.arrayBuffer()
      if (!body.byteLength) return json({ error: 'Empty body' }, 400)

      const { entry, index } = await seedArchive({ store: storeFor(env), episode, body })
      remember(index)
      return json({ saved: entry.name, bytes: entry.bytes, version: entry.version, saved_total: index.episodes.length })
    }

    return env.ASSETS.fetch(request)
  },

  // Fired by the cron trigger (and by any scheduler that calls the Worker), so a
  // new broadcast is copied even when nobody has the app open.
  async scheduled(controller, env) {
    if (!env.FILES) return
    const store = storeFor(env)
    const feed = await getFeedCached()
    const { index } = await syncArchive({ store, feed, force: true })
    remember(index)
  },
}
