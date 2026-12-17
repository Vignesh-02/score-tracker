import { and, asc, eq, inArray, lt, ne } from 'drizzle-orm';
import { db } from '../db/db.js';
import { matches } from '../db/schema.js';
import { SOURCE, fetchRound, fetchRounds, fetchTopTours } from '../providers/lichess.js';
import { MATCH_STATUS } from '../validation/matches.js';
import { saveProviderMatches } from './football-sync.js';

// Imports games from the top-tier chess events that Lichess broadcasts (the
// World Championship, the Candidates, the Grand Chess Tour…):
// - every TOURS_INTERVAL_MS: which top events are on or just ended (1
//   request), and each one's rounds (1 request each)
// - every minute while a round is being played: its games (1 request each)
// - each finished round once, for its results, and each round starting
//   within a day once per tours refresh, for its pairings
// - every tours refresh: up to CATCH_UP_ROUNDS rounds whose games we still
//   have as live or scheduled long after the start (see catchUpStaleRounds)
// Requests go one at a time, as Lichess asks. No key needed.

const TOURS_INTERVAL_MS = 15 * 60_000;
const LIVE_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 60_000;
const GAP_MS = 1_000;
// After a 429, Lichess asks for a full minute's pause
const RATE_LIMITED_MS = 90_000;
const RETRY_AFTER_ERROR_MS = 5 * 60_000;
// Events that ended this long ago are left out
const RECENT_MS = 3 * 24 * 60 * 60_000;
const PAIRINGS_AHEAD_MS = 24 * 60 * 60_000;
// A round still unfinished this long after its start has lost its relay; it's
// checked at the tours refresh instead of every minute
const MAX_ROUND_MS = 12 * 60 * 60_000;
// Stale rounds re-fetched per tours refresh, oldest first
const CATCH_UP_ROUNDS = 5;
// A round Lichess still calls unfinished this long after its start is given
// up on: its relay has stopped
const ABANDON_AFTER_MS = 2 * 24 * 60 * 60_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What to fetch now, from the rounds we know of. `done`: ids of finished
// rounds already imported; `refreshed`: true on a tours refresh.
// Returns the round ids to fetch and whether any is being played.
export function roundsToFetch(rounds, { done, refreshed, now = Date.now() }) {
    const ids = [];
    let live = false;
    for (const r of rounds) {
        if (done.has(r.id) || !r.startsAt) continue;
        const started = r.startsAt <= now;
        if (r.finished) {
            ids.push(r.id);
        } else if (started && now - r.startsAt < MAX_ROUND_MS) {
            ids.push(r.id);
            live = true;
        } else if (refreshed && (started || r.startsAt - now < PAIRINGS_AHEAD_MS)) {
            ids.push(r.id);
        }
    }
    return { ids, live };
}

// Our games are `${roundId}:${gameId}`
const roundOf = (externalId) => externalId.split(':')[0];

// Games still live or scheduled MAX_ROUND_MS after their round started. Most
// are from an event that ended while the server was down, or that has since
// left the top list and the RECENT_MS window, so the regular sync won't
// visit it again. Each one's round is fetched again and saved. Games the
// round no longer has in progress (a finished round without their result,
// a round Lichess deleted, or one abandoned ABANDON_AFTER_MS after its start)
// are marked finished, with no result.
// Returns { rounds, updated, closed }.
export async function catchUpStaleRounds(callbacks = {}, {
    now = Date.now(), limit = CATCH_UP_ROUNDS, source = SOURCE, fetch = fetchRound, gapMs = GAP_MS,
} = {}) {
    const stale = await db
        .select({ externalId: matches.externalId, startTime: matches.startTime })
        .from(matches)
        .where(and(
            eq(matches.source, source),
            ne(matches.status, MATCH_STATUS.FINISHED),
            lt(matches.startTime, new Date(now - MAX_ROUND_MS)),
        ))
        .orderBy(asc(matches.startTime));

    const roundIds = [...new Set(stale.map((m) => roundOf(m.externalId)))].slice(0, limit);
    const result = { rounds: roundIds.length, updated: 0, closed: 0 };

    for (const roundId of roundIds) {
        await wait(gapMs);
        let fetched;
        try {
            fetched = await fetch(roundId, { now });
        } catch (e) {
            if (e.status !== 404) throw e;
            fetched = { rows: [], finished: true };
        }

        const rows = fetched.rows.map((r) => ({ ...r, source }));
        result.updated += (await saveProviderMatches(rows, callbacks)).updated;
        const ourRows = stale.filter((m) => roundOf(m.externalId) === roundId);
        const abandoned = now - Math.min(...ourRows.map((m) => m.startTime.getTime())) > ABANDON_AFTER_MS;
        if (!fetched.finished && !abandoned) continue;

        // Left in progress by a round that's over
        const ours = ourRows.map((m) => m.externalId);
        const kept = new Set(rows.filter((r) => r.status === MATCH_STATUS.FINISHED).map((r) => r.externalId));
        const leftOver = ours.filter((id) => !kept.has(id));
        if (leftOver.length === 0) continue;

        const closed = await db
            .update(matches)
            .set({ status: MATCH_STATUS.FINISHED })
            .where(and(eq(matches.source, source), inArray(matches.externalId, leftOver), ne(matches.status, MATCH_STATUS.FINISHED)))
            .returning();
        result.closed += closed.length;
        for (const match of closed) callbacks.onStatusChange?.(match);
    }

    return result;
}

// How long until the next sync: every minute while a round is on, otherwise
// until just before the next round or the next tours refresh
export function nextDelay({ live, rounds, toursAt, now = Date.now() }) {
    if (live) return LIVE_INTERVAL_MS;
    const nextRound = Math.min(...rounds.map((r) => r.startsAt).filter((t) => t > now));
    const until = Math.min(nextRound - 60_000, toursAt + TOURS_INTERVAL_MS) - now;
    return Math.max(MIN_INTERVAL_MS, until);
}

// For GET /health
const syncState = {
    enabled: false, lastSuccessAt: null, lastErrorAt: null, lastError: null,
    events: null, liveRounds: null, nextSyncAt: null, lastCatchUp: null,
};

export function getChessSyncStatus() {
    return { ...syncState };
}

export function startChessSync(callbacks = {}) {
    if (process.env.CHESS_SYNC === 'off') {
        console.warn('CHESS_SYNC is off. Chess sync is disabled.');
        return () => {};
    }

    syncState.enabled = true;
    let timer = null;
    let stopped = false;
    let tours = []; // [{ id, name, rounds }]
    let toursAt = 0;
    const done = new Set();

    async function refreshTours(now) {
        const top = await fetchTopTours();
        const recent = top.filter((t) => (t.dates.at(-1) ?? now) >= now - RECENT_MS);
        const next = [];
        for (const tour of recent) {
            await wait(GAP_MS);
            next.push({ ...tour, rounds: await fetchRounds(tour.id) });
        }
        tours = next;
        toursAt = now;
        syncState.events = tours.map((t) => t.name);
    }

    async function sync() {
        const now = Date.now();
        let delay = RETRY_AFTER_ERROR_MS;

        try {
            const refreshed = now - toursAt >= TOURS_INTERVAL_MS;
            if (refreshed) {
                await refreshTours(now);
                const caughtUp = await catchUpStaleRounds(callbacks, { now });
                if (caughtUp.rounds) syncState.lastCatchUp = { at: new Date(now).toISOString(), ...caughtUp };
            }

            const rounds = tours.flatMap((t) => t.rounds);
            const { ids, live } = roundsToFetch(rounds, { done, refreshed, now });

            for (const id of ids) {
                if (stopped) return;
                await wait(GAP_MS);
                const { rows, finished } = await fetchRound(id);
                await saveProviderMatches(rows, callbacks);
                if (finished) {
                    done.add(id);
                    const round = rounds.find((r) => r.id === id);
                    if (round) round.finished = true;
                }
            }

            syncState.liveRounds = rounds.filter((r) => !r.finished && r.startsAt <= now && now - r.startsAt < MAX_ROUND_MS).length;
            syncState.lastSuccessAt = new Date().toISOString();
            delay = nextDelay({ live, rounds, toursAt, now });
        } catch (e) {
            const reason = e.cause ? ` (${e.cause.code ?? e.cause.message})` : '';
            console.error(`Chess sync failed: ${e.message}${reason}`);
            Object.assign(syncState, { lastErrorAt: new Date().toISOString(), lastError: `${e.message}${reason}` });
            if (e.status === 429) delay = RATE_LIMITED_MS;
        }

        if (stopped) return;
        syncState.nextSyncAt = new Date(Date.now() + delay).toISOString();
        timer = setTimeout(sync, delay);
    }

    sync();

    return () => {
        stopped = true;
        clearTimeout(timer);
    };
}
