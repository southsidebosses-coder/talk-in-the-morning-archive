// Every show the app serves. Each entry has its own feed, its own folder in
// storage and its own index, so one broken source never touches the other show.
//
// Storage layout:
//   morning      archive/index.json          episodes/<file>.m4a
//   power-hour   power-hour/archive/index.json   power-hour/episodes/<file>.m4a
//
// The morning show keeps its original paths so the episodes already saved there
// stay playable.

export const SHOWS = [
  {
    id: 'morning',
    title: 'Talk In the Morning on Retro Country',
    shortTitle: 'Talk In the Morning',
    eyebrow: 'Retro Country Mornings',
    description:
      'The morning show from Retro Country, saved for whenever you feel like starting your day over.',
    cover:
      'https://cdnrf.securenetsystems.net/file_radio/stations_large/KUKA/podcasts/c2947/coverArt.png',
    feedUrl:
      'https://radio.securenetsystems.net/dx/podcast_rss.cfm?stationCallSign=KUKA&chId=2947',
    indexKey: 'archive/index.json',
    audioPrefix: 'episodes/',
    audioPath: '/audio/',
    // Weekday post at about 13:30 UTC. Friday to Monday is the longest normal
    // gap (72 h), so 80 h leaves a margin without hiding a real stall.
    stallHours: 80,
  },
  {
    id: 'power-hour',
    title: "Larry Elizondo's Power Hour",
    shortTitle: "Larry Elizondo's Power Hour",
    eyebrow: 'Retro Country Afternoons',
    description:
      'Larry Elizondo’s two-hour show from Retro Country, saved so you can start it whenever you like.',
    // The show has its own channel page and cover art (3676), but the station
    // publishes the audio into its "Default" podcast channel, so the working
    // feed is the one with no chId. The 3676 feed exists and is empty.
    cover:
      'https://cdnrf.securenetsystems.net/file_radio/stations_large/KUKA/podcasts/c3676/coverArt.jpg',
    feedUrl: 'https://radio.securenetsystems.net/dx/podcast_rss.cfm?stationCallSign=KUKA',
    // The Default channel can carry more than one show, so keep only the items
    // that belong to the Power Hour.
    accepts: (episode) => /power\s*hour/i.test(episode.title || ''),
    indexKey: 'power-hour/archive/index.json',
    audioPrefix: 'power-hour/episodes/',
    audioPath: '/audio/power-hour/',
    // Measured over the feed: one item per weekday at about 15:30 UTC. Friday to
    // Monday is the longest normal gap (72 h), so 80 h leaves the same margin
    // the morning show uses.
    stallHours: 80,
  },
]

export const DEFAULT_SHOW = 'morning'

export function showById(id) {
  return SHOWS.find((show) => show.id === id) || null
}

/** Public metadata for the show picker. */
export function showList() {
  return SHOWS.map((show) => ({
    id: show.id,
    title: show.title,
    shortTitle: show.shortTitle,
    eyebrow: show.eyebrow,
    cover: show.cover,
    feedUrl: show.feedUrl,
  }))
}
