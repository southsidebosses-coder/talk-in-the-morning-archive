# Talk In the Morning — Retro Country episode archive

A player for **Talk In the Morning on Retro Country** (KUKA) that keeps its own
copies of each broadcast, so an episode is still there after the station rotates
it out of its podcast feed.

Live: <https://talk-in-the-morning-ync34x.freebuff.site>

## Why the archive exists

The station publishes one item at a time: every morning around 13:30 GMT it
overwrites the same `Morning.m4a` and replaces the single item in its RSS feed.
There is no back catalogue, and a missed day is gone. This app therefore:

- copies each new broadcast into our own storage the first time it sees it,
- serves playback from that copy (never from the station's Icecast host),
- keeps a rolling **7 days** of episodes and drops older ones.

If the feed host is down or slow, the app still renders from a snapshot captured
at build time (`worker/feed-snapshot.js`).

## The player

Episode list with saved-copy/live labels, play and pause, back 15 s, forward
30 s, scrubbing, 1× / 1.25× / 1.5× / 2× speed, auto-advance to the next episode,
lock-screen metadata, and a link to listen live.

## How it works

| Path | Purpose |
| --- | --- |
| `index.html` | Page shell: hero, episode list, bottom player deck. |
| `src/main.js` | Feed loading, episode rendering, all player behaviour. |
| `src/style.css` | Styling. |
| `worker/index.js` | Worker entry: API routes, audio streaming, asset serving. |
| `worker/feed.js` | Fetches and parses the station RSS feed, with snapshot fallback. |
| `worker/archive.js` | Capture, retention and index logic, shared by Worker and dev server. |
| `worker/feed-snapshot.js` | Build-time feed snapshot used when the live feed fails. |
| `deploy.json` | Freebuff Sites deployment manifest. |

### Routes

- `GET /api/feed` — show details plus merged episodes (saved copies first, then
  anything live the archive has not captured yet). Triggers a capture in the
  background when a new broadcast appears.
- `GET` / `HEAD /audio/<file>.m4a` — streams our stored copy, with HTTP `Range`
  support (`206`, `416`) so seeking works.
- `POST /api/archive/check` — forced sync (Housekeeping: retries even recently
  failed downloads). Requires the token.
- `/api/archive/cron` — sync without forcing; this is what the scheduler pings.
  Accepts `GET` or `POST`. Requires the token.
- `POST /api/archive/seed?version=<ts>` — uploads an episode that has already
  rotated out of the feed (raw audio as the request body). Used once, to rescue a
  show before it disappeared.

Every state-changing route authenticates with `authorization: Bearer
$ARCHIVE_TOKEN`. The token is **only** read from that header, never from a query
string, so it cannot end up in access logs or referrers.

### Storage

Episodes live in the `FILES` binding (Sites R2 bucket):

- `archive/index.json` — the episode index, retention bookkeeping and retry stamps
- `episodes/2026-12-03-1330-the-morning-wave-debbie.m4a` — one file per broadcast

A capture is only indexed after the stored object is non-empty and its size
matches the source's `Content-Length`, so a half-downloaded file never becomes
playable.

## Run locally

```sh
bun install      # or: npm ci
bun run dev      # or: npm run dev
```

Open <http://localhost:3000>. The dev server adds middleware that mirrors the
Worker: `/api/feed`, `/audio/…` and the archive routes all work, with the R2
bucket swapped for the local `seeds/` folder (git-ignored). No token or Cloudflare
account is needed for local work, and a fresh clone starts with an empty archive —
`/api/feed` will list only what the live feed currently offers.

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
well above a normal morning show (about 21 MB).

## Scheduled capture

`.github/workflows/archive-cron.yml` runs a few times a day and on demand from
the Actions tab, calling `POST /api/archive/cron` with the token in the
`authorization` header. To enable it in a fork or a new repo, add one repository
secret under **Settings → Secrets and variables → Actions**:

- `ARCHIVE_TOKEN` — the same token stored on the site.

Optional repository variable: `ARCHIVE_URL` (defaults to the live URL above).

### Why the schedule looks the way it does

The show posts at about 13:30 UTC, Monday to Friday, and the station keeps
exactly one item: the next morning's post overwrites the file. So each episode
only has to be caught somewhere inside a ~24-hour window, and one successful run
in that window is enough — the exact minute does not matter.

GitHub's scheduler, though, does not honour short intervals. This workflow
originally ran on `*/10` — 1,008 triggers a week — and the repository still
received only **8 scheduled runs in 62 hours**, roughly one every 5–9 hours and
none of them on a ten-minute boundary, because `schedule` events are delayed and
dropped when Actions is busy. (The start of every hour is the worst time, which
is why none of these pings land on `:00`.) More triggers buy nothing.

So the schedule places a few pings where they can actually catch something —
34 runs a week, none on the hour:

| UTC | Days | Job |
| --- | --- | --- |
| 12:45 | Mon–Fri | Last chance to save the current episode before the next post replaces it |
| 13:35 | Mon–Fri | A few minutes after the new show normally appears |
| 15:20 | Mon–Fri | Retry a same-day capture that was slow or half-downloaded |
| 18:40 | Mon–Fri | Evening retry, still inside the same window |
| 23:20 | daily | Safety net for a late publish or a delayed schedule event |
| 06:20 | daily | Morning safety net, and the only pings on Saturday and Sunday |

Two pings bracket the publish because the station's 08:30 Eastern post is 13:30
UTC in winter and 12:30 UTC in summer; 12:45 and 13:35 cover either.

GitHub also silently disables scheduled workflows in a public repository after
60 days without repository activity, so an occasional commit here is what keeps
capture running.

The workflow also carries a **stall alarm**. The ping alone only fails on
connection or auth errors — a station that stops publishing, or downloads that
keep failing, still answers `200` with `"added": []`. So a second step reads
`/api/feed` and fails the run when the newest archived episode is more than **80
hours** old (roughly three missed weekday broadcasts, which tolerates the
Friday-to-Monday gap) or when no episodes are saved at all. A stalled archive
becomes an ordinary failed run and GitHub's failure notification.

Run it by hand:

```sh
curl -fsS -X POST -H "authorization: Bearer $ARCHIVE_TOKEN" \
  https://talk-in-the-morning-ync34x.freebuff.site/api/archive/cron
```

## Notes

- Audio, cover art and show metadata belong to KUKA / Retro Country; the podcast
  feed is public. This is a personal time-shifting archive, not a re-publication
  of the show.
- Storage stays roughly 150 MB at one episode a day for 7 days.
