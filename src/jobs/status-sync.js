import { and, eq, inArray, lt, ne } from 'drizzle-orm';
import { db } from '../db/db.js';
import { matches } from '../db/schema.js';
import { syncMatchStatus } from '../utils/match-status.js';
import { MATCH_STATUS } from '../validation/matches.js';

const DEFAULT_INTERVAL_MS = 30_000;

// How long past its expected end a match from a provider that isn't being
// synced stays live
const UNSYNCED_GRACE_MS = 60 * 60_000;

// Provider matches get their status from the provider. When its sync is off
// (no API key, e.g. on a dev machine), nothing updates them, and those that
// were live when it stopped would show as live forever. Once well past their
// expected end they're marked finished; the score stays as last synced.
// `sources`: the providers whose sync isn't running. Returns the changed rows.
export async function settleUnsyncedMatches(sources, { now = Date.now() } = {}) {
    if (sources.length === 0) return [];
    return db
        .update(matches)
        .set({ status: MATCH_STATUS.FINISHED })
        .where(and(
            inArray(matches.source, sources),
            eq(matches.status, MATCH_STATUS.LIVE),
            lt(matches.endTime, new Date(now - UNSYNCED_GRACE_MS)),
        ))
        .returning();
}

// Brings each match's status up to date with the current time and calls
// onChange(match) for every match whose status actually changed.
// Only manual matches: provider matches get their status from the provider,
// which knows about delays and extra time.
export async function syncStatuses(matchList, onChange) {
    const manualMatches = matchList.filter((match) => match.source === 'manual');

    await Promise.all(manualMatches.map(async (match) => {
        const previous = match.status;
        let changed = false;

        await syncMatchStatus(match, async (status) => {
            // Only update if the status is still what we read. If the job and a
            // GET /matches request sync the same match at once, only one of them
            // updates the row, so the change is broadcast exactly once.
            const rows = await db
                .update(matches)
                .set({ status })
                .where(and(eq(matches.id, match.id), eq(matches.status, previous)))
                .returning({ id: matches.id });

            changed = rows.length > 0;
        });

        if (changed) onChange?.(match);
    }));
}

// Runs syncStatuses on a timer so statuses change (and get broadcast) even when
// nobody is calling GET /matches. `unsyncedSources()`: the providers whose
// sync isn't running (see settleUnsyncedMatches). Returns a function that
// stops the job.
export function startStatusSync({ onChange, unsyncedSources = () => [], intervalMs = DEFAULT_INTERVAL_MS } = {}) {
    let running = false;

    async function tick() {
        // Skip this tick if the previous one is still running (e.g. slow DB)
        if (running) return;
        running = true;

        try {
            // A finished match can't change status again, and provider matches
            // get their status from the provider, so only active manual matches
            const active = await db
                .select()
                .from(matches)
                .where(and(ne(matches.status, MATCH_STATUS.FINISHED), eq(matches.source, 'manual')));

            await syncStatuses(active, onChange);

            const settled = await settleUnsyncedMatches(unsyncedSources());
            for (const match of settled) onChange?.(match);
            if (settled.length) console.log(`Marked ${settled.length} unsynced live match(es) as finished`);
        } catch (e) {
            console.error('Status sync failed:', e);
        } finally {
            running = false;
        }
    }

    tick();
    const timer = setInterval(tick, intervalMs);

    return () => clearInterval(timer);
}
