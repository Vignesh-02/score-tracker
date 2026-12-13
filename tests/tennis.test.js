import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAIN_TIERS, toMatchRow } from '../src/providers/livetennisapi.js';
import { DAILY_LIMIT, nextDelay } from '../src/jobs/tennis-sync.js';
import { describeChange, setsLine } from '../src/live/match-events.js';
import { setsText, tennisClock } from '../client/src/lib/tennis.js';

// Shaped like the live match in Live Tennis API's quickstart
const liveMatch = {
    id: 21131, tournament: 'Nitto ATP Finals', tour: 'atp', tier: 'atp_finals', surface: 'hard', round: 'Final',
    status: 'live', draw: 'singles', gender: 'men', scheduled_time: '2026-11-22T17:00:00Z',
    players: { p1: { name: 'Chase Ferguson' }, p2: { name: 'Scott Jones' } },
    score: { sets: [1, 0], games: [[6, 3], [4, 4]], points: ['30', '40'], server: 1 },
    winner: null, outcome: null,
};

describe('Live Tennis API adapter', () => {
    it('converts a live match: sets won, games per set, the game and the server', () => {
        const row = toMatchRow(liveMatch);
        assert.equal(row.source, 'livetennisapi');
        assert.equal(row.externalId, '21131');
        assert.equal(row.sport, 'Tennis');
        assert.equal(row.competition, 'Nitto ATP Finals');
        assert.deepEqual([row.homeTeam, row.awayTeam, row.status], ['Chase Ferguson', 'Scott Jones', 'live']);
        assert.deepEqual([row.homeScore, row.awayScore], [1, 0]);
        assert.deepEqual(row.details.sets, [{ home: 6, away: 4 }, { home: 3, away: 4 }]);
        assert.deepEqual(row.details.points, { home: '30', away: '40' });
        assert.equal(row.details.server, 'home');
        assert.equal(row.details.round, 'Final');
    });

    it('converts a finished match with its winner, and an upcoming one', () => {
        const done = toMatchRow({
            ...liveMatch, status: 'completed', winner: 2, outcome: 'retired',
            score: { sets: [1, 1], games: [[6, 3], [4, 6]], points: null, server: null },
        });
        assert.equal(done.status, 'finished');
        assert.equal(done.details.winner, 'away');
        assert.equal(done.details.outcome, 'retired');
        assert.equal(done.details.points, null);

        const next = toMatchRow({ ...liveMatch, status: 'upcoming', score: null });
        assert.deepEqual([next.status, next.homeScore, next.details.sets], ['scheduled', 0, []]);
        assert.equal(toMatchRow({ ...liveMatch, status: 'cancelled' }).details.outcome, 'cancelled');
    });

    it('skips matches without both players or a time', () => {
        assert.equal(toMatchRow({ ...liveMatch, players: { p1: { name: 'A' }, p2: null } }), null);
        assert.equal(toMatchRow({ ...liveMatch, scheduled_time: null, live_at: null }), null);
    });

    it('asks only for the main levels', () => {
        assert.ok(MAIN_TIERS.includes('grand_slam') && MAIN_TIERS.includes('atp_500'));
        assert.ok(!MAIN_TIERS.includes('atp_250') && !MAIN_TIERS.includes('challenger_125'));
    });
});

describe('Tennis sync pace (100 requests a day)', () => {
    const now = Date.parse('2026-11-22T12:00:00Z');
    const MIN = 60_000;

    it('spreads the rest of the day while a match is on, 10 to 60 min apart', () => {
        // 80 left after the reserve, 12 hours to midnight: about 13.5 min
        assert.equal(Math.round(nextDelay({ live: true, used: 10, now }) / MIN), 14);
        assert.equal(nextDelay({ live: true, used: 0, now: Date.parse('2026-11-22T23:00:00Z') }), 10 * MIN);
        assert.equal(nextDelay({ live: true, used: 85, now }), 60 * MIN);
    });

    it('sleeps until just before the next match, at most 3 hours', () => {
        assert.equal(nextDelay({ live: false, nextStart: now + 60 * MIN, used: 5, now }), 55 * MIN);
        assert.equal(nextDelay({ live: false, nextStart: now + 10 * 3600e3, used: 5, now }), 180 * MIN);
        assert.equal(nextDelay({ live: false, nextStart: null, used: 5, now }), 180 * MIN);
    });

    it('waits for midnight UTC once the day is spent', () => {
        assert.equal(nextDelay({ live: true, used: DAILY_LIMIT, now }), 12 * 3600e3 + MIN);
    });
});

describe('Tennis feed lines', () => {
    const base = toMatchRow(liveMatch);
    const at = (overrides, details = {}) => ({ ...base, ...overrides, details: { ...base.details, ...details } });

    it('says when a match starts, then a line per set, none per game', () => {
        const before = toMatchRow({ ...liveMatch, status: 'upcoming', score: null });
        const start = at({ homeScore: 0, awayScore: 0 }, { sets: [{ home: 0, away: 0 }] });
        assert.deepEqual(describeChange(before, start).map((e) => e.message), ['Match started']);
        assert.deepEqual(describeChange(start, at({ homeScore: 0, awayScore: 0 }, { sets: [{ home: 2, away: 1 }] })), []);

        const set1 = at({ homeScore: 0, awayScore: 0 }, { sets: [{ home: 5, away: 4 }] });
        const set2 = at({ homeScore: 1, awayScore: 0 }, { sets: [{ home: 6, away: 4 }, { home: 0, away: 0 }] });
        assert.deepEqual(describeChange(set1, set2), [
            { eventType: 'set', team: 'Chase Ferguson', period: 'S1', message: 'Set 1 to Chase Ferguson 6–4 · Chase Ferguson leads 1–0' },
        ]);
        const level = at({ homeScore: 1, awayScore: 1 }, { sets: [{ home: 6, away: 4 }, { home: 3, away: 6 }, { home: 0, away: 0 }] });
        assert.equal(describeChange(set2, level)[0].message, 'Set 2 to Scott Jones 6–3 · 1–1 in sets');
    });

    it("gives the result from the winner's side, with retirements", () => {
        const live = at({ homeScore: 1, awayScore: 1 }, { sets: [{ home: 6, away: 4 }, { home: 3, away: 6 }, { home: 2, away: 5 }] });
        const won = at({ status: 'finished', homeScore: 1, awayScore: 2 }, {
            sets: [{ home: 6, away: 4 }, { home: 3, away: 6 }, { home: 2, away: 6 }], winner: 'away', outcome: 'completed', points: null,
        });
        assert.deepEqual(describeChange(live, won).map((e) => e.message), ['Scott Jones wins 4–6 6–3 6–2']);

        const retired = { ...won, homeScore: 1, awayScore: 1, details: { ...won.details, sets: won.details.sets.slice(0, 2), winner: 'home', outcome: 'retired' } };
        assert.deepEqual(describeChange(live, retired).map((e) => e.message), ['Chase Ferguson wins 6–4 3–6 (retired)']);
        assert.equal(setsLine(won, 'home'), '6–4 3–6 2–6');
    });

    it('labels the live state for the card', () => {
        assert.equal(tennisClock(base.details), 'Set 2 · 30–40');
        assert.equal(setsText(base.details), '6–4 3–4');
        assert.equal(tennisClock({ sets: [] }), null);
    });
});

// A real live match from GET /matches?status=live (23 November 2026, trimmed
// to the fields we read): scheduled the day before, started late
const { data: [realLive] } = JSON.parse(readFileSync(new URL('./fixtures/livetennisapi-live.json', import.meta.url)));

describe('Live Tennis API adapter on a real response', () => {
    it('converts it, starting at the time play began', () => {
        const row = toMatchRow(realLive);
        assert.equal(row.status, 'live');
        assert.equal(row.competition, 'ITF W75 Florianopolis Women');
        assert.equal(row.homeTeam, 'Jennifer Rosa Dourado Zimermman');
        assert.equal(row.startTime.toISOString(), '2026-11-23T12:14:26.291Z');
        assert.deepEqual(row.details.sets, [{ home: 1, away: 5 }]);
        assert.deepEqual(row.details.points, { home: '30', away: '15' });
        assert.equal(row.details.server, 'home');
    });
});
