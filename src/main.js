import './style.css'

const audio = new Audio()
audio.preload = 'metadata'

const PLAY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`
const RATES = [1, 1.25, 1.5, 2]

const els = {
  title: document.querySelector('#show-title'),
  desc: document.querySelector('#show-desc'),
  cover: document.querySelector('#show-cover'),
  live: document.querySelector('#live-link'),
  heroPlay: document.querySelector('#hero-play'),
  factEpisodes: document.querySelector('#fact-episodes'),
  factLatest: document.querySelector('#fact-latest'),
  factRuntime: document.querySelector('#fact-runtime'),
  count: document.querySelector('#episode-count'),
  list: document.querySelector('#episode-list'),
  empty: document.querySelector('#empty'),
  player: document.querySelector('#player'),
  deckTitle: document.querySelector('#deck-title'),
  deckSub: document.querySelector('#deck-sub'),
  deckArt: document.querySelector('#deck-art'),
  toggle: document.querySelector('#toggle'),
  back: document.querySelector('#back'),
  forward: document.querySelector('#forward'),
  speed: document.querySelector('#speed'),
  seek: document.querySelector('#seek'),
  current: document.querySelector('#current-time'),
  total: document.querySelector('#total-time'),
}

let episodes = []
let archiveInfo = null
let activeIndex = -1
let rateIndex = 0
let scrubbing = false
let rows = []

const clock = (seconds) => {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
}

const runtime = (seconds) => {
  if (!seconds) return '—'
  const minutes = Math.max(1, Math.round(seconds / 60))
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (!hours) return `${minutes} min`
  return rest ? `${hours}h ${rest}m` : `${hours}h`
}

const dateLabel = (iso) => {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date)
}

const escape = (value = '') =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

function duration() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration
  return episodes[activeIndex]?.durationSeconds || 0
}

function paintProgress() {
  const total = duration()
  const position = Number(els.seek.value) || 0
  els.seek.style.setProperty('--progress', `${total ? Math.min(100, (position / total) * 100) : 0}%`)
  els.current.textContent = clock(position)
  els.total.textContent = clock(total)
}

function setSeekBounds() {
  const total = duration()
  els.seek.max = String(total || 100)
  els.seek.value = String(Math.min(audio.currentTime || 0, total || 0))
  paintProgress()
}

function markActive() {
  rows.forEach((row, index) => {
    const isActive = index === activeIndex
    row.setAttribute('aria-current', String(isActive))
    row.querySelector('.row-play').innerHTML = isActive && !audio.paused
      ? `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1" fill="currentColor"/><rect x="13.4" y="5" width="3.6" height="14" rx="1" fill="currentColor"/></svg>`
      : PLAY_ICON
    row.querySelector('.now-pill').hidden = !isActive
  })
}

function updateDeck() {
  const episode = episodes[activeIndex]
  if (!episode) return
  els.deckTitle.textContent = episode.title
  els.deckSub.textContent = [episode.hosts, dateLabel(episode.publishedAt)].filter(Boolean).join(' · ')
  if (episode.image) els.deckArt.src = episode.image
  els.deckArt.alt = `Artwork for ${episode.title}`
}

function reflectPlayState() {
  const playing = !audio.paused && activeIndex >= 0
  els.toggle.classList.toggle('is-playing', playing)
  els.toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play')
  els.heroPlay.querySelector('span').textContent = playing
    ? 'Pause episode'
    : activeIndex === 0
      ? 'Resume episode'
      : 'Play latest episode'
  markActive()
  updateMediaSession()
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || activeIndex < 0) return
  const episode = episodes[activeIndex]
  navigator.mediaSession.metadata = new MediaMetadata({
    title: episode.title,
    artist: episode.hosts || 'Retro Country',
    album: 'Talk In the Morning',
    artwork: episode.image ? [{ src: episode.image, sizes: '512x512' }] : [],
  })
  navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'
}

function playIndex(index) {
  const episode = episodes[index]
  if (!episode) return
  if (index === activeIndex) {
    if (audio.paused) audio.play().catch(() => {})
    else audio.pause()
    return
  }

  activeIndex = index
  audio.src = episode.audioUrl
  audio.playbackRate = RATES[rateIndex]
  audio.load()
  updateDeck()
  setSeekBounds()
  reflectPlayState()
  els.player.hidden = false
  document.body.classList.add('has-player')
  audio.play().catch(() => {
    els.deckSub.textContent = "Couldn't start this audio — try again or open the station player."
  })
}

function step(seconds) {
  if (activeIndex < 0) return
  const total = duration()
  audio.currentTime = Math.max(0, Math.min(total || Infinity, audio.currentTime + seconds))
  els.seek.value = String(audio.currentTime)
  paintProgress()
}

function renderEpisodes() {
  els.list.textContent = ''
  rows = []

  episodes.forEach((episode, index) => {
    const item = document.createElement('li')
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'episode-row'
    row.innerHTML = `
      <span class="row-play">${PLAY_ICON}</span>
      <span>
        <span class="row-kicker">
          <span>${index === 0 ? 'Latest' : `Episode ${episodes.length - index}`}</span>
          <span>${dateLabel(episode.publishedAt)}</span>
          <span class="now-pill" hidden>Now playing</span>
        </span>
        <span class="row-title">${escape(episode.title)}</span>
        <span class="row-meta">${[episode.hosts ? escape(episode.hosts) : '', episode.archived ? 'Saved copy' : 'Live from station'].filter(Boolean).join(' · ')}</span>
      </span>
      <span class="row-length">${episode.durationSeconds ? clock(episode.durationSeconds) : '—'}</span>
    `
    row.addEventListener('click', () => playIndex(index))
    item.append(row)
    els.list.append(item)
    rows.push(row)
  })

  const saved = archiveInfo?.saved || 0
  els.count.textContent = episodes.length
    ? `${episodes.length} ${episodes.length === 1 ? 'episode' : 'episodes'}${saved ? ` · ${saved} saved here` : ''}`
    : 'Nothing published yet'
  els.empty.hidden = episodes.length > 0
  els.heroPlay.disabled = episodes.length === 0
  markActive()
}

function renderShow(feed) {
  const title = feed.show?.title || 'Talk In the Morning on Retro Country'
  const shortTitle = title.split(/\s+on\s+/i)[0] || title
  els.title.textContent = shortTitle
  document.title = `${title} — Podcast`

  const description = (feed.show?.description || '').trim()
  if (description.length > 24) els.desc.textContent = description

  if (feed.show?.cover) els.cover.src = feed.show.cover
  if (feed.show?.link) els.live.href = feed.show.link

  els.factEpisodes.textContent = String(episodes.length)
  const latest = episodes[0]
  els.factLatest.textContent = latest ? dateLabel(latest.publishedAt) : '—'
  els.factRuntime.textContent = latest ? runtime(latest.durationSeconds) : '—'
}

// ---------- player wiring ----------

els.toggle.addEventListener('click', () => {
  if (activeIndex < 0) {
    playIndex(0)
    return
  }
  if (audio.paused) audio.play().catch(() => {})
  else audio.pause()
})

els.heroPlay.addEventListener('click', () => {
  if (episodes.length) playIndex(activeIndex === 0 ? 0 : 0)
})

els.back.addEventListener('click', () => step(-15))
els.forward.addEventListener('click', () => step(30))

els.speed.addEventListener('click', () => {
  rateIndex = (rateIndex + 1) % RATES.length
  audio.playbackRate = RATES[rateIndex]
  els.speed.textContent = `${RATES[rateIndex]}×`
})

els.seek.addEventListener('pointerdown', () => {
  scrubbing = true
})
els.seek.addEventListener('input', () => {
  const total = duration()
  els.seek.style.setProperty('--progress', `${total ? (Number(els.seek.value) / total) * 100 : 0}%`)
  els.current.textContent = clock(Number(els.seek.value))
})
els.seek.addEventListener('change', () => {
  audio.currentTime = Number(els.seek.value)
  scrubbing = false
  paintProgress()
})
window.addEventListener('pointerup', () => {
  if (scrubbing) scrubbing = false
})

audio.addEventListener('loadedmetadata', setSeekBounds)
audio.addEventListener('timeupdate', () => {
  if (scrubbing) return
  els.seek.value = String(audio.currentTime)
  paintProgress()
})
audio.addEventListener('play', reflectPlayState)
audio.addEventListener('pause', reflectPlayState)
audio.addEventListener('playbackratechange', () => {
  els.speed.textContent = `${audio.playbackRate}×`
})
audio.addEventListener('ended', () => {
  if (activeIndex + 1 < episodes.length) playIndex(activeIndex + 1)
  else {
    audio.currentTime = 0
    setSeekBounds()
    reflectPlayState()
  }
})

document.addEventListener('keydown', (event) => {
  if (event.target.closest('button, a, input, textarea, select')) return
  if (event.code === 'Space') {
    event.preventDefault()
    els.toggle.click()
  }
})

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => audio.play().catch(() => {}))
  navigator.mediaSession.setActionHandler('pause', () => audio.pause())
  navigator.mediaSession.setActionHandler('seekbackward', () => step(-15))
  navigator.mediaSession.setActionHandler('seekforward', () => step(30))
}

// ---------- load ----------

async function load() {
  try {
    const response = await fetch('/api/feed')
    if (!response.ok) throw new Error(`Feed request failed: ${response.status}`)
    const feed = await response.json()
    archiveInfo = feed.archive || null
    episodes = (feed.episodes || []).filter((episode) => episode.audioUrl)
    renderShow(feed)
    renderEpisodes()
  } catch {
    els.count.textContent = 'Feed unavailable'
    els.empty.hidden = false
    els.empty.textContent = "The station's feed didn't answer just now. Refresh in a moment, or listen live above."
  }
}

load()
