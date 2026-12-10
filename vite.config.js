import { defineConfig } from 'vite'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { getFeed } from './worker/feed.js'
import { RETAIN_DAYS, activeEntries, mergeEpisodes, readIndex, syncArchive } from './worker/archive.js'
import { DEFAULT_SHOW, SHOWS, showById } from './worker/shows.js'

const SEEDS = resolve(process.cwd(), 'seeds')

// Local stand-in for the R2 bucket: episodes land in seeds/ during dev, so the
// same archive logic can be exercised without deploying.
const diskStore = {
  read: (key) => readFile(join(SEEDS, key), 'utf8').catch(() => null),
  write: async (key, text) => {
    await mkdir(dirname(join(SEEDS, key)), { recursive: true })
    await writeFile(join(SEEDS, key), text)
  },
  put: async (key, body, { length } = {}) => {
    const path = join(SEEDS, key)
    await mkdir(dirname(path), { recursive: true })
    const buffer = Buffer.isBuffer(body)
      ? body
      : await new Response(body).arrayBuffer().then((data) => Buffer.from(data))
    await writeFile(path, buffer)
    if (length && buffer.byteLength !== length) throw new Error('short write')
  },
  head: (key) => stat(join(SEEDS, key)).then((info) => ({ size: info.size })).catch(() => null),
  slice: async (key, offset, length) => {
    const handle = await open(join(SEEDS, key), 'r').catch(() => null)
    if (!handle) return null
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      return new Uint8Array(buffer.subarray(0, bytesRead))
    } finally {
      await handle.close()
    }
  },
  remove: (key) => unlink(join(SEEDS, key)).catch(() => {}),
  list: async (prefix) => {
    const directory = join(SEEDS, prefix)
    const entries = await readdir(directory).catch(() => [])
    const objects = []
    for (const name of entries) {
      const info = await stat(join(directory, name)).catch(() => null)
      if (info?.isFile()) objects.push({ key: `${prefix}${name}`, uploaded: info.mtimeMs })
    }
    return objects
  },
}

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(data))
}

function sendAudio(req, res, file, size) {
  res.setHeader('content-type', 'audio/mp4')
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('cache-control', 'public, max-age=3600')
  res.setHeader('access-control-allow-origin', '*')

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim())
  if (match && (match[1] || match[2])) {
    let start = match[1] === '' ? size - Math.min(Number(match[2]), size) : Number(match[1])
    let end = match[1] === '' || match[2] === '' ? size - 1 : Number(match[2])
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${size}`)
      res.end()
      return
    }
    res.statusCode = 206
    res.setHeader('content-range', `bytes ${start}-${end}/${size}`)
    res.setHeader('content-length', String(end - start + 1))
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(file, { start, end }).pipe(res)
    return
  }

  res.setHeader('content-length', String(size))
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}

function showFromSearch(search) {
  const id = new URLSearchParams(search).get('show') || DEFAULT_SHOW
  return showById(id)
}

const audioRoutes = [...SHOWS].sort((a, b) => b.audioPath.length - a.audioPath.length)

function podcastArchive() {
  return {
    name: 'podcast-archive',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const [path, search = ''] = (req.url || '').split('?')

        try {
          if (path.startsWith('/audio/')) {
            const route = audioRoutes.find((show) => path.startsWith(show.audioPath))
            const name = route ? decodeURIComponent(path.slice(route.audioPath.length)) : ''
            if (!route || !/^[a-z0-9][a-z0-9._-]*\.m4a$/i.test(name)) {
              res.statusCode = 404
              res.end('Not found')
              return
            }
            const file = join(SEEDS, route.audioPrefix, name)
            const info = await stat(file).catch(() => null)
            if (!info?.isFile()) {
              res.statusCode = 404
              res.end('Not found')
              return
            }
            sendAudio(req, res, file, info.size)
            return
          }

          if (path === '/api/archive/check' || path === '/api/archive/cron') {
            const show = showFromSearch(search)
            if (!show) {
              sendJson(res, 400, { error: 'Unknown show' })
              return
            }
            const feed = await getFeed(show)
            const { index, added, removed } = await syncArchive({
              store: diskStore,
              feed,
              show,
              force: path === '/api/archive/check',
            })
            sendJson(res, 200, { added, removed, saved: index.episodes.length, checkedAt: index.lastCheck })
            return
          }

          if (path === '/api/feed') {
            const show = showFromSearch(search)
            if (!show) {
              sendJson(res, 400, { error: 'Unknown show' })
              return
            }
            const feed = await getFeed(show)
            const index = await readIndex(diskStore, show)
            const newest = activeEntries(index)[0]
            sendJson(res, 200, {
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
              episodes: mergeEpisodes(feed, index, show),
              source: feed.source || 'live',
              archive: {
                retentionDays: RETAIN_DAYS,
                saved: activeEntries(index).length,
                stored: index.episodes.length,
                pending: 0,
                enabled: true,
                stallHours: show.stallHours,
                newestArchivedAt: newest?.publishedAt || '',
                stalled: false,
              },
            })
            return
          }

          return next()
        } catch {
          sendJson(res, 502, { error: 'Feed unavailable' })
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [podcastArchive()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: ['zh8g6k3nvb-3000.agent37.app'],
  },
})
