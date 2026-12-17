// Adapter for Lichess broadcasts: the live relays of over-the-board chess
// events. Turns their games into rows for our `matches` table.
// Docs: https://lichess.org/api#tag/Broadcasts
//
// Free and without a key. Lichess asks for one request at a time, and a
// minute's pause after a 429.

import { MATCH_STATUS } from '../validation/matches.js';

export const SOURCE = 'lichess';

const BASE_URL = 'https://lichess.org/api';
const USER_AGENT = 'KhelScores (+https://khelscores.com)';

// Lichess ranks broadcasts by tier; 5 is its top level (the World
// Championship, the Candidates, the Grand Chess Tour, Norway Chess…)
export const TOP_TIER = 5;

// Big opens have hundreds of boards; the top ones are listed first
export const MAX_BOARDS = 12;

const HOUR_MS = 60 * 60 * 1000;
// They don't send an end time. Only used for sorting and display.
const DURATION_MS = { standard: 6 * HOUR_MS, rapid: 2 * HOUR_MS, blitz: HOUR_MS };

// PGN names are "Surname, Given": "Sindarov, Javokhir" → "Javokhir Sindarov".
// Names without one comma ("Gukesh D") are kept as they are.
export function displayName(name) {
    const trimmed = name?.trim();
    if (!trimmed) return null;
    const parts = trimmed.split(',').map((p) => p.trim());
    return parts.length === 2 && parts[0] && parts[1] ? `${parts[1]} ${parts[0]}` : trimmed;
}

// White's points, Black's points, as half-points so they fit the integer
// score columns: a win is 2–0 and a draw 1–1
const POINTS = { '1-0': [2, 0], '0-1': [0, 2], '½-½': [1, 1] };

const player = (p) => ({ title: p?.title ?? null, rating: p?.rating ?? null, fed: p?.fed ?? null });

// Whose move it is, from the FEN: White plays the home side
function toMove(fen) {
    const side = fen?.split(' ')[1];
    return side === 'w' ? 'home' : side === 'b' ? 'away' : null;
}

// One game of a round's response into a `matches` row, or null when it can't
// be stored (players not paired yet, no start time). `round` and `tour` are
// the response's own; `now` decides whether an unfinished game is live.
export function toMatchRow(game, round, tour, now = Date.now()) {
    const [white, black] = game.players ?? [];
    const homeTeam = displayName(white?.name);
    const awayTeam = displayName(black?.name);
    if (!homeTeam || !awayTeam || !round?.startsAt) return null;

    const result = POINTS[game.status] ? game.status : null;
    let status;
    if (result) status = MATCH_STATUS.FINISHED;
    else if (round.finished) return null; // not played, or the relay lost it
    else status = now >= round.startsAt ? MATCH_STATUS.LIVE : MATCH_STATUS.SCHEDULED;

    const startTime = new Date(round.startsAt);
    const [homeScore, awayScore] = POINTS[result] ?? [0, 0];
    const speed = tour.info?.fideTC ?? 'standard';

    return {
        source: SOURCE,
        externalId: `${round.id}:${game.id}`,
        sport: 'Chess',
        competition: tour.name?.trim() || null,
        homeTeam,
        awayTeam,
        status,
        startTime,
        endTime: new Date(startTime.getTime() + (DURATION_MS[speed] ?? DURATION_MS.standard)),
        homeScore,
        awayScore,
        details: {
            result,
            round: round.name ?? null,
            // home is White, away is Black
            white: player(white),
            black: player(black),
            toMove: status === MATCH_STATUS.LIVE ? toMove(game.fen) : null,
            speed,
            timeControl: tour.info?.tc ?? null,
            location: tour.info?.location ?? null,
            url: round.url ? `${round.url}/${game.id}` : null,
        },
    };
}

// One request. Errors carry the HTTP status.
async function call(path) {
    const res = await fetch(`${BASE_URL}/${path}`, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
    if (!res.ok) {
        const error = new Error(`Lichess responded ${res.status}`);
        error.status = res.status;
        throw error;
    }
    return res.json();
}

// The top-tier events that are on now, plus those that ended recently (from
// the first page of past ones): [{ id, name, dates }]
export async function fetchTopTours() {
    const body = await call('broadcast/top?page=1');
    const all = [...(body.active ?? []), ...(body.past?.currentPageResults ?? [])];
    const seen = new Map();
    for (const { tour } of all) {
        if (tour?.tier >= TOP_TIER && !seen.has(tour.id)) seen.set(tour.id, { id: tour.id, name: tour.name, dates: tour.dates ?? [] });
    }
    return [...seen.values()];
}

// An event's rounds: [{ id, name, startsAt, finished, ongoing }]
export async function fetchRounds(tourId) {
    const body = await call(`broadcast/${encodeURIComponent(tourId)}`);
    return (body.rounds ?? []).map((r) => ({
        id: r.id, name: r.name, startsAt: r.startsAt ?? null, finished: Boolean(r.finished), ongoing: Boolean(r.ongoing),
    }));
}

// A round's games (the top MAX_BOARDS), as rows, and whether it has finished
export async function fetchRound(roundId, { now = Date.now() } = {}) {
    const body = await call(`broadcast/-/-/${encodeURIComponent(roundId)}`);
    const rows = (body.games ?? []).slice(0, MAX_BOARDS).map((g) => toMatchRow(g, body.round, body.tour, now)).filter(Boolean);
    return { rows, finished: Boolean(body.round?.finished) };
}
