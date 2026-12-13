import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_BOARDS, displayName, toMatchRow } from '../src/providers/lichess.js';
import { nextDelay, roundsToFetch } from '../src/jobs/chess-sync.js';
import { describeChange } from '../src/live/match-events.js';
import { chessFooter, points, resultText } from '../client/src/lib/chess.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

// Game 1 of the 2026 World Championship, from GET /api/broadcast/-/-/{roundId}
const finished = fixture('lichess-round-finished.json');
const { round, tour, games: [game1] } = finished;

describe('Lichess adapter', () => {
    it('turns "Surname, Given" into "Given Surname"', () => {
        assert.equal(displayName('Sindarov, Javokhir'), 'Javokhir Sindarov');
        assert.equal(displayName('Gukesh D'), 'Gukesh D');
        assert.equal(displayName('  '), null);
    });

    it('converts a finished game: White at home, a draw as 1–1 half-points', () => {
        const row = toMatchRow(game1, round, tour);
        assert.equal(row.source, 'lichess');
        assert.equal(row.externalId, `${round.id}:${game1.id}`);
        assert.equal(row.sport, 'Chess');
        assert.equal(row.competition, 'FIDE World Chess Championship 2026');
        assert.deepEqual([row.homeTeam, row.awayTeam, row.status], ['Javokhir Sindarov', 'Gukesh D', 'finished']);
        assert.deepEqual([row.homeScore, row.awayScore], [1, 1]);
        assert.equal(row.details.result, '½-½');
        assert.equal(row.details.round, 'Game 1');
        assert.deepEqual(row.details.black, { title: 'GM', rating: 2710, fed: 'IND' });
        assert.equal(row.details.toMove, null);
        assert.equal(row.details.url, `${round.url}/${game1.id}`);
        assert.equal(row.startTime.getTime(), round.startsAt);
    });

    it('is scheduled before the round, live after its start, with the side to move', () => {
        const upcoming = { ...round, finished: false, finishedAt: undefined };
        const game = { ...game1, status: '*', fen: 'r4rk1/8/8/8/8/8/8/R5K1 b - - 0 30' };
        assert.equal(toMatchRow(game, upcoming, tour, round.startsAt - 1).status, 'scheduled');
        const live = toMatchRow(game, upcoming, tour, round.startsAt + 1);
        assert.equal(live.status, 'live');
        assert.equal(live.details.toMove, 'away');
        assert.deepEqual([live.homeScore, live.awayScore], [0, 0]);
    });

    it('scores wins as 2–0, and skips unplayed or unpaired games', () => {
        assert.deepEqual(['homeScore', 'awayScore'].map((k) => toMatchRow({ ...game1, status: '0-1' }, round, tour)[k]), [0, 2]);
        assert.equal(toMatchRow({ ...game1, status: '*' }, round, tour), null);
        assert.equal(toMatchRow({ ...game1, players: [game1.players[0]] }, round, tour), null);
        assert.ok(MAX_BOARDS >= 10);
    });
});

describe('Chess sync schedule', () => {
    const now = Date.parse('2026-11-25T15:00:00Z');
    const HOUR = 3600e3;
    const rounds = [
        { id: 'done', startsAt: now - 30 * HOUR, finished: true },
        { id: 'old', startsAt: now - 26 * HOUR, finished: true },
        { id: 'live', startsAt: now - HOUR, finished: false },
        { id: 'next', startsAt: now + 20 * HOUR, finished: false },
        { id: 'later', startsAt: now + 50 * HOUR, finished: false },
    ];
    const done = new Set(['done']);

    it('fetches live rounds every time, finished ones once, pairings on a refresh', () => {
        assert.deepEqual(roundsToFetch(rounds, { done, refreshed: false, now }), { ids: ['old', 'live'], live: true });
        assert.deepEqual(roundsToFetch(rounds, { done, refreshed: true, now }).ids, ['old', 'live', 'next']);
    });

    it('stops checking every minute on a round whose relay died', () => {
        const stuck = [{ id: 'stuck', startsAt: now - 20 * HOUR, finished: false }];
        assert.deepEqual(roundsToFetch(stuck, { done, refreshed: false, now }), { ids: [], live: false });
        assert.deepEqual(roundsToFetch(stuck, { done, refreshed: true, now }).ids, ['stuck']);
    });

    it('waits a minute while live, else until the next round or tours refresh', () => {
        assert.equal(nextDelay({ live: true, rounds, toursAt: now, now }), 60_000);
        assert.equal(nextDelay({ live: false, rounds, toursAt: now, now }), 15 * 60_000);
        const soon = [{ startsAt: now + 5 * 60_000 }];
        assert.equal(nextDelay({ live: false, rounds: soon, toursAt: now, now }), 4 * 60_000);
        assert.equal(nextDelay({ live: false, rounds: [], toursAt: now - 20 * 60_000, now }), 60_000);
    });
});

describe('Chess feed lines and labels', () => {
    const base = toMatchRow(game1, round, tour);
    const at = (status, result, [homeScore, awayScore]) => ({ ...base, status, homeScore, awayScore, details: { ...base.details, result } });
    const scheduled = at('scheduled', null, [0, 0]);
    const live = at('live', null, [0, 0]);

    it('says when a game starts and how it ended', () => {
        assert.deepEqual(describeChange(scheduled, live).map((e) => e.message), ['Game started · Javokhir Sindarov has White']);
        assert.deepEqual(describeChange(live, live), []);
        assert.deepEqual(describeChange(live, at('finished', '0-1', [0, 2])), [
            { eventType: 'result', team: 'Gukesh D', message: 'Gukesh D wins with Black · 0–1' },
        ]);
        assert.equal(describeChange(live, at('finished', '½-½', [1, 1]))[0].message, 'Draw · Javokhir Sindarov ½–½ Gukesh D');
    });

    it('labels the card', () => {
        assert.deepEqual([points(base, 'home'), points(base, 'away')], ['½', '½']);
        assert.equal(points(live, 'home'), '–');
        assert.equal(resultText(base.details), '½–½');
        assert.equal(chessFooter(base.details), 'Game 1 · 2782 v 2710');
    });
});
