import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, lt, notInArray } from 'drizzle-orm';
import { db } from '../db/db.js';
import { matches } from '../db/schema.js';
import { SOURCE, fetchMainMatches, fetchMatch } from '../providers/livetennisapi.js';
import { MATCH_STATUS } from '../validation/matches.js';
import { saveProviderMatches } from './football-sync.js';

// Imports the main tennis matches (main-draw singles at the Slams, Finals,
// 1000s, 500s and team cups) from Live Tennis API. The free plan allows 100
// requests a day, so the sync rations them:
// - each sync: 1 request for the live matches
// - matches that were live and dropped out of that list have finished: 1
//   request each for the result, at most LOOKUPS_PER_SYNC a sync
// - every UPCOMING_INTERVAL_MS: 1 request for the upcoming matches
// - while anything is live, the gap between syncs stretches the day's
//   remaining requests to midnight UTC (10 to 60 min); otherwise it sleeps
//   until just before the next match (at most 3 hours)
// The count is saved across restarts. Disabled without LIVE_TENNIS_API_KEY.

export const DAILY_LIMIT = 100;
// Kept back for results
const RESERVE = 10;
const LOOKUPS_PER_SYNC = 3;
const UPCOMING_INTERVAL_MS = 6 * 60 * 60_000;
const MIN_LIVE_INTERVAL_MS = 10 * 60_000;
const MAX_LIVE_INTERVAL_MS = 60 * 60_000;
const MAX_IDLE_MS = 3 * 60 * 60_000;
const BEFORE_START_MS = 5 * 60_000;
const RETRY_AFTER_ERROR_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const utcDay = (time) => new Date(time).toISOString().slice(0, 10);
const nextUtcMidnight = (now) => Date.parse(`${utcDay(now + DAY_MS)}T00:00:00Z`);

// How long until the next sync. `live`: anything on now; `nextStart`: the
// next scheduled match's start time (ms) if known; `used`: requests today.
export function nextDelay({ live, nextStart, used, now = Date.now() }) {
    const left = DAILY_LIMIT - RESERVE - used;
    if (left <= 0) return nextUtcMidnight(now) - now + 60_000;

    if (live) {
        // Each live sync costs about 1.5 requests with its result lookups
        const spread = (nextUtcMidnight(now) - now) / (left / 1.5);
        return Math.min(MAX_LIVE_INTERVAL_MS, Math.max(MIN_LIVE_INTERVAL_MS, spread));
    }
    if (nextStart && nextStart - BEFORE_START_MS > now) {
        return Math.min(MAX_IDLE_MS, nextStart - BEFORE_START_MS - now);
    }
    return nextStart ? MIN_LIVE_INTERVAL_MS : MAX_IDLE_MS;
}

const STATE_FILE = join(process.env.STATE_DIRECTORY || tmpdir(), 'score-tracker-tennis-sync.json');

function loadState() {
    try {
        return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    } catch {
        return {};
    }
}

// For GET /health
const syncState = {
    enabled: false, lastSuccessAt: null, lastErrorAt: null, lastError: null,
    liveMatches: null, requestsToday: 0, requestsDay: null, upcomingAt: null, nextSyncAt: null,
};
{
    const { requestsToday = 0, requestsDay = null, upcomingAt = null } = loadState();
    Object.assign(syncState, { requestsToday, requestsDay, upcomingAt });
}

function save() {
    const { requestsToday, requestsDay, upcomingAt } = syncState;
    try {
        writeFileSync(STATE_FILE, JSON.stringify({ requestsToday, requestsDay, upcomingAt }));
    } catch (e) {
        console.warn(`Couldn't save the tennis sync state: ${e.message}`);
    }
}

export function getTennisSyncStatus() {
    return { ...syncState };
}

// Requests used today (UTC), counting from 0 after midnight
function usedToday(now = Date.now()) {
    if (syncState.requestsDay !== utcDay(now)) Object.assign(syncState, { requestsDay: utcDay(now), requestsToday: 0 });
    return syncState.requestsToday;
}

function count(n = 1) {
    usedToday();
    syncState.requestsToday += n;
    save();
}

// Our live matches missing from the provider's live list: they've finished
// (or been suspended), so their result is looked up
export async function finishedSinceLastSync(liveIds, limit = LOOKUPS_PER_SYNC) {
    const where = [eq(matches.source, SOURCE), eq(matches.status, MATCH_STATUS.LIVE)];
    if (liveIds.length) where.push(notInArray(matches.externalId, liveIds));
    return db.select({ externalId: matches.externalId }).from(matches).where(and(...where)).orderBy(asc(matches.startTime)).limit(limit);
}

// The next scheduled match we know of
async function nextScheduledStart(now) {
    const [row] = await db
        .select({ startTime: matches.startTime })
        .from(matches)
        .where(and(eq(matches.source, SOURCE), eq(matches.status, MATCH_STATUS.SCHEDULED), lt(matches.startTime, new Date(now + 14 * DAY_MS))))
        .orderBy(asc(matches.startTime))
        .limit(1);
    return row?.startTime?.getTime() ?? null;
}

export function startTennisSync(callbacks = {}) {
    if (!process.env.LIVE_TENNIS_API_KEY) {
        console.warn('LIVE_TENNIS_API_KEY is missing. Tennis sync is disabled.');
        return () => {};
    }

    syncState.enabled = true;
    let timer = null;
    let stopped = false;

    async function sync() {
        const now = Date.now();
        let delay = RETRY_AFTER_ERROR_MS;
        let live = [];

        try {
            if (usedToday(now) < DAILY_LIMIT - RESERVE) {
                count();
                live = await fetchMainMatches('live');
                await saveProviderMatches(live, callbacks);
                syncState.liveMatches = live.length;
            }

            // Results of matches that just ended, from the reserve if need be
            const ended = await finishedSinceLastSync(live.map((r) => r.externalId));
            for (const { externalId } of ended) {
                if (usedToday() >= DAILY_LIMIT) break;
                count();
                const row = await fetchMatch(externalId);
                if (row) await saveProviderMatches([row], callbacks);
            }

            const upcomingAt = Date.parse(syncState.upcomingAt ?? 0) || 0;
            if (now - upcomingAt >= UPCOMING_INTERVAL_MS && usedToday() < DAILY_LIMIT - RESERVE) {
                count();
                await saveProviderMatches(await fetchMainMatches('upcoming'), callbacks);
                syncState.upcomingAt = new Date(now).toISOString();
                save();
            }

            syncState.lastSuccessAt = new Date().toISOString();
            delay = nextDelay({ live: live.length > 0, nextStart: await nextScheduledStart(now), used: usedToday(), now });
        } catch (e) {
            const reason = e.cause ? ` (${e.cause.code ?? e.cause.message})` : '';
            console.error(`Tennis sync failed: ${e.message}${reason}`);
            Object.assign(syncState, { lastErrorAt: new Date().toISOString(), lastError: `${e.message}${reason}` });
            // The day's requests are gone (perhaps used elsewhere with the same key)
            if (e.resetsAt) delay = Math.max(60_000, e.resetsAt - Date.now() + 60_000);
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

