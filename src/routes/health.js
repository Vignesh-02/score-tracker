import { Router } from 'express';
import { checkDatabase } from '../db/db.js';
import { getFootballSyncStatus } from '../jobs/football-sync.js';
import { getCricketSyncStatus } from '../jobs/cricket-sync.js';
import { getBasketballSyncStatus } from '../jobs/basketball-sync.js';
import { getTennisSyncStatus } from '../jobs/tennis-sync.js';
import { getChessSyncStatus } from '../jobs/chess-sync.js';
import { getFootballStatsSyncStatus } from '../jobs/football-stats-sync.js';

// This long without a success means scores on screen may be out of date.
// Football syncs every 60s; cricket every 3-15 min, or every 20-40 min when its
// daily budget is low (always on the free plan).
const FOOTBALL_STALE_AFTER_MS = 5 * 60_000;
const CRICKET_STALE_AFTER_MS = 3 * 60 * 60_000;
// NBA syncs every 30s while a game is on, every 10 min otherwise
const BASKETBALL_STALE_AFTER_MS = 30 * 60_000;

// Not stale during the first few minutes after start, before its first success
function isStale(sync, staleAfterMs) {
    if (!sync.enabled) return false;
    const lastSuccess = sync.lastSuccessAt ? new Date(sync.lastSuccessAt).getTime() : null;
    return lastSuccess ? Date.now() - lastSuccess > staleAfterMs : process.uptime() * 1000 > staleAfterMs;
}

// Monitors may call this often, so the database check is reused for a few
// seconds rather than querying on every request
const DB_CHECK_CACHE_MS = 5_000;

// GET /health, for uptime monitors, load balancers and process supervisors.
// 200 while the server can serve requests (status 'ok', or 'degraded' when the
// football, cricket or NBA sync is behind, since that's a third-party problem and restarting
// won't fix it). 503 when the database is unreachable or the server is shutting
// down, so traffic moves elsewhere.
export function healthRouter({ isShuttingDown }) {
    const router = Router();
    let cachedDb = null;
    let cachedAt = 0;

    async function databaseStatus() {
        if (!cachedDb || Date.now() - cachedAt > DB_CHECK_CACHE_MS) {
            cachedDb = await checkDatabase();
            cachedAt = Date.now();
        }
        return cachedDb;
    }

    router.get('/', async (req, res) => {
        // No caching by browsers or proxies; every check should be fresh
        res.set('Cache-Control', 'no-store');

        if (isShuttingDown()) {
            return res.status(503).json({ status: 'shutting_down' });
        }

        const db = await databaseStatus();
        const football = getFootballSyncStatus();
        const cricket = getCricketSyncStatus();
        const footballStale = isStale(football, FOOTBALL_STALE_AFTER_MS);
        const cricketStale = isStale(cricket, CRICKET_STALE_AFTER_MS);
        const basketball = getBasketballSyncStatus();
        const basketballStale = isStale(basketball, BASKETBALL_STALE_AFTER_MS);

        const status = !db.ok ? 'down' : footballStale || cricketStale || basketballStale ? 'degraded' : 'ok';

        res.status(db.ok ? 200 : 503).json({
            status,
            uptimeSeconds: Math.round(process.uptime()),
            db,
            footballSync: { ...football, stale: footballStale },
            cricketSync: { ...cricket, stale: cricketStale },
            basketballSync: { ...basketball, stale: basketballStale },
            // Informational only: it can sleep for hours when nothing is on
            tennisSync: getTennisSyncStatus(),
            // Informational only: no events can be on
            chessSync: getChessSyncStatus(),
            // Informational only: old tables don't make the server degraded
            footballStatsSync: getFootballStatsSyncStatus(),
        });
    });

    return router;
}
