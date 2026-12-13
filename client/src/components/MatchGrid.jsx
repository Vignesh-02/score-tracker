import { AnimatePresence, LayoutGroup } from 'motion/react'
import { MatchCard, MatchCardSkeleton } from './MatchCard.jsx'
import { groupByDay, groupBySport } from '../lib/matches.js'
import { formatDay } from '../lib/format.js'
import { useNow } from '../lib/useNow.js'

function Cards({ matches }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <AnimatePresence initial={false}>
        {matches.map((match) => (
          <MatchCard key={match.id} match={match} />
        ))}
      </AnimatePresence>
    </div>
  )
}

function DayHeading({ accent, children, count }) {
  return (
    <h3 className="mb-4 flex items-center gap-3 text-base font-bold tracking-[0.2em] uppercase">
      <span className={`h-4 w-1 rounded-full ${accent}`} aria-hidden />
      {children}
      <span className="font-mono text-xs font-medium tracking-normal text-muted">{count}</span>
      <span className="h-px flex-1 bg-line" aria-hidden />
    </h3>
  )
}

function dayLabel({ key, matches }, now) {
  if (key === 'overdue') return 'Awaiting update'
  if (key === 'tbc') return 'Date to be confirmed'
  return formatDay(matches[0].startTime, now)
}

// "Basketball" is all NBA for now
const SPORT_HEADINGS = { Basketball: 'NBA' }

// One tab's matches. Fixtures and results are split by day ("Today",
// "Tomorrow", "Sat 14 Nov"); live matches by sport (`bySport`: the sports to
// put first, then `sportOrder`), or one grid when they're all one sport.
export function MatchGrid({ matches, byDay = false, bySport = null, sportOrder = [], accent = 'bg-amber' }) {
  const now = useNow()
  const sports = bySport ? groupBySport(matches, bySport, sportOrder) : []

  return (
    // LayoutGroup lets cards slide into place as others leave the tab
    <LayoutGroup>
      {sports.length > 1 ? (
        <div className="space-y-8">
          {sports.map(({ key, matches: list }) => (
            <section key={key} aria-label={SPORT_HEADINGS[key] ?? key}>
              <DayHeading accent={accent} count={list.length}>
                {SPORT_HEADINGS[key] ?? key}
              </DayHeading>
              <Cards matches={list} />
            </section>
          ))}
        </div>
      ) : byDay ? (
        <div className="space-y-8">
          {groupByDay(matches, now).map((day) => (
            <section key={day.key} aria-label={dayLabel(day, now)}>
              <DayHeading accent={day.key === 'overdue' ? 'bg-warn' : accent} count={day.matches.length}>
                {dayLabel(day, now)}
              </DayHeading>
              <Cards matches={day.matches} />
            </section>
          ))}
        </div>
      ) : (
        <Cards matches={matches} />
      )}
    </LayoutGroup>
  )
}

export function MatchGridSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {[0, 1, 2, 3].map((i) => (
        <MatchCardSkeleton key={i} />
      ))}
    </div>
  )
}
