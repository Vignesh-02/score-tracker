import { useEffect, useState } from 'react'

// The sports a visitor follows, saved in this browser only (no accounts).
// Empty means everything. Other tabs of the site pick up a change.

const KEY = 'khelscores:my-sports'

// The usual order of sports; any others follow by name
export const SPORT_ORDER = ['Football', 'Cricket', 'Basketball', 'Tennis', 'Chess']

function read() {
  try {
    const value = JSON.parse(window.localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((s) => typeof s === 'string') : []
  } catch {
    return [] // blocked storage, or a private window
  }
}

function write(sports) {
  try {
    if (sports.length) window.localStorage.setItem(KEY, JSON.stringify(sports))
    else window.localStorage.removeItem(KEY)
  } catch {
    // Not saved, but still applied until the page is closed
  }
}

export function useMySports() {
  const [sports, setSports] = useState(read)

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === KEY) setSports(read())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const update = (next) => {
    write(next)
    setSports(next)
  }

  return [sports, update]
}
