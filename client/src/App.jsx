import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { Header } from './components/Header.jsx'
import { Filters } from './components/Filters.jsx'
import { MatchGrid, MatchGridSkeleton } from './components/MatchGrid.jsx'
import { Tabs } from './components/Tabs.jsx'
import { Tables } from './components/Tables.jsx'
import { MatchPage } from './components/MatchPage.jsx'
import { useRoute } from './lib/route.js'
import { tabId, tabPanelId } from './lib/tabs.js'
import { fetchMatches, matchesQueryKey } from './lib/api.js'
import { ALL, MATCH_TABS, STATUS, TAB, filterMatches, filterOptions, groupMatches, isOverdue, matchesForTab, onlySports } from './lib/matches.js'
import { SPORT_ORDER, useMySports } from './lib/mySports.js'
import { formatCountdown, formatKickoff } from './lib/format.js'
import { useNow } from './lib/useNow.js'
import { useFilters } from './lib/useFilters.js'
import { useMatchSubscriptions } from './live/hooks.js'
import { useLiveMatchUpdates } from './live/useLiveMatchUpdates.js'

function EmptyPanel({ title, children }) {
  return (
    <div className="rounded-lg border border-dashed border-line p-10 text-center">
      <p className="text-xl font-bold tracking-[0.15em] uppercase">{title}</p>
      {children}
    </div>
  )
}

const actionClass =
  'mt-4 rounded-md border border-amber px-4 py-2 font-bold tracking-[0.15em] text-amber uppercase transition hover:bg-amber/10'

// Shown in the Live tab when nothing is on: the next kick-off, so the page
// still says something useful during an international break or overnight
function NothingLive({ next, fixtures, onShowFixtures }) {
  const now = useNow()

  return (
    <EmptyPanel title="Nothing live right now">
      {next ? (
        <>
          <p className="mt-4 text-sm font-bold tracking-[0.2em] text-muted uppercase">Next up</p>
          <p className="mt-1 text-2xl font-semibold tracking-wide uppercase">
            {next.homeTeam} <span className="text-muted">vs</span> {next.awayTeam}
          </p>
          <p className="mt-1 text-muted">{next.competition ?? next.sport}</p>
          <p className="mt-2 font-mono text-sm text-amber">
            {formatKickoff(next.startTime, now)} · {formatCountdown(next.startTime, now)}
          </p>
          <button type="button" onClick={onShowFixtures} className={actionClass}>
            See all {fixtures} fixtures
          </button>
        </>
      ) : (
        <p className="mt-1 text-muted">Nothing is scheduled in the next two weeks either.</p>
      )}
    </EmptyPanel>
  )
}

const TAB_ACCENT = { [TAB.LIVE]: 'bg-live', [TAB.FIXTURES]: 'bg-amber', [TAB.RESULTS]: 'bg-muted' }

function Matches() {
  const { data: matches, isPending, error, refetch, isRefetching } = useQuery({
    queryKey: matchesQueryKey,
    queryFn: () => fetchMatches(),
  })
  const [filters, setFilters] = useFilters()
  const [mySports, setMySports] = useMySports()
  const now = useNow()

  // score_update is only sent to subscribers, so every live match is subscribed
  // to, whichever tab is open
  useMatchSubscriptions(matches?.filter((m) => m.status === STATUS.LIVE).map((m) => m.id) ?? [])

  if (isPending) return <MatchGridSkeleton />

  if (error) {
    return (
      <div className="rounded-lg border border-live/50 bg-panel p-6">
        <p className="text-lg font-bold tracking-[0.15em] text-live uppercase">Couldn't load matches</p>
        <p className="mt-1 text-muted">{error.message}</p>
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isRefetching}
          className="mt-4 flex items-center gap-2 rounded-md bg-amber px-4 py-2 font-bold tracking-[0.15em] text-on-amber uppercase transition hover:brightness-110 disabled:opacity-60"
        >
          <RefreshCw className={`size-4 ${isRefetching ? 'animate-spin' : ''}`} aria-hidden />
          Try again
        </button>
      </div>
    )
  }

  const { tab } = filters
  const isFiltered = filters.sport !== ALL || filters.competition !== ALL

  // "My sports" narrows "All"; picking one sport's chip shows that sport
  // whether or not it's one of them
  const base = filters.sport === ALL ? onlySports(matches, mySports) : matches
  const allSports = [...new Set([...SPORT_ORDER, ...matches.map((m) => m.sport).filter(Boolean)])]

  // Tab counts follow the sport and competition filters; the sport and
  // competition counts follow the open tab. Tables has no count.
  const groups = groupMatches(filterMatches(base, filters), now)
  const counts = Object.fromEntries(MATCH_TABS.map((t) => [t, matchesForTab(groups, t).length]))

  if (tab === TAB.TABLES) {
    return (
      <div className="space-y-6">
        <Tabs tab={tab} counts={counts} onChange={(t) => setFilters({ tab: t })} />
        <div role="tabpanel" id={tabPanelId(tab)} aria-labelledby={tabId(tab)}>
          <Tables
            competitionName={filters.competition}
            sportName={filters.sport}
            mySports={mySports}
            matches={matches}
            onSelect={(competition) => setFilters({ sport: competition.sport, competition: competition.name })}
          />
        </div>
      </div>
    )
  }

  const shown = matchesForTab(groups, tab)
  const inTab = matchesForTab(groupMatches(matches, now), tab)
  const inTabMine = matchesForTab(groupMatches(base, now), tab)
  const clearFilters = () => setFilters({ sport: ALL, competition: ALL })

  let content
  if (shown.length > 0) {
    content = (
      <MatchGrid
        matches={shown}
        byDay={tab !== TAB.LIVE}
        // Live: a section per sport, the visitor's sports first
        bySport={tab === TAB.LIVE ? mySports : null}
        sportOrder={SPORT_ORDER}
        accent={TAB_ACCENT[tab]}
      />
    )
  } else if (tab === TAB.LIVE) {
    const next = groups.upcoming.find((m) => !isOverdue(m, now) && m.startTime)
    content = <NothingLive next={next} fixtures={counts[TAB.FIXTURES]} onShowFixtures={() => setFilters({ tab: TAB.FIXTURES })} />
  } else {
    content = (
      <EmptyPanel title={tab === TAB.FIXTURES ? 'No fixtures in the next two weeks' : 'No recent results'}>
        {!isFiltered && mySports.length > 0 ? (
          <>
            <p className="mt-1 text-muted">Nothing in your sports. Other sports may have some.</p>
            <button type="button" onClick={() => setMySports([])} className={actionClass}>
              Show all sports
            </button>
          </>
        ) : isFiltered ? (
          <>
            <p className="mt-1 text-muted">Try another sport or competition.</p>
            <button type="button" onClick={clearFilters} className={actionClass}>
              Clear filters
            </button>
          </>
        ) : (
          <p className="mt-1 text-muted">New matches appear here automatically as soon as they are added.</p>
        )}
      </EmptyPanel>
    )
  }

  return (
    <div className="space-y-6">
      <Tabs tab={tab} counts={counts} onChange={(t) => setFilters({ tab: t })} />

      <Filters
        options={filterOptions(matches, filters.sport, inTab)}
        filters={filters}
        total={inTabMine.length}
        onChange={setFilters}
        mySports={mySports}
        allSports={allSports}
        onMySportsChange={setMySports}
      />

      <div role="tabpanel" id={tabPanelId(tab)} aria-labelledby={tabId(tab)}>
        {content}
      </div>
    </div>
  )
}

function MatchCount() {
  const { data: matches } = useQuery({ queryKey: matchesQueryKey, queryFn: () => fetchMatches() })
  if (!matches) return null

  return (
    <span className="font-mono text-xs text-muted">{matches.length} matches</span>
  )
}

export default function App() {
  useLiveMatchUpdates()
  const { matchId } = useRoute()

  return (
    <div className="mx-auto max-w-7xl space-y-8 px-4 py-6 sm:px-6 sm:py-8">
      <Header />

      {matchId ? (
        // key: a fresh page (and subscription) for each match
        <MatchPage key={matchId} id={matchId} />
      ) : (
        <section aria-labelledby="matches-heading">
          <div className="mb-5 flex items-center justify-between gap-3">
            <h2 id="matches-heading" className="text-2xl font-bold tracking-[0.12em] uppercase">
              Matches
            </h2>
            <MatchCount />
          </div>
          <Matches />
        </section>
      )}
    </div>
  )
}
