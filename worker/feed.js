import { snapshot } from './feed-snapshot.js'

export const FEED_URL =
  'https://radio.securenetsystems.net/dx/podcast_rss.cfm?stationCallSign=KUKA&chId=2947'

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
  '#8217': '\u2019',
  '#8216': '\u2018',
  '#8220': '\u201c',
  '#8221': '\u201d',
}

function decodeEntities(value) {
  return value.replace(/&(#?\w+);/g, (match, name) => {
    if (Object.prototype.hasOwnProperty.call(ENTITIES, name)) return ENTITIES[name]
    if (/^#\d+$/.test(name)) {
      const code = Number(name.slice(1))
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return match
  })
}

function unwrapCdata(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
}

/** Plain text from an RSS fragment: unwrap CDATA, drop markup, decode entities. */
function text(value) {
  return decodeEntities(unwrapCdata(value).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function tag(block, name) {
  const match = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))
  return match ? text(match[1]) : ''
}

function attributes(fragment) {
  const result = {}
  const pattern = /([\w:-]+)\s*=\s*"([^"]*)"/g
  let match
  while ((match = pattern.exec(fragment))) result[match[1].toLowerCase()] = decodeEntities(match[2])
  return result
}

/** Seconds from "01:30:01", "30:01" or a plain number of seconds. */
export function parseDuration(value) {
  if (!value) return 0
  const parts = String(value).trim().split(':').map(Number)
  if (parts.some((part) => !Number.isFinite(part))) return 0
  return Math.round(parts.reduce((total, part) => total * 60 + part, 0))
}

function imageFrom(block) {
  const itunes = block.match(/<itunes:image[^>]*href="([^"]+)"/i)
  if (itunes) return decodeEntities(itunes[1])
  const media = block.match(/<media:thumbnail[^>]*url="([^"]+)"/i)
  if (media) return decodeEntities(media[1])
  const image = block.match(/<image(?:\s[^>]*)?>([\s\S]*?)<\/image>/i)
  if (!image) return ''
  const inner = image[1]
  return /https?:\/\//.test(inner) && !/<url/i.test(inner) ? inner.trim() : tag(inner, 'url')
}

function audioFrom(block) {
  const enclosure = block.match(/<enclosure[^>]*>/i)
  if (enclosure) {
    const attrs = attributes(enclosure[0])
    if (attrs.url) return { url: attrs.url, type: attrs.type || '' }
  }
  const media = block.match(/<media:content[^>]*>/i)
  if (media) {
    const attrs = attributes(media[0])
    if (attrs.url) return { url: attrs.url, type: attrs.type || '' }
  }
  return { url: '', type: '' }
}

function isoDate(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

export function parseFeed(xml) {
  const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item>/gi) || []
  const seen = new Set()
  const episodes = []

  for (const item of items) {
    const audio = audioFrom(item)
    const guid = tag(item, 'guid') || audio.url
    const key = guid || `${tag(item, 'title')}-${tag(item, 'pubDate')}`
    if (!key || seen.has(key)) continue
    seen.add(key)

    episodes.push({
      id: key,
      title: tag(item, 'title') || 'Untitled episode',
      description: tag(item, 'description'),
      hosts: tag(item, 'artist') || tag(item, 'author'),
      durationSeconds: parseDuration(tag(item, 'duration') || tag(item, 'itunes:duration')),
      audioUrl: audio.url,
      audioType: audio.type,
      image: imageFrom(item),
      publishedAt: isoDate(tag(item, 'pubDate')),
    })
  }

  episodes.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1))

  return {
    show: {
      title: tag(xml, 'title') || 'Talk In the Morning on Retro Country',
      description: tag(xml, 'description'),
      cover: imageFrom(xml),
      link: tag(xml, 'link'),
      feedUrl: FEED_URL,
    },
    episodes,
  }
}

/**
 * Read the live feed. If the station's RSS host is down or slow, fall back to
 * the snapshot captured at build time so the app still plays.
 */
export async function getFeed({ timeoutMs = 8000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(FEED_URL, {
      signal: controller.signal,
      headers: { 'user-agent': 'RetroCountryPodcast/1.0 (+podcast player)', accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
      cf: { cacheTtl: 300, cacheEverything: true },
    })
    if (!response.ok) throw new Error(`Feed responded ${response.status}`)

    const feed = parseFeed(await response.text())
    if (!feed.episodes.length) throw new Error('Feed contained no episodes')
    return { ...feed, source: 'live' }
  } catch (error) {
    return { ...snapshot, source: 'snapshot' }
  } finally {
    clearTimeout(timer)
  }
}
