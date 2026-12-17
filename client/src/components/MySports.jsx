import { useEffect, useRef, useState } from 'react'
import { Check, SlidersHorizontal } from 'lucide-react'

const LABELS = { Basketball: 'NBA' }
const label = (sport) => LABELS[sport] ?? sport

// "My sports": a button that opens a small panel of sports to follow. The
// choice is saved in this browser (lib/mySports.js); none chosen = all sports.
export function MySports({ sports, selected, onChange }) {
  const [open, setOpen] = useState(false)
  const box = useRef(null)
  const chosen = (sport) => selected.some((s) => s.toLowerCase() === sport.toLowerCase())

  // Closes on a click outside or Escape
  useEffect(() => {
    if (!open) return
    const onClick = (e) => {
      if (!box.current?.contains(e.target)) setOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const toggle = (sport) =>
    onChange(chosen(sport) ? selected.filter((s) => s.toLowerCase() !== sport.toLowerCase()) : [...selected, sport])

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`flex items-center gap-2 rounded-md border px-3.5 py-1.5 text-sm font-bold tracking-wider uppercase transition ${
          selected.length ? 'border-cyan/60 text-cyan' : 'border-line bg-panel text-muted hover:border-muted hover:text-ink'
        }`}
      >
        <SlidersHorizontal className="size-4" aria-hidden />
        {selected.length ? 'Edit my sports' : 'Choose my sports'}
      </button>

      {open && (
        <div className="absolute left-0 z-20 mt-2 w-64 rounded-lg border border-line bg-panel p-3 shadow-xl">
          <p className="text-sm font-bold tracking-[0.15em] uppercase">My sports</p>
          <p className="mt-1 text-xs text-muted">Only these show in Live, Fixtures and Results. Saved on this device.</p>
          <ul className="mt-3 space-y-1">
            {sports.map((sport) => (
              <li key={sport}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={chosen(sport)}
                  onClick={() => toggle(sport)}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left font-semibold tracking-wide uppercase hover:bg-line/40"
                >
                  <span
                    className={`grid size-5 place-items-center rounded-sm border ${chosen(sport) ? 'border-amber bg-amber text-on-amber' : 'border-line'}`}
                    aria-hidden
                  >
                    {chosen(sport) && <Check className="size-3.5" />}
                  </span>
                  {label(sport)}
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-between border-t border-line pt-3">
            <button
              type="button"
              onClick={() => onChange([])}
              disabled={!selected.length}
              className="text-xs font-bold tracking-[0.12em] text-muted uppercase hover:text-ink disabled:opacity-40"
            >
              Show all sports
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-md bg-amber px-3 py-1 text-xs font-bold tracking-[0.12em] text-on-amber uppercase"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
