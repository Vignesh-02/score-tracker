// Chess games from Lichess broadcasts. home is White, away is Black; the
// scores are half-points (a win 2–0, a draw 1–1). details = { result: '1-0' |
// '0-1' | '½-½' | null, round, white, black: { title, rating, fed }, toMove:
// 'home' | 'away' | null, speed, timeControl, location, url }
// (src/providers/lichess.js)

export const isChess = (match) => match.sport?.toLowerCase() === 'chess'

// A side's points for the score cell: "1", "0" or "½"
export function points(match, side) {
  const result = match.details?.result
  if (!result) return '–'
  const [white, black] = result.split('-')
  return side === 'home' ? white : black
}

// "1–0", "½–½"
export const resultText = (details) => details?.result?.replace('-', '–') ?? null

// "GM · 2710 · IND"
export const playerLine = (p) => [p?.title, p?.rating, p?.fed].filter(Boolean).join(' · ')

// The card's footer: "Game 2 · 2710 v 2782"
export function chessFooter(details) {
  const ratings = details?.white?.rating && details?.black?.rating ? `${details.white.rating} v ${details.black.rating}` : null
  return [details?.round, ratings].filter(Boolean).join(' · ')
}

const SPEEDS = { standard: 'Classical', rapid: 'Rapid', blitz: 'Blitz' }
export const speedLabel = (speed) => SPEEDS[speed] ?? null
