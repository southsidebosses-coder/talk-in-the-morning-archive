// Episode archive: copy each broadcast into our own storage so listeners never
// stream from the station's Icecast host, and keep a rolling week of shows.
//
// The station overwrites one fixed file per episode and only ever exposes the
// current item, so the archive can only grow forwards: every fetch of the feed
// is a chance to capture the version that is live right now.

export const RETAIN_DAYS = 7
export const INDEX_KEY = 'archive/index.json'
export const AUDIO_PREFIX = 'episodes/'

const DAY_MS = 86_400_000
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000
const ORPHAN_GRACE_MS = 60 * 60 * 1000
const MAX_AUDIO_BYTES = 160 * 1024 * 1024
const USER_AGENT = 'RetroCountryPodcastArchive/1.0 (+podcast archive)'

const EMPTY_INDEX = () => ({ version: 1, updatedAt: '', lastCheck: '', attempts: {}, episodes: [] })

/** The station labels files audio/m4a, which some browsers refuse; audio/mp4 is the real type. */
export function audioContentType(value) {
  const type = String(value || '').toLowerCase()
  if (!type) return 'audio/mp4'
  if (type.includes('mp4') || type.includes('m4a') || type.includes('aac')) return 'audio/mp4'
  return type
}

/** Stable id for one broadcast: the feed's guid carries a ts= version stamp. */
export function versionOf(episode) {
  const stamp = /[?&]ts=(\d{8,14})/.exec(episode?.id || '')
  if (stamp) return stamp[1]
  const digits = String(episode?.publishedAt || '').replace(/\D/g, '')
  return digits ? digits.slice(0, 14) : ''
}

/** Human-readable, collision-resistant filename: 2026-11-27-1330-the-morning-wave.m4a */
export function audioName(episode) {
  const version = versionOf(episode)
  const date = String(episode?.publishedAt || '').slice(0, 10) || 'undated'
  const time = version.slice(8, 12) || String(Date.parse(episode?.publishedAt || '') || '0').slice(-6, -2)
  const slug = String(episode?.title || 'episode')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .split('-')
    .filter((word) => word.length > 1)
    .slice(0, 4)
    .join('-')
  return `${date}-${time || '0000'}${slug ? `-${slug}` : ''}.m4a`
}

export function validAudioName(name) {
  return /^[a-z0-9][a-z0-9._-]*\.m4a$/i.test(name)
}

function publishedTime(entry) {
  const time = Date.parse(entry?.publishedAt || '')
  return Number.isFinite(time) ? time : NaN
}

function expired(entry, now) {
  const time = publishedTime(entry)
  if (!Number.isFinite(time)) return false
  return now - time > RETAIN_DAYS * DAY_MS
}

/** Versions the live feed currently offers; these are never aged out. */
export function versionSet(feed) {
  return new Set((feed?.episodes || []).map(versionOf).filter(Boolean))
}

/** Entries inside the retention window, newest first. */
export function activeEntries(index, now = Date.now(), keep = new Set()) {
  return (index?.episodes || [])
    .filter((entry) => entry && entry.name && (keep.has(entry.version) || !expired(entry, now)))
    .sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1))
}

export function entryFor(episode, { name, bytes, contentType, archivedAt }) {
  const version = versionOf(episode)
  return {
    version,
    key: `${AUDIO_PREFIX}${name}`,
    name,
    title: episode.title,
    description: episode.description || '',
    hosts: episode.hosts || '',
    image: episode.image || '',
    durationSeconds: episode.durationSeconds || 0,
    publishedAt: episode.publishedAt || '',
    bytes: Number(bytes) || 0,
    contentType: audioContentType(contentType || episode.audioType),
    sourceUrl: episode.audioUrl || '',
    archivedAt,
  }
}

/** Merge saved copies with anything the live feed has that we have not captured yet. */
export function mergeEpisodes(feed, index, now = Date.now()) {
  const saved = activeEntries(index, now, versionSet(feed))
  const seen = new Set(saved.map((entry) => entry.version))

  const archived = saved.map((entry) => ({
    id: entry.key,
    title: entry.title,
    description: entry.description,
    hosts: entry.hosts,
    durationSeconds: entry.durationSeconds,
    audioUrl: `/audio/${entry.name}`,
    audioType: entry.contentType,
    image: entry.image,
    publishedAt: entry.publishedAt,
    archived: true,
    bytes: entry.bytes,
    version: entry.version,
  }))

  const live = (feed?.episodes || [])
    .filter((episode) => episode.audioUrl && !seen.has(versionOf(episode)))
    .map((episode) => ({ ...episode, archived: false, version: versionOf(episode) }))

  return [...archived, ...live].sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1))
}

async function readJson(store, key) {
  const raw = await store.read(key)
  if (!raw) return null
  try {
    const text = typeof raw === 'string' ? raw : await new Response(raw).text()
    return JSON.parse(text)
  } catch {
    return null
  }
}

export async function readIndex(store) {
  const parsed = await readJson(store, INDEX_KEY)
  if (!parsed || !Array.isArray(parsed.episodes)) return EMPTY_INDEX()
  return {
    ...EMPTY_INDEX(),
    ...parsed,
    attempts: parsed.attempts && typeof parsed.attempts === 'object' ? parsed.attempts : {},
    episodes: parsed.episodes.filter((entry) => entry && entry.name),
  }
}

/** Download the live audio and write it to our storage. */
export async function captureEpisode({ store, episode, now = Date.now() }) {
  const version = versionOf(episode)
  if (!version) throw new Error('episode has no version stamp')
  if (!episode.audioUrl) throw new Error('episode has no audio url')

  const name = audioName(episode)
  const key = `${AUDIO_PREFIX}${name}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  try {
    const response = await fetch(episode.audioUrl, {
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'audio/*,*/*;q=0.8' },
    })
    if (!response.ok || !response.body) throw new Error(`audio responded ${response.status}`)

    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > MAX_AUDIO_BYTES) throw new Error('episode exceeds archive size cap')

    const contentType = audioContentType(response.headers.get('content-type') || episode.audioType)
    await store.put(key, response.body, { contentType, length: declared })

    const head = await store.head(key)
    if (!head || !head.size) throw new Error('archived object is empty')
    if (declared && head.size !== declared) {
      await store.remove(key)
      throw new Error(`incomplete copy (${head.size}/${declared} bytes)`)
    }

    return entryFor(episode, {
      name,
      bytes: head.size,
      contentType,
      archivedAt: new Date(now).toISOString(),
    })
  } finally {
    clearTimeout(timer)
  }
}

/** Drop entries past the retention window, and objects left behind by a failed run. */
async function prune({ store, index, now, keep = new Set() }) {
  const removed = []
  const kept = []
  for (const entry of index.episodes) {
    if (keep.has(entry.version) || !expired(entry, now)) {
      kept.push(entry)
      continue
    }
    removed.push(entry.name)
    try {
      await store.remove(`${AUDIO_PREFIX}${entry.name}`)
    } catch {
      // the index entry goes either way; a stray object is swept below
    }
  }
  index.episodes = kept

  const referenced = new Set(kept.map((entry) => `${AUDIO_PREFIX}${entry.name}`))
  try {
    const objects = await store.list(AUDIO_PREFIX)
    for (const object of objects) {
      if (referenced.has(object.key)) continue
      if (now - (object.uploaded || 0) < ORPHAN_GRACE_MS) continue
      await store.remove(object.key)
    }
  } catch {
    // listing is best-effort housekeeping
  }
  return removed
}

function trimAttempts(attempts, now) {
  const kept = {}
  for (const [version, at] of Object.entries(attempts || {})) {
    const time = Date.parse(at)
    if (Number.isFinite(time) && now - time < ATTEMPT_WINDOW_MS) kept[version] = at
  }
  return kept
}

/**
 * Capture anything in the feed we do not have yet, prune the week, persist index.
 * Returns the fresh index so callers do not need a second read.
 */
export async function syncArchive({ store, feed, now = Date.now(), force = false }) {
  const index = await readIndex(store)
  const keep = versionSet(feed)
  const removed = await prune({ store, index, now, keep })
  const added = []

  const pending = (feed?.episodes || []).filter(
    (episode) => episode.audioUrl && !index.episodes.some((entry) => entry.version === versionOf(episode)),
  )

  for (const episode of pending) {
    const version = versionOf(episode)
    if (!version) continue
    const attempted = Date.parse(index.attempts[version] || '')
    if (!force && Number.isFinite(attempted) && now - attempted < ATTEMPT_WINDOW_MS) continue

    index.attempts[version] = new Date(now).toISOString()
    try {
      const entry = await captureEpisode({ store, episode, now })
      index.episodes = index.episodes.filter((item) => item.version !== entry.version)
      index.episodes.unshift(entry)
      added.push(entry)
    } catch {
      // keep the attempt stamp so a broken source is retried later, not per request
    }
  }

  index.lastCheck = new Date(now).toISOString()
  index.updatedAt = index.lastCheck
  index.attempts = trimAttempts(index.attempts, now)
  index.episodes = activeEntries(index, now, keep)

  await store.write(INDEX_KEY, JSON.stringify(index), { contentType: 'application/json' })

  return { index, added: added.map((entry) => entry.name), removed }
}

/** Save an already-downloaded file (used once, to preserve a show before it rotates out). */
export async function seedArchive({ store, episode, body, now = Date.now() }) {
  const index = await readIndex(store)
  const version = versionOf(episode)
  if (!version) throw new Error('seed episode has no version stamp')

  const name = audioName(episode)
  const key = `${AUDIO_PREFIX}${name}`
  const contentType = audioContentType(episode.audioType)
  await store.put(key, body, { contentType, length: body?.byteLength })

  const head = await store.head(key)
  if (!head || !head.size) throw new Error('seeded object is empty')

  const entry = entryFor(episode, {
    name,
    bytes: head.size,
    contentType,
    archivedAt: new Date(now).toISOString(),
  })

  index.episodes = [entry, ...index.episodes.filter((item) => item.version !== version)]
  index.updatedAt = new Date(now).toISOString()
  await store.write(INDEX_KEY, JSON.stringify(index), { contentType: 'application/json' })

  return { entry, index }
}
