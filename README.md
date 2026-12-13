# KhelScores

**Live football, cricket, NBA, tennis and chess scores, pushed to the browser as they happen.**

**[khelscores.com](https://khelscores.com)** · Node.js · Express 5 · WebSockets · PostgreSQL · Drizzle · React 19 · self-hosted

<!-- Add a screenshot or GIF of a live match updating: docs/screenshot.png -->

KhelScores pulls scores from five sports data providers, saves them in one
format, and pushes every change to the browsers watching that match over
WebSockets. The providers are on free plans with tight limits (as low as 100
requests a day), and their data is often late, stale or inconsistent. Most of
the engineering here goes into making that data reliable without spending
more requests than the plans allow.

I designed, built, deployed and run it on my own server.

---

## What it does

- **Live scores in five sports**: European and Brazilian football; international
  and domestic cricket (Tests, ODIs, T20s); the NBA; main-tour tennis (Slams,
  Masters 1000s, 500s); and top-tier chess events (the World Championship, the
  London Chess Classic…)
- **Real-time updates**: scores, match status and a live updates feed ("Goal!
  Liverpool 22'", "Wicket! India 213/4", "Set 1 to Sinner 6–4") are pushed to
  each match's viewers the moment the server sees them
- **Match pages** with live updates, cricket scorecards, NBA quarter-by-quarter
  scores, football head-to-head records and league positions
- **Tables**: football league tables and top scorers, cricket points tables
  split by group, NBA conference standings and playoff series
- **My sports**: visitors choose the sports they follow and the live list is
  grouped by sport, saved in the browser with no account needed

## Architecture

```mermaid
flowchart LR
    subgraph Providers["Data providers (free plans)"]
        FD["football-data.org<br/>10 req/min"]
        CD["CricketData.org<br/>2,000 req/day"]
        BDL["BALLDONTLIE (NBA)<br/>5 req/min"]
        LTA["Live Tennis API<br/>100 req/day"]
        LI["Lichess broadcasts<br/>no key"]
    end

    subgraph Server["Node.js server (systemd)"]
        A["Provider adapters<br/>one row format for every sport"]
        J["Sync jobs<br/>adaptive polling, request budgets"]
        E["Change detection<br/>diff → feed lines"]
        API["REST API<br/>Express 5"]
        WS["WebSocket server<br/>per-match subscriptions"]
    end

    DB[("PostgreSQL<br/>matches · commentary · tables")]
    NG["Nginx<br/>TLS, HTTP/2, static files"]
    B["React client<br/>TanStack Query + live socket"]

    FD & CD & BDL & LTA & LI --> A --> J
    J --> DB
    J --> E --> DB
    E -- score_update / commentary --> WS
    API --> DB
    B -- HTTPS --> NG --> API
    B <-- wss --> NG <--> WS
```

- **Adapters** (`src/providers/`) turn each provider's format into a `matches`
  row. Sport-specific extras (cricket innings, tennis sets, the NBA quarter
  clock, chess colours and ratings) go in a `details` JSONB column, so adding
  a sport needs no schema migration.
- **Sync jobs** (`src/jobs/`) poll each provider at its own pace, and one
  shared save path inserts or updates rows and reports what changed.
- **Change detection** (`src/live/match-events.js`) compares a match before
  and after each sync and writes the feed lines. The free plans only send
  scores, not events.
- **WebSockets** (`src/ws/server.js`): clients subscribe to the matches on
  screen and get only those updates. Ping/pong heartbeats drop dead
  connections.

## Engineering highlights

### Running five providers on free plans

Every provider has a different limit, so every sync job paces itself.

- **Tennis (100 requests a day):** while a match is on, the gap between syncs
  is set so the day's remaining requests last until midnight UTC (10 to 60
  minutes). When nothing is on, it sleeps until just before the next match.
  10 requests are kept back for final results. The count is saved to disk, so
  a restart doesn't reset it.
- **Cricket (2,000 a day):** every 3 minutes while a match is live and up to
  15 minutes otherwise, slowing further when the day's requests run low.
  Points tables are refreshed only after a new result.
- **NBA (5 a minute):** requests are spaced 20 seconds apart. Games are
  checked every 30 seconds while one is on and every 10 minutes otherwise.
- **Startup safety:** background jobs start only once the server is
  listening. If the port is taken, the process exits before spending any
  requests, so a crash loop under systemd can't use up a day's limit.

### Data that is late, stale or wrong

- **A 6-minute delay, found from the data.** Goal minutes in the feed were
  about 5 minutes off. Across 50 matches, the "Kick-off" line arrived a median
  of 6 minutes after the scheduled time, and "Full time" about 117 minutes
  in. So the provider reports everything about 6 minutes late, and
  events are now dated that much before we saw them.
- **A match clock the provider doesn't send.** The free football plan gives
  only "in play" or "half-time", and even those aren't reliable: some matches
  stayed "in play" through half-time, others restarted 50 minutes in. The
  clock is estimated from the usual shape of a match and uses the provider's
  status only where it fits (`src/live/football-clock.js`).
- **Stale cached responses.** The provider sometimes served an old copy of a
  match. Man City v Fulham went back to 0–0 "not started" several times
  mid-match, repeating the goal in the feed each time. Responses older than
  the last saved change are now ignored.
- **Matches that "restart" hours later.** São Paulo v Fluminense was reported
  live again 7 times, 12 hours after full time. A match finished over an hour
  ago now stays finished.
- **Names that don't match across endpoints.** Cricket team names differ in
  case ("Jammu And Kashmir") and form ("Hong Kong China" / "Hong Kong").
  Lookups match case-insensitively and by unique prefix.

### Building what the free plans leave out

- **NBA standings and playoffs** are worked out from game results, since the
  standings endpoint is on a paid plan: win %, games behind, home and away
  records, last 10, streak, a head-to-head tie-break, and playoff series with
  the play-in found from seeds 7–10 (`src/live/nba-standings.js`).
- **Cricket group tables:** the provider's points table lists every team
  alphabetically with no groups. Groups are recovered from match names
  ("Elite Group B") and the table is split into one per group.
- **Tennis results:** finished-match listings are a paid feature. Matches that
  drop out of the live list are looked up one at a time by id instead.

### Production operations

- Self-hosted on a VPS: Nginx (TLS, HTTP/2, static client, WebSocket proxy),
  Node under systemd, and PostgreSQL listening only on localhost
  ([deploy/README.md](deploy/README.md))
- One-command deploys (`deploy/deploy.sh`) and graceful shutdown: in-flight
  requests finish, WebSocket clients are told to reconnect, and the database
  pool closes
- `GET /health` reports the database and each sync's last success, and marks
  the service *degraded* when scores go stale
- Bot protection and rate limiting on HTTP and WebSocket connections (Arcjet,
  express-rate-limit), admin routes behind an API key, and APM monitoring
- No secrets in the repository: every key comes from the environment

## Testing

**215 tests** on Node's built-in test runner (`npm test`):

- Unit tests for every adapter, built on **recorded real API responses**
  (`tests/fixtures/`), so the edge cases come from actual data
- The football clock, feed lines, NBA standings and tie-breaks, cricket group
  splitting, and the request budgets
- End-to-end tests (`tests/api.test.js`) that start the real server and check
  every HTTP route and the WebSocket protocol against a real database,
  deleting what they create

## API

| Method | Path | |
|---|---|---|
| GET | `/matches?view=current` | Live, then upcoming (two weeks ahead), then latest results |
| GET | `/matches/:id` | One match |
| GET | `/matches/:id/commentary` | The match's live updates feed |
| GET | `/matches/:id/scorecard` | Cricket scorecard |
| GET | `/matches/:id/head2head` | Last meetings (football) |
| GET | `/competitions`, `/competitions/:code` | Tables and top scorers |
| GET | `/health` | Database and sync status |
| POST / PATCH | `/matches`, `/matches/:id/score`, `/matches/:id/commentary` | Manual matches (admin key) |

**WebSocket** `/ws`: send `{ "type": "subscribe", "matchId": 42 }` and you get
`score_update` and `commentary` messages for that match.
`{ "type": "unsubscribe", "matchId": 42 }` stops them.

## Running it locally

Requires Node 20+ and PostgreSQL.

```bash
npm install && npm --prefix client install
# create .env with the variables below
npm run db:migrate
npm run dev          # API and WebSocket on :8000
npm run dev:client   # the site on :5173, proxying to :8000
```

| Variable | |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `ADMIN_API_KEY` | For the admin routes |
| `FOOTBALL_DATA_API_KEY`, `CRICKETDATA_API_KEY`, `BALLDONTLIE_API_KEY`, `LIVE_TENNIS_API_KEY` | One per provider. Each sync is skipped without its key. Chess needs none (`CHESS_SYNC=off` turns it off). |
| `ARCJET_KEY` | Bot protection |
| `PORT`, `HOST` | Default `8000`, all interfaces |

Use your own provider keys for development. Sharing production's keys means
sharing its daily limits.

## Project layout

```
src/
  providers/   one adapter per data provider
  jobs/        sync jobs and their schedules
  live/        football clock, feed lines, NBA standings
  routes/      REST API
  ws/          WebSocket server
  db/          Drizzle schema (migrations in drizzle/)
client/src/    React app: components/, lib/ (per-sport display logic), live/ (socket hooks)
tests/         unit and end-to-end tests, recorded API responses in fixtures/
deploy/        systemd unit, Nginx config, deploy script
```

---

Built by **Vignesh**. Feedback and questions are welcome via issues.
