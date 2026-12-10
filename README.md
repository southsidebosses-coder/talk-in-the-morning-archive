# Retro Country podcasts — KUKA episode archive

A player for two shows from **Retro Country (KUKA)**, Corpus Christi:

- **Talk In the Morning on Retro Country** — the weekday morning show
- **Larry Elizondo's Power Hour** — the weekday two-hour show

The app keeps its own copies of each broadcast, so an episode is still there
after the station rotates it out of its podcast feed.

Live: <https://talk-in-the-morning-ync34x.freebuff.site>

## Why the archive exists

The station publishes one item per show at a time: after each broadcast it
overwrites the same file (`Morning.m4a`, `Pwr.m4a`) and replaces the single item
in that show's RSS feed. There is no back catalogue, and a missed day is gone.
This app therefore:

- copies each new broadcast into our own storage the first time it sees it,
- serves playback from that copy (never from the station's Icecast host),
- keeps a rolling **7 days** of episodes per show and drops older ones.

If a feed host is down or slow, the app still renders that show from a snapshot
captured at build time (`worker/feed-snapshot.js`).

## The feeds

| Show | Feed |
| --- | --- |
| Talk In the Morning | `…/dx/podcast_rss.cfm?stationCallSign=KUKA&chId=2947` |
| Larry Elizondo's Power Hour | `…/dx/podcast_rss.cfm?stationCallSign=KUKA` (no `chId`) |

The station's podcast API (`/cwa/scripts/getPodcastsJson.cfm?stationCallSign=KUKA`)
lists four channels: `0 Default`, `2947 Talk In the Morning on Retro Country`,
`3268 Texas Lunch Rush`, `3269 The Ride At 5 with Ed Ocanas` and
`3676 Larry Elizondo Power Hour`. The Power Hour channel `3676` carries the show
cover art but no items — its audio is published into the `Default` channel,
which is why the working feed is the one without a `chId`. Because that channel
can hold more than one show, the Power Hour reader keeps only items whose title
says "Power Hour" (`worker/shows.js`).

## The player

Two show tabs, each with its own title, cover art and episode list. The default
view is Talk In the Morning. Play and pause, back 15 s, forward 30 s, scrubbing,
1x / 1.25x / 1.5x / 2x speed, auto-advance to the next episode, lock-screen
metadata, and a link to listen live. Playback continues when you switch tabs.

## How it works

| Path | Purpose |
| --- | --- |
| `index.html` | Page shell: show tabs, hero, episode list, bottom player deck. |
| `src/main.js` | Feed loading per show, show switching, all player behaviour. |
| `src/style.css` | Styling. |
| `worker/index.js` | Worker entry: API routes, audio streaming, asset serving. |
| `worker/shows.js` | Show registry: feed URL, cover, storage folder, alarm limit. |
| `worker/feed.js` | Fetches and parses one show's RSS, with snapshot fallback. |
| `worker/archive.js` | Capture, completeness check, retention and index logic. |
| `worker/feed-snapshot.js` | Build-time feed snapshots used when a live feed fails. |
| `deploy.json` | Freebuff Sites deployment manifest. |

### Routes

- `GET /api/feed?show=<id>` — one show's details plus merged episodes (saved
  copies first, then anything live the archive has not captured yet). `show` is
  `morning` (default) or `power-hour`. The response also carries `shows` (the
  picker list) and `archive` (counts, `stallHours`, `newestArchivedAt`, `stalled`).
- `GET` / `HEAD /audio/<file>.m4a` — streams a saved morning episode.
- `GET` / `HEAD /audio/power-hour/<file>.m4a` — streams a saved Power Hour episode.
  Both support HTTP `Range` (206, 416) so seeking works.
- `POST /api/archive/check` — forced sync (retries even recently failed
  downloads) for every show. Requires the token.
- `/api/archive/cron` — sync without forcing, for every show; this is what the
  scheduler pings. Accepts `GET` or `POST`. Requires the token.
- `POST /api/archive/seed?version=<ts>` — uploads an episode that has already
  rotated out of the feed (raw audio as the request body). Add `&show=power-hour`
  for the Power Hour. Used to rescue a show before it disappeared.

Every state-changing route authenticates with a bearer token in the
`authorization` header. The token is never read from a query string, so it
cannot end up in access logs or referrers.

### Storage

Each show has its own folder and its own index in the `FILES` binding (Sites R2
bucket):

- `archive/index.json` — the morning index, retention bookkeeping, retry stamps
- `episodes/2026-12-10-1330-the-morning-wave-debbie.m4a`
- `power-hour/archive/index.json` — the Power Hour index
- `power-hour/episodes/2026-12-09-1530-larry-elizondo-power-hour.m4a`

The morning show keeps its original paths so the copies saved there stay
playable.

A capture is only indexed after three checks pass: the stored object is not
empty, its size matches the source's Content-Length, and the file is a whole
MP4. That last check walks the file's top-level boxes (`ftyp`, `moov`, `mdat`) in
storage and requires the chain to end exactly at the stored size, so a download
that stopped early is deleted instead of becoming playable — even when the stored
size happens to match what the server announced.

## Run locally

```sh
bun install      # or: npm ci
bun run dev      # or: npm run dev
```

Open <http://localhost:3000>. The dev server adds middleware that mirrors the
Worker: `/api/feed?show=…`, `/audio/…` and the archive routes all work, with the
R2 bucket swapped for the local `seeds/` folder (git-ignored). No token or
Cloudflare account is needed for local work, and a fresh clone starts with an
empty archive — `/api/feed` will list only what the live feeds currently offer.

In dev, capture runs from the archive routes; call
`POST /api/archive/cron?show=power-hour` on the dev server.

## Build

```sh
bun run build
```

Outputs static assets to `dist/`, which the Worker serves through the platform's
`ASSETS` binding.

## Deploy

Publish with Freebuff Sites using `deploy.json` (entrypoint `worker/index.js`,
compatibility date `2026-11-11`, assets from `./dist`). Two things must exist on
the site:

1. a **`FILES`** R2 bucket binding — without it `/api/feed` still works but
   reports `enabled: false` and nothing is archived;
2. an **`ARCHIVE_TOKEN`** secret — the same value the scheduler uses.

`deploy.json` carries no cron or trigger settings; the schedule lives in GitHub
Actions (below). The platform caps a single stored object at 100 MB, which is
well above either show (about 21 MB for the morning show, 28 MB for the Power
Hour).

## Scheduled capture

`.github/workflows/archive-cron.yml` runs a few times a day and on demand from
the Actions tab, calling `POST /api/archive/cron` with the token in the
`authorization` header. One ping captures both shows. To enable it in a fork or
a new repo, add one repository secret under Settings -> Secrets and variables ->
Actions:

- `ARCHIVE_TOKEN` — the same token stored on the site.

Optional repository variable: `ARCHIVE_URL` (defaults to the live URL above).

### Why the schedule looks the way it does

Talk In the Morning posts at about 13:30 UTC and Larry Elizondo's Power Hour at
about 15:30 UTC, Monday to Friday. The station keeps exactly one item per show:
the next post overwrites the file. So each episode only has to be caught
somewhere inside a ~24-hour window, and one successful run in that window is
enough — the exact minute does not matter.

GitHub's scheduler, though, does not honour short intervals. This workflow
originally ran on `*/10` — 1,008 triggers a week — and the repository still
received only **8 scheduled runs in 62 hours**, roughly one every 5-9 hours and
none of them on a ten-minute boundary, because `schedule` events are delayed and
dropped when Actions is busy. (The start of every hour is the worst time, which
is why none of these pings land on `:00`.) More triggers buy nothing.

So the schedule places a few pings where they can actually catch something —
34 runs a week, none on the hour:

| UTC | Days | Job |
| --- | --- | --- |
| 12:45 | Mon-Fri | Last chance to save the morning episode before the next post replaces it; covers the Power Hour in summer time |
| 13:35 | Mon-Fri | A few minutes after the morning show appears; covers the Power Hour in summer time |
| 15:40 | Mon-Fri | A few minutes after the Power Hour appears in winter time |
| 18:40 | Mon-Fri | Evening retry, still inside the same windows |
| 23:20 | daily | Safety net for a late publish or a delayed schedule event |
| 06:20 | daily | Morning safety net, and the only pings on Saturday and Sunday |

Both shows post at 07:30 Central (morning) and after the 07:30-09:30 Central
Power Hour slot, which is 13:30 and 15:30 UTC in winter and 12:30 and 14:30 UTC
in summer. The pings bracket both offsets.

GitHub also silently disables scheduled workflows in a public repository after
60 days without repository activity, so an occasional commit here is what keeps
capture running.

### The stall alarm

The ping alone only fails on connection or auth errors — a station that stops
publishing, or downloads that keep failing, still answers 200 with
`"added": []`. So a second step reads `/api/feed?show=…` for each show and fails
the run when that show's newest archived episode is older than its limit
(served as `archive.stallHours` from `worker/shows.js`), or when no episodes are
saved at all. A stalled archive becomes an ordinary failed run and GitHub's
failure notification.

The morning limit is **80 hours**: the morning show posts Monday to Friday, so
Friday to Monday is the longest normal gap (72 h), checked against the saved
copies from 4-10 December 2026.

The Power Hour limit is also **80 hours**, measured over its feed: one item per
weekday at about 15:30 UTC, so its longest normal gap is the same 72-hour
Friday-to-Monday stretch, with the same 8-hour margin.

Run it by hand with the same call the workflow makes (see the workflow file for
the header it sends), or use the Actions tab and the workflow dispatch button.

## Notes

- Audio, cover art and show metadata belong to KUKA / Retro Country; the podcast
  feeds are public. This is a personal time-shifting archive, not a
  re-publication of the shows.
- Storage stays roughly 150 MB for the morning show plus about 200 MB for the
  Power Hour at one episode a day for 7 days.
