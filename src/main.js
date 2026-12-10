import './style.css'

const audio = new Audio()
audio.preload = 'metadata'

const PLAY_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>`
const PAUSE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1" fill="currentColor"/><rect x="13.4" y="5" width="3.6" height="14" rx="1" fill="currentColor"/></svg>`
const RATES = [1, 1.25, 1.5, 2]

const els = {
  tabs: document.querySelector('#show-tabs'),
  eyebrow: document.querySelector('#show-eyebrow'),
  title: document.querySelector('#show-title'),
  desc: document.querySelector('#show-desc'),
  cover: document.querySelector('#show-cover'),
  live: document.querySelector('#live-link'),
  rss: document.querySelector('#rss-link'),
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

// One entry per show: the feed it answered with plus its episode list.
const shows = new Map()
let current = 'morning'
let playing = ''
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

const shown = (id) => shows.get(id) || null
const episodesFor = (id) => shown(id)?.episodes || []
const currentEpisodes = () => episodesFor(current)
const activeRow = () => (playing === current ? activeIndex : -1)

function duration() {
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration
  return episodesFor(playing)[activeIndex]?.durationSeconds || 0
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
  const active = activeRow()
  rows.forEach((row, index) => {
    const isActive = index === active
    row.setAttribute('aria-current', String(isActive))
    row.querySelector('.row-play').innerHTML = isActive && !audio.paused ? PAUSE_ICON : PLAY_ICON
    row.querySelector('.now-pill').hidden = !isActive
  })
}

function updateDeck() {
  const episode = episodesFor(playing)[activeIndex]
  if (!episode) return
  els.deckTitle.textContent = episode.title
  els.deckSub.textContent = [episode.hosts, dateLabel(episode.publishedAt)].filter(Boolean).join(' · ')
  const art = episode.image || shown(playing)?.feed.show.cover
  if (art) els.deckArt.src = art
  els.deckArt.alt = `Artwork for ${episode.title}`
}

function reflectPlayState() {
  const isPlaying = !audio.paused && activeIndex >= 0
  const onCurrentShow = playing === current
  els.toggle.classList.toggle('is-playing', isPlaying)
  els.toggle.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play')
  els.heroPlay.querySelector('span').textContent = isPlaying && onCurrentShow
    ? 'Pause episode'
    : onCurrentShow && activeIndex === 0
      ? 'Resume episode'
      : 'Play latest episode'
  markActive()
  updateMediaSession()
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || activeIndex < 0) return
  const episode = episodesFor(playing)[activeIndex]
  if (!episode) return
  const show = shown(playing)?.feed.show
  navigator.mediaSession.metadata = new MediaMetadata({
    title: episode.title,
    artist: episode.hosts || 'Retro Country',
    album: show?.shortTitle || show?.title || 'Retro Country',
    artwork: episode.image ? [{ src: episode.image, sizes: '512x512' }] : [],
  })
  navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'
}

function playIndex(showId, index) {
  const episode = episodesFor(showId)[index]
  if (!episode) return
  if (showId === playing && index === activeIndex) {
    if (audio.paused) audio.play().catch(() => {})
    else audio.pause()
    return
  }

  playing = showId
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

function renderTabs() {
  for (const tab of els.tabs.querySelectorAll('.show-tab')) {
    const id = tab.dataset.show
    const isActive = id === current
    tab.classList.toggle('is-active', isActive)
    tab.setAttribute('aria-pressed', String(isActive))

    const meta = tab.querySelector('.show-tab-meta')
    const data = shown(id)
    if (!data) {
      if (meta.dataset.state !== 'error') meta.textContent = 'Loading…'
      continue
    }
    if (data.error) {
      meta.dataset.state = 'error'
      meta.textContent = 'Feed unavailable'
      continue
    }
    delete meta.dataset.state
    const saved = data.archive?.saved || 0
    meta.textContent = data.episodes.length
      ? `${data.episodes.length} ${data.episodes.length === 1 ? 'episode' : 'episodes'}${saved ? ` · ${saved} saved` : ''}`
      : 'Nothing published yet'
  }
}

function renderShow() {
  const data = shown(current)
  const feed = data?.feed
  const show = feed?.show

  els.eyebrow.textContent = show?.eyebrow || (current === 'power-hour' ? 'Retro Country Afternoons' : 'Retro Country Mornings')
  const title = show?.shortTitle || show?.title || (current === 'power-hour' ? "Larry Elizondo's Power Hour" : 'Talk In the Morning')
  els.title.textContent = title
  els.desc.textContent = show?.description || ''

  if (show?.cover) els.cover.src = show.cover
  els.cover.alt = `${title} cover art`
  if (show?.link) els.live.href = show.link
  if (show?.feedUrl) els.rss.href = show.feedUrl

  document.title = `${title} — Retro Country Podcasts`

  const episodes = currentEpisodes()
  els.factEpisodes.textContent = data ? String(episodes.length) : '—'
  const latest = episodes[0]
  els.factLatest.textContent = latest ? dateLabel(latest.publishedAt) : '—'
  els.factRuntime.textContent = latest ? runtime(latest.durationSeconds) : '—'
}

function renderEpisodes() {
  els.list.textContent = ''
  rows = []

  const episodes = currentEpisodes()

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
    row.addEventListener('click', () => playIndex(current, index))
    item.append(row)
    els.list.append(item)
    rows.push(row)
  })

  const data = shown(current)
  if (!data) {
    els.count.textContent = 'Loading the feed…'
    els.empty.hidden = true
    els.heroPlay.disabled = true
  } else if (data.error) {
    els.count.textContent = 'Feed unavailable'
    els.empty.hidden = false
    els.empty.textContent = "The station's feed didn't answer just now. Refresh in a moment, or listen live above."
    els.heroPlay.disabled = true
  } else {
    const saved = data.archive?.saved || 0
    els.count.textContent = episodes.length
      ? `${episodes.length} ${episodes.length === 1 ? 'episode' : 'episodes'}${saved ? ` · ${saved} saved here` : ''}`
      : 'Nothing published yet'
    els.empty.hidden = episodes.length > 0
    els.empty.textContent = 'No episodes in the feed right now. Check back after the next show airs.'
    els.heroPlay.disabled = episodes.length === 0
  }
  markActive()
}

function render() {
  renderTabs()
  renderShow()
  renderEpisodes()
  reflectPlayState()
}

function selectShow(id) {
  if (id === current) return
  current = id
  render()
}

// ---------- player wiring ----------

els.tabs.addEventListener('click', (event) => {
  const tab = event.target.closest('.show-tab')
  if (tab) selectShow(tab.dataset.show)
})

els.toggle.addEventListener('click', () => {
  if (activeIndex < 0) {
    playIndex(current, 0)
    return
  }
  if (audio.paused) audio.play().catch(() => {})
  else audio.pause()
})

els.heroPlay.addEventListener('click', () => {
  if (!currentEpisodes().length) return
  if (playing === current && activeIndex === 0 && !audio.paused) audio.pause()
  else playIndex(current, 0)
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
  const list = episodesFor(playing)
  if (activeIndex + 1 < list.length) playIndex(playing, activeIndex + 1)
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

async function loadShow(id) {
  try {
    const response = await fetch(`/api/feed?show=${encodeURIComponent(id)}`)
    if (!response.ok) throw new Error(`Feed request failed: ${response.status}`)
    const feed = await response.json()
    shows.set(id, {
      feed,
      episodes: (feed.episodes || []).filter((episode) => episode.audioUrl),
      archive: feed.archive || null,
    })
  } catch {
    shows.set(id, { feed: null, episodes: [], archive: null, error: true })
  }
  if (id === current) render()
  else renderTabs()
}

render()
loadShow('morning')
loadShow('power-hour')
