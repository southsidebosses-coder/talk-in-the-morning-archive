import { defineConfig } from 'vite'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { getFeed } from './worker/feed.js'
import { mergeEpisodes, readIndex, syncArchive } from './worker/archive.js'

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
  remove: (key) => unlink(join(SEEDS, key)).catch(() => {}),
  list: async (prefix) => {
    const entries = await readdir(join(SEEDS, 'episodes')).catch(() => [])
    const objects = []
    for (const name of entries) {
      const info = await stat(join(SEEDS, 'episodes', name)).catch(() => null)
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

function podcastArchive() {
  return {
    name: 'podcast-archive',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url || '').split('?')[0]

        try {
          if (path === '/audio/' || path.startsWith('/audio/')) {
            const name = decodeURIComponent(path.slice('/audio/'.length))
            if (!/^[a-z0-9][a-z0-9._-]*\.m4a$/i.test(name)) {
              res.statusCode = 404
              res.end('Not found')
              return
            }
            const file = join(SEEDS, 'episodes', name)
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
            const feed = await getFeed()
            const { index, added, removed } = await syncArchive({
              store: diskStore,
              feed,
              force: path === '/api/archive/check',
            })
            sendJson(res, 200, { added, removed, saved: index.episodes.length, checkedAt: index.lastCheck })
            return
          }

          if (path === '/api/feed') {
            const feed = await getFeed()
            const index = await readIndex(diskStore)
            sendJson(res, 200, {
              show: feed.show,
              episodes: mergeEpisodes(feed, index),
              source: feed.source || 'live',
              archive: {
                retentionDays: 7,
                saved: index.episodes.length,
                stored: index.episodes.length,
                pending: 0,
                enabled: true,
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
