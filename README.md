<div align="center">

# ⚡ KhelScores

**Live football, cricket, NBA, tennis and chess scores, pushed to your browser the moment they change.**

[![Live site](https://img.shields.io/badge/live-khelscores.com-16a34a?style=for-the-badge)](https://khelscores.com)

![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![WebSockets](https://img.shields.io/badge/WebSockets-ws-4f46e5)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-4169E1?logo=postgresql&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Tailwind](https://img.shields.io/badge/Tailwind-4-06B6D4?logo=tailwindcss&logoColor=white)
![Tests](https://img.shields.io/badge/tests-216%20passing-16a34a)

<!-- Add a screenshot or GIF of a live match updating: docs/screenshot.png -->

</div>

KhelScores pulls scores from five sports data providers, saves them in one
format, and pushes every change over WebSockets to the browsers watching that
match. The providers are on free plans with tight limits (as low as 100
requests a day), and their data is often late, stale or inconsistent. Most of
the engineering here goes into making that data reliable without spending
more requests than the plans allow.

I designed, built, deployed and run it on my own server.

**Contents:** [Features](#features) · [Architecture](#architecture) ·
[Engineering highlights](#engineering-highlights) · [Testing](#testing) ·
[API](#api) · [Running locally](#running-it-locally) · [Layout](#project-layout)

---

## Features

| | |
|---|---|
| ⚽ **Football** | Premier League, La Liga, Serie A, Bundesliga, Ligue 1, Eredivisie, Primeira Liga, Championship, Champions League, Brasileirão and Libertadores, with an estimated match clock, league tables, top scorers and head-to-head records |
| 🏏 **Cricket** | Tests, ODIs and T20s, international and domestic, with full scorecards and points tables split by group |
| 🏀 **NBA** | Quarter-by-quarter scores, conference standings and playoff series |
| 🎾 **Tennis** | Main-tour Slams, Masters 1000s and 500s, set by set |
| ♟️ **Chess** | Top-tier events (the World Championship, the London Chess Classic…), game by game, with titles and ratings |

- **Real-time updates:** scores, match status and a live updates feed ("Goal!
  Liverpool 22'", "Wicket! India 213/4", "Set 1 to Sinner 6–4") reach each
  match's viewers the moment the server sees them
- **Match pages** with the live feed, scorecards and sport-specific details
- **My sports:** visitors choose the sports they follow, and the live list is
  grouped by sport. The choice is saved in the browser, with no account needed
- **Resilient connection:** the client reconnects with jittered backoff,
  re-subscribes, refetches anything it missed, and shows its connection state

## Architecture

### System overview

```mermaid
flowchart LR
    subgraph P["Data providers (free plans)"]
        direction TB
        FD["⚽ football-data.org<br/><i>10 req/min</i>"]
        CD["🏏 CricketData.org<br/><i>2,000 req/day</i>"]
        BDL["🏀 BALLDONTLIE<br/><i>5 req/min</i>"]
        LTA["🎾 Live Tennis API<br/><i>100 req/day</i>"]
        LI["♟️ Lichess broadcasts<br/><i>no key</i>"]
    end

    subgraph S["Node.js server · systemd"]
        direction TB
        J["Sync jobs<br/>adaptive polling<br/>request budgets"]
        A["Provider adapters<br/>one row format<br/>for every sport"]
        SV["Shared save path<br/>upsert + stale-data guards"]
        E["Change detection<br/>before/after diff → feed lines"]
        API["REST API<br/>Express 5 · Zod"]
        WS["WebSocket server<br/>per-match subscriptions<br/>ping/pong heartbeats"]
        J --> A --> SV --> E
    end

    DB[("PostgreSQL<br/>matches · commentary<br/>tables · standings")]

    subgraph C["Browser"]
        direction TB
        R["React 19 client"]
        Q["TanStack Query cache"]
        SK["Live socket<br/>backoff + resubscribe"]
        SK --> Q --> R
    end

    NG["Nginx<br/>TLS · HTTP/2 · static files"]

    P --> J
    SV --> DB
    E --> DB
    E -- "score_update · commentary<br/>status_change" --> WS
    API --> DB
    R -- "HTTPS" --> NG --> API
    SK <-->|wss| NG
    NG <--> WS
```

- **Sync jobs** (`src/jobs/`) poll each provider at its own pace and track
  their request budgets.
- **Adapters** (`src/providers/`) turn each provider's format into a `matches`
  row. Sport-specific extras (cricket innings, tennis sets, the NBA quarter
  clock, chess colours and ratings) go in a `details` JSONB column, so adding
  a sport needs no schema migration.
- **One shared save path** inserts or updates rows, ignores responses older
  than what's already saved, and reports exactly what changed.
- **Change detection** (`src/live/match-events.js`) compares a match before
  and after each sync and writes the feed lines, because the free plans send
  only scores, not events.
- **WebSockets** (`src/ws/server.js`): clients subscribe to the matches they
  can see and receive only those updates. Heartbeats drop dead connections.

### The life of a goal

From the provider's API to a viewer's screen:

```mermaid
sequenceDiagram
    autonumber
    participant FD as football-data.org
    participant J as Football sync job
    participant DB as PostgreSQL
    participant E as Change detection
    participant WS as WebSocket server
    participant B as Viewer's browser

    B->>WS: { type: "subscribe", matchId: 42 }
    WS-->>B: { type: "subscribed", matchId: 42 }
    loop every poll (paced to 10 requests/min)
        J->>FD: GET /matches (live)
        FD-->>J: Liverpool 1–0 (≈6 min late)
    end
    J->>J: Adapter: one row format, drop stale cached copies
    J->>DB: Upsert match row (returns before & after)
    J->>E: Score changed 0–0 → 1–0
    E->>E: Minute = clock when seen − 6 min lag → 22'
    E->>DB: Insert "Goal! Liverpool 22'"
    E->>WS: score_update + commentary for match 42
    WS-->>B: Only to sockets subscribed to match 42
    B->>B: Patch the TanStack Query cache → card and feed update, no refetch
```

### Deployment

```mermaid
flowchart LR
    U(["Visitors"]) -- "HTTPS / WSS :443" --> NG

    subgraph VPS["Ubuntu VPS"]
        NG["Nginx<br/>Let's Encrypt TLS · HTTP/2"]
        ST["client/dist<br/>static React build"]
        N["Node.js app<br/>127.0.0.1:8000<br/>systemd, auto-restart"]
        PG[("PostgreSQL<br/>127.0.0.1:5432")]
        ENV[/".env<br/>chmod 600, app user only"/]
        NG -- "/" --> ST
        NG -- "/matches · /health · /ws" --> N
        N --> PG
        ENV -.-> N
    end

    N -- "HTTPS polling" --> EXT(["5 data providers"])
    DEP["deploy.sh<br/>pull → install → build → migrate<br/>→ restart → health check"] -.-> N
```

Only ports 22, 80 and 443 are open, and Postgres and Node are reachable only
from the server itself. See [deploy/README.md](deploy/README.md) for the full
setup.

## Engineering highlights

### Running five providers on free plans

Each provider has a different limit, so each sync job paces itself.

| Provider | Limit | Strategy |
|---|---|---|
| Live Tennis API | 100 / day | While a match is on, the gap between syncs is set so the day's remaining requests last until midnight UTC (10–60 min). When nothing is on, it sleeps until just before the next match. 10 requests are kept back for final results, and the count is saved to disk so a restart doesn't reset it. |
| CricketData.org | 2,000 / day | Every 3 minutes while a match is live and up to 15 minutes otherwise, slowing further as the day's budget runs low. Points tables refresh only after a new result. |
| BALLDONTLIE | 5 / min | Requests are spaced 20 seconds apart. Checks every 30 seconds while a game is on and every 10 minutes otherwise. |
| football-data.org | 10 / min | A live loop plus a separate stats job for tables, scorers and head-to-heads. |
| Lichess | No key | Only tier-5 (top) broadcasts. Rounds are polled every minute while live, and games left unfinished are caught up later. |

**Startup safety:** background jobs start only once the server is
listening. If the port is taken, the process exits before spending any
requests, so a systemd crash loop can't use up a day's limit.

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

**216 tests** on Node's built-in test runner, with no test framework
dependencies:

| Suite | Tests | Covers |
|---|---:|---|
| Adapters (`cricketdata`, `basketball`, `tennis`, `chess`, `football-stats`) | 92 | Every provider's mapping, built on **recorded real API responses** (`tests/fixtures/`), so the edge cases come from actual data |
| `football-clock`, `match-events` | 28 | The estimated match clock, the 6-minute lag, and every feed line |
| `match-list` | 3 | Grouping and filtering the live list |
| `api` (end-to-end) | 93 | Starts the real server and checks every HTTP route, the WebSocket protocol, and the sync jobs' catch-up and settling logic against a real database, deleting what it creates |

```bash
npm test
```

## API

| Method | Path | |
|---|---|---|
| GET | `/matches?view=current` | Live, then upcoming (two weeks ahead), then latest results |
| GET | `/matches/:id` | One match |
| GET | `/matches/:id/commentary` | The match's live updates feed |
| GET | `/matches/:id/scorecard` | Cricket scorecard |
| GET | `/matches/:id/head2head` | Last meetings (football) |
| GET | `/competitions`, `/competitions/:code` | Tables and top scorers |
| GET | `/health` | Database and per-sync status; *degraded* when scores go stale |
| POST / PATCH | `/matches`, `/matches/:id/score`, `/matches/:id/commentary` | Manual matches (admin key) |

### WebSocket protocol: `/ws`

| Direction | Message | |
|---|---|---|
| → server | `{ "type": "subscribe", "matchId": 42 }` | Start receiving updates for a match |
| → server | `{ "type": "unsubscribe", "matchId": 42 }` | Stop them |
| ← client | `welcome`, `subscribed`, `unsubscribed`, `error` | Protocol replies |
| ← client | `score_update`, `commentary` | Sent only to sockets subscribed to that match |
| ← client | `status_change`, `match_created` | Sent to everyone, so lists stay current |

On a deploy, the server closes sockets with code `1001` ("going away"). Clients
reconnect with backoff (1 s doubling to 30 s, with jitter), send their
subscriptions again, and refetch anything they missed.

## Running it locally

Requires Node 20+ and PostgreSQL.

```bash
npm install && npm --prefix client install
# create .env with the variables below
npm run db:migrate
npm run dev            # API and WebSocket on :8000
npm run dev:client     # the site on :5173, proxying to :8000
```

| Variable | |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `ADMIN_API_KEY` | For the admin routes |
| `FOOTBALL_DATA_API_KEY`, `CRICKETDATA_API_KEY`, `BALLDONTLIE_API_KEY`, `LIVE_TENNIS_API_KEY` | One per provider. Each sync is skipped without its key, and live matches from a skipped provider are closed once they're over. |
| `CHESS_SYNC` | Chess needs no key. Set to `off` to disable it. |
| `ARCJET_KEY` | Bot protection |
| `PORT`, `HOST` | Default `8000`, all interfaces |

Use your own provider keys for development. Sharing production's keys means
sharing its daily limits.

## Project layout

```
src/
  providers/   one adapter per data provider
  jobs/        sync jobs, their schedules and request budgets
  live/        football clock, feed lines, NBA standings
  routes/      REST API
  ws/          WebSocket server
  db/          Drizzle schema (migrations in drizzle/)
client/src/
  components/  match cards, match page, tables, filters
  lib/         per-sport display logic (cricket, tennis, chess…)
  live/        WebSocket client, reconnects, cache updates
tests/         unit and end-to-end tests, recorded API responses in fixtures/
deploy/        systemd unit, Nginx config, deploy script
```

---

<div align="center">

Built by **Vignesh** · [khelscores.com](https://khelscores.com) · Feedback and questions welcome via issues

</div>
