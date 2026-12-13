// Adapter for Live Tennis API (v1). Turns their match format into rows for our
// `matches` table, so the rest of the app never sees provider-specific data.
// Docs: https://docs.livetennisapi.com/reference.html
//
// The free plan has live and upcoming matches and any single match by id
// (finished ones included), at 100 requests a day. Finished-match listings
// are a paid plan, so results come from looking each match up by id.

import { MATCH_STATUS } from '../validation/matches.js';

export const SOURCE = 'livetennisapi';

const BASE_URL = 'https://api.livetennisapi.com/api/public/v1';

// "Main matches": main-draw singles at these levels
export const MAIN_TIERS = [
    'grand_slam', 'atp_finals', 'wta_finals', 'atp_1000', 'wta_1000', 'atp_500', 'wta_500',
    'next_gen_finals', 'united_cup', 'davis_cup', 'bjk_cup', 'laver_cup', 'olympics',
];

const STATUS_MAP = {
    upcoming: MATCH_STATUS.SCHEDULED,
    live: MATCH_STATUS.LIVE,
    completed: MATCH_STATUS.FINISHED,
    cancelled: MATCH_STATUS.FINISHED,
};

// They don't send an end time; best of five at the Slams (men) runs longer.
// Only used for sorting and display.
const HOUR_MS = 60 * 60 * 1000;
const durationMs = (match) => (match.tier === 'grand_slam' && match.gender === 'men' ? 4 * HOUR_MS : 2.5 * HOUR_MS);

const playerName = (p) => p?.name?.trim() || null;

// Their score is player-major: games [[p1 set 1, p1 set 2], [p2 set 1, …]].
// Ours is one entry per set: [{ home: 6, away: 4 }, …]
function setScores(score) {
    const [p1 = [], p2 = []] = score?.games ?? [];
    return Array.from({ length: Math.max(p1.length, p2.length) }, (_, i) => ({ home: p1[i] ?? 0, away: p2[i] ?? 0 }));
}

// Converts one Live Tennis API match into a `matches` row. Returns null for
// matches we can't store (players not known yet, or no time).
export function toMatchRow(match) {
    const homeTeam = playerName(match.players?.p1);
    const awayTeam = playerName(match.players?.p2);
    // When it actually started (rain and earlier matches delay play, by a
    // day sometimes), else when it's scheduled
    const when = match.live_at ?? match.scheduled_time;
    const status = STATUS_MAP[match.status];
    if (!homeTeam || !awayTeam || !when || !status) return null;

    const startTime = new Date(when);
    if (Number.isNaN(startTime.getTime())) return null;

    const score = match.score ?? null;
    const [p1Sets = 0, p2Sets = 0] = score?.sets ?? [];
    const live = status === MATCH_STATUS.LIVE;

    return {
        source: SOURCE,
        externalId: String(match.id),
        sport: 'Tennis',
        competition: match.tournament?.trim() || null,
        homeTeam,
        awayTeam,
        status,
        startTime,
        endTime: new Date(startTime.getTime() + durationMs(match)),
        // Sets won
        homeScore: p1Sets,
        awayScore: p2Sets,
        details: {
            sets: setScores(score),
            // The game in progress ("30", "40", "AD") and who is serving
            points: live && score?.points ? { home: String(score.points[0]), away: String(score.points[1]) } : null,
            server: live && score?.server ? (score.server === 1 ? 'home' : 'away') : null,
            round: match.round ?? null,
            tier: match.tier ?? null,
            tour: match.tour ?? null,
            surface: match.surface ?? null,
            winner: match.winner === 1 ? 'home' : match.winner === 2 ? 'away' : null,
            // completed, retired, walkover…; 'cancelled' when it wasn't played
            outcome: match.status === 'cancelled' ? 'cancelled' : match.outcome ?? null,
        },
    };
}

// One request. Errors carry the HTTP status, and for the daily quota the
// time it resets.
async function call(path, params, apiKey) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value != null) query.append(key, value);

    const res = await fetch(`${BASE_URL}/${path}${query.size ? `?${query}` : ''}`, { headers: { 'X-API-Key': apiKey } });
    if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const error = new Error(`Live Tennis API responded ${res.status}${body.error ? ` (${body.error})` : ''}`);
        error.status = res.status;
        if (body.scope === 'day' && body.resets_at) error.resetsAt = Date.parse(body.resets_at);
        throw error;
    }
    return res.json();
}

const MAIN = { tier: MAIN_TIERS.join(','), draw: 'singles', is_qualifying: 'false', limit: 200 };

// Main-draw singles at the main levels that are live, or upcoming
export async function fetchMainMatches(status, { apiKey = process.env.LIVE_TENNIS_API_KEY } = {}) {
    const body = await call('matches', { ...MAIN, status }, apiKey);
    return (body.data ?? []).map(toMatchRow).filter(Boolean);
}

// One match by id, finished ones included
export async function fetchMatch(id, { apiKey = process.env.LIVE_TENNIS_API_KEY } = {}) {
    const body = await call(`matches/${encodeURIComponent(id)}`, {}, apiKey);
    const match = body.data ?? body;
    return match?.id ? toMatchRow(match) : null;
}
