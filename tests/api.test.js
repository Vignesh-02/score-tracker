// End-to-end tests for every HTTP route and the WebSocket server.
// Run with: npm test
//
// Starts the real server on TEST_PORT (separate from the dev server on 8000),
// uses the real database from .env, and deletes every row it creates at the end.

import 'dotenv/config';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { eq, inArray } from 'drizzle-orm';
import { db, pool } from '../src/db/db.js';
import { matches, commentary, competitionStats, cricketScorecards } from '../src/db/schema.js';
import { toMatchRow } from '../src/providers/football-data.js';
import { catchUpStaleMatches, saveProviderMatches } from '../src/jobs/football-sync.js';
import { saveCompetitionStats } from '../src/jobs/football-stats-sync.js';
import { recordMatchEvents } from '../src/live/match-events.js';
import { clearHeadToHeadCache, createHeadToHeadHandler } from '../src/routes/head2head.js';
import { clearScorecardState, createScorecardHandler } from '../src/routes/scorecard.js';
import { clearSettleState, saveFixtures, settleMissingMatches } from '../src/jobs/cricket-sync.js';
import { syncCricketTables } from '../src/jobs/cricket-tables-sync.js';
import { settleUnsyncedMatches } from '../src/jobs/status-sync.js';
import { catchUpStaleRounds } from '../src/jobs/chess-sync.js';
import { toMatchRow as toCricketRow, toPointsTable } from '../src/providers/cricketdata.js';
import express from 'express';

const TEST_PORT = 8765;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const WS_URL = `ws://127.0.0.1:${TEST_PORT}/ws`;
const HEADERS = { 'User-Agent': 'api-test' };
const ADMIN_HEADERS = { 'x-api-key': process.env.ADMIN_API_KEY };

let server;
const createdMatchIds = [];

// ---------- helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sends the admin key by default, like an admin client would. Pass { admin: false }
// to send the request as an anonymous visitor.
async function request(method, path, body, { admin = true } = {}) {
    const headers = { ...HEADERS, ...(admin && ADMIN_HEADERS) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(BASE + path, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });

    let json = null;
    try { json = await res.json(); } catch {}

    return { status: res.status, json, contentType: res.headers.get('content-type') ?? '' };
}

function connect(headers = HEADERS) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(WS_URL, { headers });
        ws.inbox = [];
        ws.on('message', (data) => ws.inbox.push(JSON.parse(data)));
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
    });
}

async function waitFor(ws, predicate, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const msg = ws.inbox.find(predicate);
        if (msg) return msg;
        await sleep(25);
    }
    return null;
}

async function createMatch(overrides = {}) {
    const now = Date.now();
    const res = await request('POST', '/matches', {
        sport: 'TEST',
        homeTeam: 'TEST Home',
        awayTeam: 'TEST Away',
        startTime: new Date(now - 3600e3).toISOString(),
        endTime: new Date(now + 3600e3).toISOString(),
        ...overrides,
    });
    if (res.json?.data?.id) createdMatchIds.push(res.json.data.id);
    return res;
}

async function waitForServer(base = BASE) {
    for (let i = 0; i < 60; i++) {
        try {
            await fetch(base + '/', { headers: HEADERS });
            return;
        } catch {
            await sleep(250);
        }
    }
    throw new Error('Test server did not start');
}

// ---------- setup / teardown ----------

before(async () => {
    server = spawn('node', ['src/index.js'], {
        // High limits and no Arcjet, so rate limiting doesn't block the rest of
        // the suite (Arcjet allows only 5 WebSocket connections per 2s)
        env: { ...process.env, PORT: String(TEST_PORT), HOST: '127.0.0.1', ARCJET_KEY: '', RATE_LIMIT_MAX: '100000', WS_RATE_LIMIT_MAX: '100000', FOOTBALL_DATA_API_KEY: '', CRICKETDATA_API_KEY: '' },
        stdio: 'ignore',
    });
    await waitForServer();
});

after(async () => {
    if (createdMatchIds.length) {
        await db.delete(commentary).where(inArray(commentary.matchId, createdMatchIds));
        await db.delete(matches).where(inArray(matches.id, createdMatchIds));
    }
    await pool.end();
    server?.kill();
});

// ---------- tests ----------

describe('GET /', () => {
    it('returns 200', async () => {
        const res = await request('GET', '/');
        assert.equal(res.status, 200);
    });

    it('unknown routes return 404', async () => {
        const res = await request('GET', '/does-not-exist');
        assert.equal(res.status, 404);
    });
});

describe('Error handling', () => {
    it('malformed JSON → 400 as JSON', async () => {
        const res = await request('POST', '/matches', '{bad json');
        assert.equal(res.status, 400);
        assert.ok(res.contentType.includes('application/json'));
        assert.equal(res.json.error, 'Malformed JSON in request body');
    });

    it('body over 100kb → 413 as JSON', async () => {
        const res = await request('POST', '/matches', { x: 'y'.repeat(200_000) });
        assert.equal(res.status, 413);
        assert.ok(res.contentType.includes('application/json'));
    });
});

describe('football-data.org adapter', () => {
    const sample = (overrides = {}) => ({
        id: 575378,
        utcDate: '2026-11-03T17:45:00Z',
        status: 'IN_PLAY',
        competition: { name: 'UEFA Champions League' },
        homeTeam: { name: 'Galatasaray SK', shortName: 'Galatasaray' },
        awayTeam: { name: 'VfB Stuttgart', shortName: 'Stuttgart' },
        score: { fullTime: { home: 1, away: 0 } },
        ...overrides,
    });

    it('maps a match to a row', () => {
        const row = toMatchRow(sample());
        assert.equal(row.source, 'football-data');
        assert.equal(row.externalId, '575378');
        assert.equal(row.sport, 'Football');
        assert.equal(row.competition, 'UEFA Champions League');
        assert.equal(row.homeTeam, 'Galatasaray');
        assert.equal(row.awayTeam, 'Stuttgart');
        assert.equal(row.status, 'live');
        assert.equal(row.homeScore, 1);
        assert.equal(row.awayScore, 0);
        assert.equal(row.startTime.toISOString(), '2026-11-03T17:45:00.000Z');
        assert.ok(row.endTime > row.startTime);
    });

    it('maps their statuses to ours', () => {
        const status = (s) => toMatchRow(sample({ status: s })).status;
        assert.equal(status('TIMED'), 'scheduled');
        assert.equal(status('PAUSED'), 'live');
        assert.equal(status('FINISHED'), 'finished');
    });

    it('defaults missing scores to 0 and skips matches without teams', () => {
        assert.equal(toMatchRow(sample({ score: { fullTime: { home: null, away: null } } })).homeScore, 0);
        assert.equal(toMatchRow(sample({ homeTeam: { name: null } })), null);
    });
});

describe('Provider sync', () => {
    const SOURCE = 'TEST-provider';
    const externalId = `sync-${Date.now()}`;
    // Fixed times, so repeated calls produce identical rows
    const kickoff = Date.now() + 3600e3;
    const row = (overrides = {}) => ({
        source: SOURCE, externalId, sport: 'Football', competition: 'TEST League',
        homeTeam: 'TEST Home', awayTeam: 'TEST Away', status: 'scheduled',
        startTime: new Date(kickoff), endTime: new Date(kickoff + 7200e3),
        homeScore: 0, awayScore: 0, ...overrides,
    });
    const track = (m) => { if (!createdMatchIds.includes(m.id)) createdMatchIds.push(m.id); };

    it('inserts a new match once and reports it', async () => {
        const created = [];
        const first = await saveProviderMatches([row()], { onCreated: (m) => { track(m); created.push(m); } });
        const again = await saveProviderMatches([row()], { onCreated: (m) => created.push(m) });
        assert.deepEqual(first, { created: 1, updated: 0 });
        assert.deepEqual(again, { created: 0, updated: 0 });
        assert.equal(created.length, 1);
    });

    it('updates the same row and reports score and status changes', async () => {
        const scores = [], statuses = [];
        const result = await saveProviderMatches([row({ status: 'live', homeScore: 2 })], {
            onScoreChange: (m) => scores.push(m), onStatusChange: (m) => statuses.push(m),
        });
        assert.deepEqual(result, { created: 0, updated: 1 });
        assert.equal(scores[0].homeScore, 2);
        assert.equal(statuses[0].status, 'live');

        const rows = await db.select().from(matches).where(eq(matches.externalId, externalId));
        assert.equal(rows.length, 1);
    });

    it('reports a change in details (e.g. cricket status text) as a score change, and ignores key order', async () => {
        const id = `${externalId}-details`;
        const details = (statusText) => ({ format: 'test', statusText, innings: [{ side: 'home', number: 1, runs: 290, wickets: 3, overs: 94.2 }] });
        await saveProviderMatches([row({ externalId: id, status: 'live', details: details('Day 1: Stumps') })], { onCreated: track });

        // Same content, keys in another order: nothing to do
        const reordered = { innings: details('Day 1: Stumps').innings, statusText: 'Day 1: Stumps', format: 'test' };
        const unchanged = await saveProviderMatches([row({ externalId: id, status: 'live', details: reordered })]);
        assert.deepEqual(unchanged, { created: 0, updated: 0 });

        const scores = [];
        const changed = await saveProviderMatches([row({ externalId: id, status: 'live', details: details('Day 2: 1st Session') })], {
            onScoreChange: (m) => scores.push(m),
        });
        assert.deepEqual(changed, { created: 0, updated: 1 });
        assert.equal(scores[0].details.statusText, 'Day 2: 1st Session');
    });

    it('ignores a response older than the last change saved', async () => {
        const id = `${externalId}-older`;
        const updated = (minutes) => new Date(kickoff + minutes * 60_000);
        await saveProviderMatches([row({ externalId: id, status: 'live', homeScore: 1, providerUpdatedAt: updated(20) })], { onCreated: track });

        // An old cached copy from before kick-off
        const changes = [];
        const result = await saveProviderMatches([row({ externalId: id, status: 'scheduled', homeScore: 0, providerUpdatedAt: updated(-5) })], {
            onChange: (m) => changes.push(m),
        });
        assert.deepEqual(result, { created: 0, updated: 0 });
        assert.equal(changes.length, 0);

        // A newer one still counts
        await saveProviderMatches([row({ externalId: id, status: 'live', homeScore: 2, providerUpdatedAt: updated(30) })]);
        const [saved] = await db.select().from(matches).where(eq(matches.externalId, id));
        assert.equal(saved.homeScore, 2);
        assert.equal(saved.providerUpdatedAt.getTime(), updated(30).getTime());
    });

    it('keeps a live football clock across syncs without counting it as a change', async () => {
        const id = `${externalId}-clock`;
        const start = Date.now() - 30 * 60_000;
        const at = (phase) => row({ externalId: id, status: 'live', startTime: new Date(start), endTime: new Date(start + 7200e3), details: { phase } });

        await saveProviderMatches([at('IN_PLAY')], { onCreated: track });
        assert.deepEqual(await saveProviderMatches([at('IN_PLAY')]), { created: 0, updated: 0 });

        await saveProviderMatches([at('PAUSED')]);
        await saveProviderMatches([at('IN_PLAY')]);
        const [saved] = await db.select().from(matches).where(eq(matches.externalId, id));
        assert.equal(saved.details.phase, 'IN_PLAY');
        assert.equal(saved.details.clock.kickoffAt, new Date(start).toISOString());
        // Dated the provider's delay (6 min) before we saw it
        const ago = Date.now() - Date.parse(saved.details.clock.secondHalfAt);
        assert.ok(ago >= 6 * 60_000 && ago < 7 * 60_000, `restart dated ${ago} ms ago`);
    });

    it('passes the match before the change to onChange, which records feed lines', async () => {
        const id = `${externalId}-events`;
        await saveProviderMatches([row({ externalId: id })], { onCreated: track });

        const broadcasts = [];
        const recorded = [];
        await saveProviderMatches([row({ externalId: id, status: 'live', homeScore: 1 })], {
            onChange: async (match, previous) => {
                assert.equal(previous.status, 'scheduled');
                assert.equal(previous.homeScore, 0);
                recorded.push(...await recordMatchEvents(previous, match, (matchId, c) => broadcasts.push([matchId, c])));
            },
        });

        assert.deepEqual(recorded.map((c) => c.message), ['Kick-off', 'Goal! TEST Home · TEST Home 1–0 TEST Away']);
        assert.equal(broadcasts.length, 2);
        const saved = await db.select().from(commentary).where(eq(commentary.matchId, recorded[0].matchId));
        assert.equal(saved.length, 2);
    });

    it('keeps a long-finished match finished when the provider briefly says live', async () => {
        const now = Date.now();
        const id = `${externalId}-reopened`;
        const finished = { externalId: id, status: 'finished', homeScore: 0, awayScore: 1, startTime: new Date(now - 14 * 3600e3), endTime: new Date(now - 12 * 3600e3) };
        await saveProviderMatches([row(finished)], { onCreated: track });

        const changes = [];
        const result = await saveProviderMatches([row({ ...finished, status: 'live' })], { onChange: (m) => changes.push(m) });
        assert.deepEqual(result, { created: 0, updated: 0 });
        assert.equal(changes.length, 0);
        const [saved] = await db.select().from(matches).where(eq(matches.externalId, id));
        assert.equal(saved.status, 'finished');
    });

    it('lets a match that only just finished go live again (extra time)', async () => {
        const now = Date.now();
        const id = `${externalId}-extra-time`;
        const finished = { externalId: id, status: 'finished', startTime: new Date(now - 2 * 3600e3), endTime: new Date(now - 60e3) };
        await saveProviderMatches([row(finished)], { onCreated: track });

        await saveProviderMatches([row({ ...finished, status: 'live' })]);
        const [saved] = await db.select().from(matches).where(eq(matches.externalId, id));
        assert.equal(saved.status, 'live');
    });

    it('is not overridden by the time-based status sync', async () => {
        const now = Date.now();
        const [stale] = await db.insert(matches).values(row({
            externalId: `${externalId}-stale`, status: 'scheduled',
            startTime: new Date(now - 7200e3), endTime: new Date(now - 3600e3),
        })).returning();
        track(stale);

        await request('GET', '/matches?limit=100');
        const [after] = await db.select().from(matches).where(eq(matches.id, stale.id));
        assert.equal(after.status, 'scheduled');
    });
});

describe('Stale provider match catch-up', () => {
    // Replaces fetch for one call, recording the URL; restores it afterwards
    async function withFakeFetch(providerMatches, fn) {
        const realFetch = globalThis.fetch;
        const urls = [];
        globalThis.fetch = async (url) => {
            urls.push(String(url));
            return new Response(JSON.stringify({ matches: providerMatches }), { status: 200 });
        };
        try {
            return { result: await fn(), urls };
        } finally {
            globalThis.fetch = realFetch;
        }
    }

    it('re-fetches an unfinished match outside the sync window by id and finishes it', async () => {
        const externalId = `stale-${Date.now()}`;
        const kickoff = new Date(Date.now() - 5 * 86400e3);
        const [stale] = await db.insert(matches).values({
            source: 'football-data', externalId, sport: 'Football', competition: 'TEST League',
            homeTeam: 'TEST Home', awayTeam: 'TEST Away', status: 'scheduled',
            startTime: kickoff, endTime: new Date(kickoff.getTime() + 7200e3),
        }).returning();
        createdMatchIds.push(stale.id);

        const statusChanges = [];
        const { result, urls } = await withFakeFetch([{
            id: externalId, utcDate: kickoff.toISOString(), status: 'FINISHED',
            competition: { name: 'TEST League' },
            homeTeam: { shortName: 'TEST Home' }, awayTeam: { shortName: 'TEST Away' },
            score: { fullTime: { home: 2, away: 1 } },
        }], () => catchUpStaleMatches({ onStatusChange: (m) => statusChanges.push(m) }));

        assert.equal(urls.length, 1);
        assert.ok(new URL(urls[0]).searchParams.get('ids').split(',').includes(externalId));
        assert.ok(result.updated >= 1);
        assert.ok(statusChanges.some((m) => m.id === stale.id && m.status === 'finished'));

        const [row] = await db.select().from(matches).where(eq(matches.id, stale.id));
        assert.equal(row.status, 'finished');
        assert.equal(row.homeScore, 2);
        assert.equal(row.awayScore, 1);
    });

    it('leaves matches inside the sync window to the regular sync', async () => {
        const externalId = `recent-${Date.now()}`;
        const kickoff = new Date(Date.now() + 3600e3);
        const [upcoming] = await db.insert(matches).values({
            source: 'football-data', externalId, sport: 'Football',
            homeTeam: 'TEST Home', awayTeam: 'TEST Away', status: 'scheduled',
            startTime: kickoff, endTime: new Date(kickoff.getTime() + 7200e3),
        }).returning();
        createdMatchIds.push(upcoming.id);

        const { urls } = await withFakeFetch([], () => catchUpStaleMatches());
        const requested = urls.flatMap((url) => new URL(url).searchParams.get('ids')?.split(',') ?? []);
        assert.ok(!requested.includes(externalId));
    });
});

describe('Matches of providers whose sync is off', () => {
    it('are marked finished once over an hour past their expected end; others are left alone', async () => {
        const now = Date.now();
        const hour = 3600e3;
        const base = { sport: 'TEST', awayTeam: 'TEST', status: 'live', startTime: new Date(now - 10 * hour) };
        const rows = await db.insert(matches).values([
            { ...base, source: 'TEST-unsynced', externalId: 'old', homeTeam: 'TEST long over', endTime: new Date(now - 2 * hour) },
            { ...base, source: 'TEST-unsynced', externalId: 'recent', homeTeam: 'TEST just over', endTime: new Date(now - 30 * 60e3) },
            { ...base, source: 'TEST-synced', externalId: 'old', homeTeam: 'TEST synced', endTime: new Date(now - 2 * hour) },
        ]).returning();
        rows.forEach((r) => createdMatchIds.push(r.id));

        const settled = await settleUnsyncedMatches(['TEST-unsynced'], { now });
        assert.deepEqual(settled.map((m) => m.homeTeam), ['TEST long over']);
        assert.equal(settled[0].status, 'finished');

        const after = await db.select().from(matches).where(inArray(matches.id, rows.map((r) => r.id)));
        const statusOf = (name) => after.find((m) => m.homeTeam === name).status;
        assert.deepEqual(['TEST just over', 'TEST synced'].map(statusOf), ['live', 'live']);
        assert.deepEqual(await settleUnsyncedMatches([], { now }), []);
    });
});

describe('Chess games left in progress', () => {
    it('re-fetches stale rounds, saves results, and closes games a finished, deleted or abandoned round left behind', async () => {
        const now = Date.now();
        const hour = 3600e3;
        const source = 'TEST-chess';
        const game = (externalId, startedAgo, status = 'live') => ({
            source, externalId, sport: 'TEST', homeTeam: `TEST ${externalId}`, awayTeam: 'TEST',
            status, startTime: new Date(now - startedAgo), endTime: new Date(now - startedAgo + 6 * hour),
        });
        const rows = await db.insert(matches).values([
            game('done:won', 30 * hour),
            game('done:unplayed', 30 * hour, 'scheduled'),
            game('gone:g1', 26 * hour),
            game('slow:g1', 20 * hour),
            game('dead:g1', 72 * hour),
            game('recent:g1', hour),
        ]).returning();
        rows.forEach((r) => createdMatchIds.push(r.id));

        const fetched = [];
        const fetchRound = async (roundId) => {
            fetched.push(roundId);
            if (roundId === 'gone') throw Object.assign(new Error('Lichess responded 404'), { status: 404 });
            if (roundId === 'done') {
                const won = { ...game('done:won', 30 * hour), status: 'finished', homeScore: 2, awayScore: 0, details: { result: '1-0' } };
                return { rows: [won], finished: true };
            }
            // Still "in progress" on Lichess
            return { rows: [], finished: false };
        };

        const result = await catchUpStaleRounds({}, { now, source, fetch: fetchRound, gapMs: 0 });
        assert.deepEqual(fetched, ['dead', 'done', 'gone', 'slow']);
        assert.deepEqual(result, { rounds: 4, updated: 1, closed: 3 });

        const after = await db.select().from(matches).where(inArray(matches.id, rows.map((r) => r.id)));
        const byId = Object.fromEntries(after.map((m) => [m.externalId, m]));
        assert.deepEqual([byId['done:won'].status, byId['done:won'].details.result], ['finished', '1-0']);
        assert.equal(byId['done:unplayed'].status, 'finished');
        assert.equal(byId['gone:g1'].status, 'finished');
        assert.equal(byId['dead:g1'].status, 'finished');
        // Not yet given up on, and too recent to be stale
        assert.equal(byId['slow:g1'].status, 'live');
        assert.equal(byId['recent:g1'].status, 'live');
    });
});

describe('Rate limiting', () => {
    const LIMIT_PORT = 8766;
    const LIMIT_BASE = `http://127.0.0.1:${LIMIT_PORT}`;
    const LIMIT_WS = `ws://127.0.0.1:${LIMIT_PORT}/ws`;
    let limited;

    const get = (ip) => fetch(`${LIMIT_BASE}/`, { headers: { ...HEADERS, 'X-Forwarded-For': ip } });

    const tryConnect = (ip) => new Promise((resolve) => {
        const ws = new WebSocket(LIMIT_WS, { headers: { ...HEADERS, 'X-Forwarded-For': ip } });
        ws.on('open', () => { ws.close(); resolve('open'); });
        ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
        ws.on('error', () => resolve('error'));
    });

    before(async () => {
        limited = spawn('node', ['src/index.js'], {
            // No Arcjet here, so these tests only exercise the local limiter
            env: { ...process.env, PORT: String(LIMIT_PORT), HOST: '127.0.0.1', ARCJET_KEY: '', TRUSTED_PROXIES: '127.0.0.1', RATE_LIMIT_MAX: '5', WS_RATE_LIMIT_MAX: '3', FOOTBALL_DATA_API_KEY: '', CRICKETDATA_API_KEY: '' },
            stdio: 'ignore',
        });
        await waitForServer(LIMIT_BASE);
        await sleep(10_500); // let waitForServer's request age out of the window
    });

    after(() => limited?.kill());

    it('never rate limits /health', async () => {
        for (let i = 0; i < 10; i++) {
            const res = await fetch(`${LIMIT_BASE}/health`, { headers: { ...HEADERS, 'X-Forwarded-For': '9.9.9.9' } });
            assert.equal(res.status, 200);
        }
    });

    it('blocks a visitor over the HTTP limit with a JSON 429', async () => {
        for (let i = 0; i < 5; i++) assert.equal((await get('8.8.8.8')).status, 200);

        const res = await get('8.8.8.8');
        assert.equal(res.status, 429);
        assert.deepEqual(await res.json(), { error: 'Too many requests.' });
    });

    it('counts each visitor separately', async () => {
        assert.equal((await get('1.1.1.1')).status, 200);
    });

    it('cannot be bypassed by faking an extra IP', async () => {
        // Nginx appends the real address last, so a client-supplied value is ignored
        const res = await get('203.0.113.7, 8.8.8.8');
        assert.equal(res.status, 429);
    });

    it('blocks a visitor over the WebSocket connection limit', async () => {
        await sleep(2_100);
        const results = [];
        for (let i = 0; i < 4; i++) results.push(await tryConnect('8.8.4.4'));
        assert.deepEqual(results, ['open', 'open', 'open', 429]);
    });

    it('counts WebSocket visitors separately', async () => {
        assert.equal(await tryConnect('9.9.9.9'), 'open');
    });
});

describe('Admin key', () => {
    const writes = [
        ['POST', '/matches', { sport: 'x' }],
        ['PATCH', '/matches/1/score', { homeScore: 1, awayScore: 0 }],
        ['POST', '/matches/1/commentary', { message: 'x' }],
    ];

    for (const [method, path, body] of writes) {
        it(`${method} ${path} without a key → 401`, async () => {
            const res = await request(method, path, body, { admin: false });
            assert.equal(res.status, 401);
        });
    }

    it('wrong key → 401', async () => {
        const res = await fetch(BASE + '/matches', {
            method: 'POST',
            headers: { ...HEADERS, 'Content-Type': 'application/json', 'x-api-key': 'wrong' },
            body: JSON.stringify({ sport: 'x' }),
        });
        assert.equal(res.status, 401);
    });

    it('read routes stay public', async () => {
        assert.equal((await request('GET', '/matches', undefined, { admin: false })).status, 200);
        assert.equal((await request('GET', '/matches/1/commentary', undefined, { admin: false })).status, 200);
    });
});

describe('POST /matches', () => {
    it('rejects empty fields', async () => {
        const res = await request('POST', '/matches', { sport: '' });
        assert.equal(res.status, 400);
    });

    it('rejects invalid dates', async () => {
        const res = await createMatch({ startTime: 'tomorrow', endTime: 'later' });
        assert.equal(res.status, 400);
    });

    it('rejects endTime before startTime', async () => {
        const res = await createMatch({ startTime: '2026-10-30T20:00:00Z', endTime: '2026-10-30T19:00:00Z' });
        assert.equal(res.status, 400);
    });

    it('creates a match with computed status and default scores', async () => {
        const res = await createMatch();
        assert.equal(res.status, 201);
        assert.equal(res.json.data.status, 'live');
        assert.equal(res.json.data.homeScore, 0);
        assert.equal(res.json.data.awayScore, 0);
    });

    it('saves competition and marks the match as manual', async () => {
        const res = await createMatch({ competition: 'Indian Super League' });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.competition, 'Indian Super League');
        assert.equal(res.json.data.source, 'manual');
        assert.equal(res.json.data.externalId, null);
    });

    it('ignores source and externalId sent by the client', async () => {
        const res = await createMatch({ source: 'football-data', externalId: 'fake-1' });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.source, 'manual');
        assert.equal(res.json.data.externalId, null);
    });

    it('allows only one row per provider match, but any number of manual ones', async () => {
        const row = { sport: 'TEST', homeTeam: 'TEST Home', awayTeam: 'TEST Away', source: 'TEST-provider', externalId: `ext-${Date.now()}` };
        const [first] = await db.insert(matches).values(row).returning();
        createdMatchIds.push(first.id);

        await assert.rejects(db.insert(matches).values(row), (e) => (e.cause?.code ?? e.code) === '23505');

        const manual = await db.insert(matches).values([
            { sport: 'TEST', homeTeam: 'TEST A', awayTeam: 'TEST B' },
            { sport: 'TEST', homeTeam: 'TEST A', awayTeam: 'TEST B' },
        ]).returning();
        createdMatchIds.push(...manual.map((m) => m.id));
        assert.equal(manual.length, 2);
    });

    it('computes scheduled and finished statuses', async () => {
        const now = Date.now();
        const future = await createMatch({ startTime: new Date(now + 3600e3).toISOString(), endTime: new Date(now + 7200e3).toISOString() });
        const past = await createMatch({ startTime: new Date(now - 7200e3).toISOString(), endTime: new Date(now - 3600e3).toISOString() });
        assert.equal(future.json.data.status, 'scheduled');
        assert.equal(past.json.data.status, 'finished');
    });
});

describe('GET /matches', () => {
    it('lists matches newest first', async () => {
        const created = await createMatch();
        const res = await request('GET', '/matches');
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.json.data));
        assert.equal(res.json.data[0].id, created.json.data.id);
    });

    it('respects limit', async () => {
        const res = await request('GET', '/matches?limit=1');
        assert.equal(res.json.data.length, 1);
    });

    for (const limit of ['abc', '0', '201', '2.5']) {
        it(`rejects limit=${limit}`, async () => {
            const res = await request('GET', `/matches?limit=${limit}`);
            assert.equal(res.status, 400);
        });
    }

    it('view=current lists live, then upcoming up to 2 weeks ahead, then latest results', async () => {
        const now = Date.now();
        const hour = 3600e3, day = 86400e3;
        // A non-manual source, so the time-based status sync leaves these alone
        const base = { source: 'TEST-view', sport: 'TEST', homeTeam: 'TEST', awayTeam: 'TEST' };
        const at = (offset) => ({ startTime: new Date(now + offset), endTime: new Date(now + offset + hour) });
        const rows = await db.insert(matches).values([
            { ...base, homeTeam: 'TEST live', status: 'live', ...at(-hour) },
            { ...base, homeTeam: 'TEST soon', status: 'scheduled', ...at(3 * day) },
            { ...base, homeTeam: 'TEST next week', status: 'scheduled', ...at(9 * day) },
            { ...base, homeTeam: 'TEST too far', status: 'scheduled', ...at(20 * day) },
            // Just finished, so it's always among the most recent results
            { ...base, homeTeam: 'TEST just finished', status: 'finished', startTime: new Date(now - 2 * hour), endTime: new Date(now - 60e3) },
            { ...base, homeTeam: 'TEST ancient', status: 'finished', ...at(-60 * day) },
        ]).returning();
        rows.forEach((r) => createdMatchIds.push(r.id));

        const res = await request('GET', '/matches?view=current&limit=200');
        assert.equal(res.status, 200);
        assert.ok(res.json.data.length <= 200);
        const order = res.json.data.filter((m) => m.source === 'TEST-view').map((m) => m.homeTeam);
        assert.deepEqual(order, ['TEST live', 'TEST soon', 'TEST next week', 'TEST just finished']);
    });

    it('view=current keeps room for results when the limit is small', async () => {
        const res = await request('GET', '/matches?view=current&limit=3');
        assert.equal(res.status, 200);
        assert.ok(res.json.data.length <= 3);
    });

    it('rejects an unknown view', async () => {
        const res = await request('GET', '/matches?view=everything');
        assert.equal(res.status, 400);
    });

    it('fixes a stale status and saves it to the DB', async () => {
        const now = Date.now();
        const [stale] = await db.insert(matches).values({
            sport: 'TEST', homeTeam: 'TEST stale', awayTeam: 'TEST stale', status: 'scheduled',
            startTime: new Date(now - 7200e3), endTime: new Date(now - 3600e3),
        }).returning();
        createdMatchIds.push(stale.id);

        const res = await request('GET', '/matches?limit=100');
        assert.equal(res.json.data.find((m) => m.id === stale.id).status, 'finished');

        const [row] = await db.select().from(matches).where(eq(matches.id, stale.id));
        assert.equal(row.status, 'finished');
    });
});

describe('PATCH /matches/:id/score', () => {
    let matchId;
    before(async () => { matchId = (await createMatch()).json.data.id; });

    it('rejects an invalid id', async () => {
        const res = await request('PATCH', '/matches/abc/score', { homeScore: 1, awayScore: 0 });
        assert.equal(res.status, 400);
    });

    it('rejects negative scores', async () => {
        const res = await request('PATCH', `/matches/${matchId}/score`, { homeScore: -1, awayScore: 0 });
        assert.equal(res.status, 400);
    });

    it('rejects a missing score', async () => {
        const res = await request('PATCH', `/matches/${matchId}/score`, { homeScore: 1 });
        assert.equal(res.status, 400);
    });

    it('returns 404 for a match that does not exist', async () => {
        const res = await request('PATCH', '/matches/999999/score', { homeScore: 1, awayScore: 0 });
        assert.equal(res.status, 404);
    });

    it('updates the score (and coerces numeric strings)', async () => {
        const res = await request('PATCH', `/matches/${matchId}/score`, { homeScore: 2, awayScore: '1' });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.homeScore, 2);
        assert.equal(res.json.data.awayScore, 1);
    });
});

describe('POST /matches/:id/commentary', () => {
    let matchId;
    before(async () => { matchId = (await createMatch()).json.data.id; });

    const cases = [
        ['an invalid id', 'abc', { message: 'x' }],
        ['a missing message', null, { minute: 5 }],
        ['a blank message', null, { message: '   ' }],
        ['a negative minute', null, { message: 'x', minute: -1 }],
        ['non-string tags', null, { message: 'x', tags: [1] }],
    ];

    for (const [name, id, body] of cases) {
        it(`rejects ${name}`, async () => {
            const res = await request('POST', `/matches/${id ?? matchId}/commentary`, body);
            assert.equal(res.status, 400);
        });
    }

    it('returns 404 for a match that does not exist', async () => {
        const res = await request('POST', '/matches/999999/commentary', { message: 'x' });
        assert.equal(res.status, 404);
    });

    it('creates commentary with all fields saved', async () => {
        const res = await request('POST', `/matches/${matchId}/commentary`, {
            minute: 12, sequence: 1, period: '1H', eventType: 'goal', actor: 'Tester',
            team: 'TEST Home', message: 'TEST goal', metadata: { xg: 0.3 }, tags: ['goal'],
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.matchId, matchId);
        assert.equal(res.json.data.minute, 12);
        assert.deepEqual(res.json.data.metadata, { xg: 0.3 });
        assert.deepEqual(res.json.data.tags, ['goal']);
    });
});

describe('GET /matches/:id/commentary', () => {
    let matchId;
    before(async () => {
        matchId = (await createMatch()).json.data.id;
        await request('POST', `/matches/${matchId}/commentary`, { message: 'first', minute: 1 });
        await sleep(20);
        await request('POST', `/matches/${matchId}/commentary`, { message: 'second', minute: 2 });
    });

    it('lists only this match, newest first', async () => {
        const res = await request('GET', `/matches/${matchId}/commentary`);
        assert.equal(res.status, 200);
        assert.equal(res.json.data.length, 2);
        assert.equal(res.json.data[0].message, 'second');
        assert.ok(res.json.data.every((c) => c.matchId === matchId));
    });

    it('respects limit', async () => {
        const res = await request('GET', `/matches/${matchId}/commentary?limit=1`);
        assert.equal(res.json.data.length, 1);
    });

    it('rejects limit over 100', async () => {
        const res = await request('GET', `/matches/${matchId}/commentary?limit=500`);
        assert.equal(res.status, 400);
    });

    it('rejects an invalid id', async () => {
        const res = await request('GET', '/matches/abc/commentary');
        assert.equal(res.status, 400);
    });

    it('returns an empty list for a match with no commentary', async () => {
        const res = await request('GET', '/matches/999999/commentary');
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, []);
    });
});

describe('WebSocket /ws', () => {
    it('sends welcome on connect', async () => {
        const ws = await connect();
        assert.ok(await waitFor(ws, (m) => m.type === 'welcome'));
        ws.close();
    });

    it('accepts clients without a User-Agent', async () => {
        const ws = await connect({});
        assert.ok(await waitFor(ws, (m) => m.type === 'welcome'));
        ws.close();
    });

    it('rejects other paths', async () => {
        const result = await new Promise((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/other`, { headers: HEADERS });
            ws.on('open', () => { ws.close(); resolve('opened'); });
            ws.on('error', () => resolve('rejected'));
        });
        assert.equal(result, 'rejected');
    });

    it('replies with errors for invalid messages', async () => {
        const ws = await connect();
        ws.send('not json');
        assert.ok(await waitFor(ws, (m) => m.message === 'Invalid JSON'));
        ws.send(JSON.stringify({ type: 'hello' }));
        assert.ok(await waitFor(ws, (m) => m.message === 'Unknown message'));
        ws.inbox.length = 0;
        ws.send(JSON.stringify({ type: 'subscribe', matchId: '6' }));
        assert.ok(await waitFor(ws, (m) => m.message === 'Unknown message'));
        ws.close();
    });

    it('broadcasts match_created to every client', async () => {
        const a = await connect();
        const b = await connect();
        const id = (await createMatch()).json.data.id;
        assert.ok(await waitFor(a, (m) => m.type === 'match_created' && m.data.id === id));
        assert.ok(await waitFor(b, (m) => m.type === 'match_created' && m.data.id === id));
        a.close(); b.close();
    });

    it('sends score_update and commentary only to that match\'s subscribers', async () => {
        const id = (await createMatch()).json.data.id;
        const subscriber = await connect();
        const other = await connect();

        subscriber.send(JSON.stringify({ type: 'subscribe', matchId: id }));
        other.send(JSON.stringify({ type: 'subscribe', matchId: 999999 }));
        assert.ok(await waitFor(subscriber, (m) => m.type === 'subscribed'));
        assert.ok(await waitFor(other, (m) => m.type === 'subscribed'));

        await request('PATCH', `/matches/${id}/score`, { homeScore: 1, awayScore: 0 });
        await request('POST', `/matches/${id}/commentary`, { message: 'TEST broadcast' });

        assert.ok(await waitFor(subscriber, (m) => m.type === 'score_update' && m.data.homeScore === 1));
        assert.ok(await waitFor(subscriber, (m) => m.type === 'commentary' && m.data.message === 'TEST broadcast'));
        await sleep(300);
        assert.ok(!other.inbox.some((m) => m.type === 'score_update' || m.type === 'commentary'));

        subscriber.close(); other.close();
    });

    it('stops sending after unsubscribe', async () => {
        const id = (await createMatch()).json.data.id;
        const ws = await connect();
        ws.send(JSON.stringify({ type: 'subscribe', matchId: id }));
        assert.ok(await waitFor(ws, (m) => m.type === 'subscribed'));
        ws.send(JSON.stringify({ type: 'unsubscribe', matchId: id }));
        assert.ok(await waitFor(ws, (m) => m.type === 'unsubscribed'));

        ws.inbox.length = 0;
        await request('PATCH', `/matches/${id}/score`, { homeScore: 5, awayScore: 5 });
        await sleep(400);
        assert.ok(!ws.inbox.some((m) => m.type === 'score_update'));
        ws.close();
    });

    it('broadcasts status_change when a stale match is synced', async () => {
        const ws = await connect();
        const now = Date.now();
        const [stale] = await db.insert(matches).values({
            sport: 'TEST', homeTeam: 'TEST stale ws', awayTeam: 'TEST stale ws', status: 'scheduled',
            startTime: new Date(now - 7200e3), endTime: new Date(now - 3600e3),
        }).returning();
        createdMatchIds.push(stale.id);

        await request('GET', '/matches?limit=100');
        const msg = await waitFor(ws, (m) => m.type === 'status_change' && m.data.id === stale.id);
        assert.ok(msg, 'expected a status_change broadcast');
        assert.equal(msg.data.status, 'finished');
        ws.close();
    });
});

describe('GET /matches/:id', () => {
    it('returns one match', async () => {
        const id = (await createMatch({ homeTeam: 'TEST Solo' })).json.data.id;
        const res = await request('GET', `/matches/${id}`, undefined, { admin: false });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.id, id);
        assert.equal(res.json.data.homeTeam, 'TEST Solo');
    });

    it('returns 404 for an unknown match and 400 for a bad id', async () => {
        assert.equal((await request('GET', '/matches/999999999', undefined, { admin: false })).status, 404);
        assert.equal((await request('GET', '/matches/abc', undefined, { admin: false })).status, 400);
    });
});

describe('GET /matches/:id/head2head', () => {
    it('is an empty list for a match that isn\'t from football-data.org', async () => {
        const id = (await createMatch()).json.data.id;
        const res = await request('GET', `/matches/${id}/head2head`, undefined, { admin: false });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, []);
        assert.equal((await request('GET', '/matches/999999999/head2head', undefined, { admin: false })).status, 404);
    });

    // The handler on its own, with a fake fetcher instead of football-data.org
    it('caches each match and limits fetches to 3 a minute', async () => {
        const savedKey = process.env.FOOTBALL_DATA_API_KEY;
        process.env.FOOTBALL_DATA_API_KEY = 'test-key';
        clearHeadToHeadCache();

        const fetched = [];
        const app = express();
        app.get('/matches/:id/head2head', createHeadToHeadHandler({
            fetcher: async (externalId) => { fetched.push(externalId); return [{ date: '2026-01-01T00:00:00Z', homeTeam: 'A', awayTeam: 'B', homeScore: 1, awayScore: 0 }]; },
        }));
        const local = app.listen(0, '127.0.0.1');
        await new Promise((r) => local.once('listening', r));
        const get = async (id) => {
            const res = await fetch(`http://127.0.0.1:${local.address().port}/matches/${id}/head2head`);
            return { status: res.status, body: await res.json() };
        };

        try {
            const ids = [];
            for (let i = 0; i < 4; i++) {
                const [m] = await db.insert(matches).values({
                    source: 'football-data', externalId: `TEST-h2h-${Date.now()}-${i}`, sport: 'Football',
                    homeTeam: 'TEST A', awayTeam: 'TEST B', status: 'scheduled',
                }).returning();
                createdMatchIds.push(m.id);
                ids.push(m.id);
            }

            assert.equal((await get(ids[0])).body.data.length, 1);
            assert.equal((await get(ids[0])).status, 200); // cached
            assert.equal((await get(ids[1])).status, 200);
            assert.equal((await get(ids[2])).status, 200);
            assert.equal(fetched.length, 3);

            const busy = await get(ids[3]);
            assert.equal(busy.status, 503);
            assert.equal(fetched.length, 3);
        } finally {
            local.close();
            clearHeadToHeadCache();
            if (savedKey === undefined) delete process.env.FOOTBALL_DATA_API_KEY;
            else process.env.FOOTBALL_DATA_API_KEY = savedKey;
        }
    });
});

describe('Cricket fixtures and matches missing from the list', () => {
    const tag = `TEST-${Date.now()}`;
    const apiMatch = (id, when, extra = {}) => ({
        id: `${tag}-${id}`, name: `TEST A vs TEST B, ${id}, TEST Cup`, matchType: 't20', status: '', dateTimeGMT: when,
        teams: ['TEST A', 'TEST B'], score: [], matchStarted: false, matchEnded: false, ...extra,
    });
    const iso = (time) => new Date(time).toISOString().slice(0, 19);
    const byExternal = async (id) => (await db.select().from(matches).where(eq(matches.externalId, `${tag}-${id}`)))[0];
    const insert = async (row) => {
        const [m] = await db.insert(matches).values(row).returning();
        createdMatchIds.push(m.id);
        return m;
    };

    it('saves upcoming fixtures but leaves a match already live alone', async () => {
        const live = await insert({ ...toCricketRow(apiMatch('fx-live', iso(Date.now() - 3600e3), { matchStarted: true })), status: 'live' });
        const created = [];
        await saveFixtures([
            toCricketRow(apiMatch('fx-new', iso(Date.now() + 2 * 86400e3))),
            // /matches can lag: it still has the live one as not started
            toCricketRow(apiMatch('fx-live', iso(Date.now() + 3600e3))),
        ], { onCreated: (m) => created.push(m) });

        const fixture = await byExternal('fx-new');
        createdMatchIds.push(fixture.id);
        assert.equal(fixture.status, 'scheduled');
        assert.deepEqual(created.map((m) => m.id), [fixture.id]);
        assert.equal((await byExternal('fx-live')).status, 'live');
        assert.equal((await byExternal('fx-live')).startTime.getTime(), live.startTime.getTime());
    });

    // Dated 2001 so that only these rows are old enough to be looked up
    it('finishes matches that dropped out of the list, from a lookup or after a time limit', async () => {
        clearSettleState();
        const now = Date.UTC(2001, 0, 20, 12);
        const t20 = '2001-01-10T08:00:00';
        const rows = {
            result: await insert({ ...toCricketRow(apiMatch('result', t20, { matchStarted: true })), status: 'live' }),
            stuck: await insert({ ...toCricketRow(apiMatch('stuck', t20, { matchStarted: true, status: 'TEST A opt to bat' })), status: 'live' }),
            // No format: allowed five days, so it isn't given up on yet
            multiDay: await insert({ ...toCricketRow(apiMatch('multi', '2001-01-18T08:00:00', { matchType: undefined, matchStarted: true })), status: 'live' }),
            seen: await insert({ ...toCricketRow(apiMatch('seen', t20, { matchStarted: true })), status: 'live' }),
        };

        const lookedUp = [];
        const fetchInfo = async (externalId) => {
            lookedUp.push(externalId);
            const id = externalId.slice(tag.length + 1);
            const ended = id === 'result' ? { matchEnded: true, status: 'TEST A won by 9 runs', score: [{ r: 150, w: 4, o: 20, inning: 'TEST A Inning 1' }] } : {};
            const when = id === 'multi' ? '2001-01-18T08:00:00' : t20;
            return { row: toCricketRow(apiMatch(id, when, { matchStarted: true, matchType: id === 'multi' ? undefined : 't20', ...ended })), hitsToday: null, hitsLimit: null };
        };

        const statusChanges = [];
        const result = await settleMissingMatches(new Set([rows.seen.externalId]), { onStatusChange: (m) => statusChanges.push(m.id) }, { now, fetchInfo });

        assert.deepEqual(result, { checked: 3, settled: 2 });
        assert.ok(!lookedUp.includes(rows.seen.externalId));

        const result1 = await byExternal('result');
        assert.equal(result1.status, 'finished');
        assert.equal(result1.homeScore, 150);
        assert.equal(result1.details.statusText, 'TEST A won by 9 runs');

        const stuck = await byExternal('stuck');
        assert.equal(stuck.status, 'finished');
        assert.equal(stuck.details.statusText, null);

        assert.equal((await byExternal('multi')).status, 'live');
        assert.deepEqual(statusChanges.sort(), [rows.result.id, rows.stuck.id].sort());

        // The one still going isn't looked up again on the next sync
        lookedUp.length = 0;
        await settleMissingMatches(new Set(), {}, { now: now + 3 * 60_000, fetchInfo });
        assert.ok(!lookedUp.includes(rows.multiDay.externalId));
        assert.deepEqual(lookedUp, [rows.seen.externalId]);
    });
});

describe('GET /matches/:id/scorecard', () => {
    it('has no scorecard for a match that isn\'t from CricketData.org', async () => {
        const id = (await createMatch()).json.data.id;
        const res = await request('GET', `/matches/${id}/scorecard`, undefined, { admin: false });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { data: null, reason: 'none' });
        assert.equal((await request('GET', '/matches/999999999/scorecard', undefined, { admin: false })).status, 404);
    });

    // The handler on its own, with a fake fetcher and hit count instead of CricketData.org
    it('saves scorecards, refetches live ones only when stale and within the day\'s hits', async () => {
        const savedKey = process.env.CRICKETDATA_API_KEY;
        process.env.CRICKETDATA_API_KEY = 'test-key';
        clearScorecardState();

        const batter = (name, runs, out) => ({ name, dismissal: out ? 'b Henry' : 'batting', out, runs, balls: runs, fours: 0, sixes: 0, strikeRate: 100 });
        let card = { venue: 'Eden Park', toss: null, final: false, innings: [{ side: 'home', number: 1, batting: [batter('Rohit', 30, false)], bowling: [] }] };
        let hits = { left: 80, limit: 100 };
        const fetched = [];

        const app = express();
        app.locals.broadcastCommentary = () => {};
        app.get('/matches/:id/scorecard', createScorecardHandler({
            fetcher: async (externalId) => { fetched.push(externalId); return { scorecard: structuredClone(card), hitsToday: null, hitsLimit: null }; },
            hitsLeft: () => hits,
        }));
        const local = app.listen(0, '127.0.0.1');
        await new Promise((r) => local.once('listening', r));
        const get = async (id) => (await fetch(`http://127.0.0.1:${local.address().port}/matches/${id}/scorecard`)).json();

        const insert = async (overrides) => {
            const [m] = await db.insert(matches).values({
                source: 'cricketdata', externalId: `TEST-card-${Date.now()}-${Math.random()}`, sport: 'Cricket',
                homeTeam: 'TEST India', awayTeam: 'TEST NZ', status: 'live', details: { innings: [], hasScorecard: true }, ...overrides,
            }).returning();
            createdMatchIds.push(m.id);
            return m.id;
        };
        const age = (id) => db.update(cricketScorecards).set({ fetchedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(cricketScorecards.matchId, id));

        try {
            const live = await insert();

            const first = await get(live);
            assert.equal(first.data.venue, 'Eden Park');
            assert.equal(first.data.stale, false);
            assert.equal(fetched.length, 1);

            await get(live); // saved and still fresh
            assert.equal(fetched.length, 1);

            // Stale: fetched again, and what changed becomes a feed line
            card.innings[0].batting = [batter('Rohit', 52, true)];
            await age(live);
            assert.equal((await get(live)).data.innings[0].batting[0].runs, 52);
            assert.equal(fetched.length, 2);
            const lines = await db.select().from(commentary).where(eq(commentary.matchId, live));
            assert.deepEqual(lines.map((l) => l.message).sort(), ['Fifty for Rohit · 52 off 52', 'Out: Rohit b Henry · 52 (52)']);

            // Too few hits left for the score sync: the saved one, marked stale
            hits = { left: 35, limit: 100 };
            await age(live);
            const stale = await get(live);
            assert.equal(stale.data.stale, true);
            assert.equal(fetched.length, 2);

            // ...and nothing at all for a match with no saved scorecard
            assert.deepEqual(await get(await insert()), { data: null, reason: 'limit' });
            hits = { left: 80, limit: 100 };

            // A finished match is fetched once and kept
            const done = await insert({ status: 'finished' });
            await get(done);
            await age(done);
            assert.equal((await get(done)).data.final, true);
            assert.equal(fetched.length, 3);

            // No hits spent on matches without a scorecard, or not started yet
            assert.deepEqual(await get(await insert({ details: { hasScorecard: false } })), { data: null, reason: 'unavailable' });
            assert.deepEqual(await get(await insert({ status: 'scheduled' })), { data: null, reason: 'not_started' });
            assert.equal(fetched.length, 3);
        } finally {
            local.close();
            clearScorecardState();
            if (savedKey === undefined) delete process.env.CRICKETDATA_API_KEY;
            else process.env.CRICKETDATA_API_KEY = savedKey;
        }
    });
});

describe('GET /competitions', () => {
    // Codes no real competition uses, so the tests never touch synced data
    const CODE = 'TSTX';
    const OLD_CODE = 'TSTY';
    const day = 24 * 60 * 60 * 1000;
    const date = (offsetDays) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
    const table = [{ position: 1, team: 'TEST FC', crest: null, played: 3, won: 3, draw: 0, lost: 0, goalsFor: 7, goalsAgainst: 1, goalDifference: 6, points: 9 }];
    const scorers = [{ player: 'TEST Player', team: 'TEST FC', crest: null, played: 3, goals: 4, assists: null, penalties: null }];

    before(async () => {
        await saveCompetitionStats(
            { code: CODE, name: 'TEST League', area: 'Testland', emblem: null, season: { startDate: date(-30), endDate: date(60), currentMatchday: 3 } },
            { standings: [{ stage: 'REGULAR_SEASON', group: null, table }], scorers },
        );
        // A season that ended months ago isn't listed
        await saveCompetitionStats(
            { code: OLD_CODE, name: 'TEST Old Cup', area: 'Testland', emblem: null, season: { startDate: date(-200), endDate: date(-100), currentMatchday: 7 } },
            { standings: [], scorers: [] },
        );
    });

    after(async () => {
        await db.delete(competitionStats).where(inArray(competitionStats.code, [CODE, OLD_CODE]));
    });

    it('lists competitions in season, without their tables', async () => {
        const res = await request('GET', '/competitions', undefined, { admin: false });
        assert.equal(res.status, 200);
        const listed = res.json.data.find((c) => c.code === CODE);
        assert.equal(listed.name, 'TEST League');
        assert.equal(listed.standings, undefined);
        assert.ok(!res.json.data.some((c) => c.code === OLD_CODE));
    });

    it('returns one competition\'s table and top scorers, any letter case', async () => {
        const res = await request('GET', `/competitions/${CODE.toLowerCase()}`, undefined, { admin: false });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data.standings[0].table, table);
        assert.deepEqual(res.json.data.scorers, scorers);
    });

    it('updates a competition in place when it is saved again', async () => {
        await saveCompetitionStats(
            { code: CODE, name: 'TEST League', area: 'Testland', emblem: null, season: { startDate: date(-30), endDate: date(60), currentMatchday: 4 } },
            { standings: [{ stage: 'REGULAR_SEASON', group: null, table: [{ ...table[0], played: 4, points: 12 }] }], scorers },
        );
        const res = await request('GET', `/competitions/${CODE}`, undefined, { admin: false });
        assert.equal(res.json.data.standings[0].table[0].points, 12);
        assert.equal(res.json.data.season.currentMatchday, 4);
    });

    it('returns 404 for an unknown competition and 400 for a malformed code', async () => {
        assert.equal((await request('GET', '/competitions/ZZZZ9', undefined, { admin: false })).status, 404);
        assert.equal((await request('GET', '/competitions/not-a-code!', undefined, { admin: false })).status, 400);
    });
});

describe('Cricket points tables', () => {
    // Series ids no real series uses; the synced matches are dated 2002, so
    // only these rows are near the `now` passed in
    const tag = `tst-${Date.now()}`;
    const CUP = `${tag}-cup`;
    const TOUR = `${tag}-tour`;
    const PAIR = `${tag}-pair`;
    const LISTED = `${tag}-listed`;
    const EMPTY = `${tag}-empty`;
    const now = Date.UTC(2002, 2, 10, 12);
    const day = 24 * 60 * 60 * 1000;

    const insert = async (id, seriesId, competition, status, daysAgo) => {
        const startTime = new Date(now - daysAgo * day);
        const [m] = await db.insert(matches).values({
            source: 'cricketdata', externalId: `${tag}-${id}`, sport: 'Cricket', competition,
            homeTeam: 'TEST A', awayTeam: 'TEST B', status, startTime, endTime: new Date(startTime.getTime() + 4 * 3600e3),
            details: { format: 't20', innings: [], seriesId },
        }).returning();
        createdMatchIds.push(m.id);
        return m;
    };

    const team = (teamname, wins, loss) => ({ teamname, matches: wins + loss, wins, loss, ties: 0, nr: 0 });
    const asked = [];
    const fetchPoints = async (id) => {
        asked.push(id);
        const teams = id === PAIR ? [team('TEST A', 1, 0), team('TEST B', 0, 1)]
            : [team('TEST A', 1, 1), team('TEST B', 0, 2), team('TEST C', 2, 0)];
        return { table: toPointsTable(teams), hitsToday: 5, hitsLimit: 100 };
    };
    const stored = async (code) => (await db.select().from(competitionStats).where(eq(competitionStats.code, code)))[0];
    // TEST Cup is played in two groups; asked once, then kept with the table
    const groupsAsked = [];
    const fetchGroups = async (id) => {
        groupsAsked.push(id);
        return { groups: { 'test a': 'Group 1', 'test c': 'Group 1', 'test b': 'Group 2' }, hitsToday: 6, hitsLimit: 100 };
    };

    after(async () => {
        await db.delete(competitionStats).where(inArray(competitionStats.code, [CUP, TOUR, PAIR, LISTED, EMPTY]));
    });

    it('fetches tables for tournaments with results, not for tours', async () => {
        const cup = await insert('c1', CUP, 'TEST Cup 2002', 'finished', 3);
        await insert('c2', CUP, 'TEST Cup 2002', 'finished', 1);
        await insert('c3', CUP, 'TEST Cup 2002', 'scheduled', -2);
        await insert('t1', TOUR, 'TEST A tour of TEST B 2002', 'finished', 1);
        await insert('p1', PAIR, 'TEST Pair Series 2002', 'finished', 1);

        const hits = [];
        const fetched = await syncCricketTables({ now, fetchPoints, fetchGroups, onHits: (h) => hits.push(h) });
        assert.equal(fetched, 2);
        assert.deepEqual(asked.sort(), [CUP, PAIR].sort());
        assert.deepEqual(hits[0], { hitsToday: 5, hitsLimit: 100 });

        const row = await stored(CUP);
        assert.equal(row.sport, 'Cricket');
        assert.equal(row.name, 'TEST Cup 2002');
        assert.deepEqual(row.scorers, []);
        assert.deepEqual(row.standings.map((g) => [g.group, g.table.map((t) => [t.position, t.team, t.points])]), [
            ['Group 1', [[1, 'TEST C', 4], [2, 'TEST A', 2]]],
            ['Group 2', [[1, 'TEST B', 0]]],
        ]);
        assert.deepEqual(groupsAsked, [CUP]);
        assert.deepEqual(row.season, {
            startDate: cup.startTime.toISOString(), endDate: new Date(now + 2 * day).toISOString(), finishedMatches: 2, recheck: false,
            groups: { 'test a': 'Group 1', 'test c': 'Group 1', 'test b': 'Group 2' }, groupsAt: new Date(now).toISOString(),
        });
        // A table of two is a bilateral series: saved empty, so it isn't asked again
        assert.deepEqual((await stored(PAIR)).standings, []);
        assert.equal(await stored(TOUR), undefined);
    });

    it('fetches again only after a new result', async () => {
        asked.length = 0;
        // As if the tables were fetched at `now`
        await db.update(competitionStats).set({ updatedAt: new Date(now) }).where(inArray(competitionStats.code, [CUP, PAIR]));
        assert.equal(await syncCricketTables({ now: now + 20 * 60_000, fetchPoints, fetchGroups }), 0);

        await db.update(matches).set({ status: 'finished' }).where(eq(matches.externalId, `${tag}-c3`));
        // Not yet: CricketData.org gets 15 minutes to count it
        assert.equal(await syncCricketTables({ now: now + 5 * 60_000, fetchPoints, fetchGroups }), 0);
        assert.equal(await syncCricketTables({ now: now + 20 * 60_000, fetchPoints, fetchGroups }), 1);
        assert.deepEqual(asked, [CUP]);
        assert.equal((await stored(CUP)).season.finishedMatches, 3);
        // The groups were kept, not asked for again
        assert.deepEqual(groupsAsked, [CUP]);
        assert.equal((await stored(CUP)).standings.length, 2);

        // Once more an hour later, and then not again
        await db.update(competitionStats).set({ updatedAt: new Date(now) }).where(eq(competitionStats.code, CUP));
        asked.length = 0;
        assert.equal(await syncCricketTables({ now: now + 30 * 60_000, fetchPoints, fetchGroups }), 0);
        assert.equal(await syncCricketTables({ now: now + 61 * 60_000, fetchPoints, fetchGroups }), 1);
        await db.update(competitionStats).set({ updatedAt: new Date(now) }).where(eq(competitionStats.code, CUP));
        assert.equal(await syncCricketTables({ now: now + 3 * 3600e3, fetchPoints, fetchGroups }), 0);
        assert.deepEqual(asked, [CUP]);
    });

    it('lists cricket tables after football, leaving out series without one', async () => {
        const date = (offsetDays) => new Date(Date.now() + offsetDays * day).toISOString();
        const season = { startDate: date(-10), endDate: date(5), finishedMatches: 4 };
        const table = toPointsTable([team('TEST A', 2, 0), team('TEST B', 1, 1), team('TEST C', 0, 2)]);
        await saveCompetitionStats(
            { code: LISTED, sport: 'Cricket', name: 'TEST Listed Cup', area: null, emblem: null, season },
            { standings: [{ stage: null, group: null, table }], scorers: [] },
        );
        await saveCompetitionStats(
            { code: EMPTY, sport: 'Cricket', name: 'TEST Empty Series', area: null, emblem: null, season },
            { standings: [], scorers: [] },
        );

        const res = await request('GET', '/competitions', undefined, { admin: false });
        const list = res.json.data;
        const listed = list.find((c) => c.code === LISTED);
        assert.equal(listed.sport, 'Cricket');
        assert.equal(listed.hasTable, undefined);
        assert.ok(!list.some((c) => c.code === EMPTY));
        // Football, then cricket, then basketball
        const order = ['Football', 'Cricket', 'Basketball'];
        const ranks = list.map((c) => order.indexOf(c.sport));
        assert.deepEqual(ranks, [...ranks].sort((x, y) => x - y));

        const one = await request('GET', `/competitions/${LISTED.toUpperCase()}`, undefined, { admin: false });
        assert.equal(one.status, 200);
        assert.deepEqual(one.json.data.standings[0].table, table);
    });
});

describe('GET /health', () => {
    it('reports the database and football sync status', async () => {
        const res = await request('GET', '/health', undefined, { admin: false });
        assert.equal(res.status, 200);
        assert.equal(res.json.status, 'ok');
        assert.deepEqual(res.json.db, { ok: true });
        // The test server runs without a football-data.org key
        assert.equal(res.json.footballSync.enabled, false);
        assert.equal(res.json.footballSync.stale, false);
    });
});

describe('Shutdown and crash handling', () => {
    // Starts a separate server. `preload` is code run inside it via --import,
    // used to simulate errors without adding test code to the app. The errors
    // are triggered by SIGUSR2 once the server is up, so the app's handlers
    // are installed by then.
    async function startServer(port, preload) {
        const args = preload
            ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'src/index.js']
            : ['src/index.js'];
        const child = spawn('node', args, {
            env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', FOOTBALL_DATA_API_KEY: '', CRICKETDATA_API_KEY: '' },
            stdio: 'ignore',
        });
        const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
        await waitForServer(`http://127.0.0.1:${port}`);
        return { child, exited };
    }

    it('on SIGTERM, tells WebSocket clients to reconnect and exits cleanly', async () => {
        const port = 8767;
        const { child, exited } = await startServer(port);

        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: HEADERS });
        await new Promise((resolve) => ws.on('open', resolve));
        const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));

        child.kill('SIGTERM');

        assert.equal(await closed, 1001);
        assert.equal(await exited, 0);
    });

    it('keeps serving after an unhandled promise rejection', async () => {
        const port = 8768;
        const { child } = await startServer(port, "process.on('SIGUSR2', () => { Promise.reject(new Error('TEST rejection')) })");
        try {
            child.kill('SIGUSR2');
            await sleep(500);
            const res = await fetch(`http://127.0.0.1:${port}/`, { headers: HEADERS });
            assert.equal(res.status, 200);
        } finally {
            child.kill();
        }
    });

    it('exits with code 1 after an uncaught exception, so a supervisor restarts it', async () => {
        const { child, exited } = await startServer(8769, "process.on('SIGUSR2', () => setImmediate(() => { throw new Error('TEST crash') }))");
        child.kill('SIGUSR2');
        assert.equal(await exited, 1);
    });
});
