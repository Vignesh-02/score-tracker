// Tennis matches from Live Tennis API carry details = { sets: [{ home, away }],
// points: { home, away } | null, server: 'home' | 'away' | null, round, tier,
// surface, winner, outcome } (src/providers/livetennisapi.js)

export const isTennis = (match) => match.sport?.toLowerCase() === 'tennis'

// Games per set: "6–4 3–6 2–1"
export function setsText(details) {
  return (details?.sets ?? [])
    .filter((s) => s.home || s.away)
    .map((s) => `${s.home}–${s.away}`)
    .join(' ')
}

// The live status label: "Set 2 · 30–15"
export function tennisClock(details) {
  const sets = details?.sets ?? []
  if (sets.length === 0) return null
  const points = details.points ? ` · ${details.points.home}–${details.points.away}` : ''
  return `Set ${sets.length}${points}`
}

const TIERS = {
  grand_slam: 'Grand Slam', atp_finals: 'ATP Finals', wta_finals: 'WTA Finals', atp_1000: 'ATP Masters 1000',
  wta_1000: 'WTA 1000', atp_500: 'ATP 500', wta_500: 'WTA 500', next_gen_finals: 'Next Gen Finals',
  united_cup: 'United Cup', davis_cup: 'Davis Cup', bjk_cup: 'Billie Jean King Cup', laver_cup: 'Laver Cup', olympics: 'Olympics',
}
export const tierLabel = (tier) => TIERS[tier] ?? null
