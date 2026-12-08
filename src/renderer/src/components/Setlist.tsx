import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useDismiss } from './useEscape'
import type { RundownEntry, ShowEntry, BreakEntry } from '../../../shared/concert'
import { songNumber } from '../../../shared/concert'

const entryName = (e: RundownEntry) =>
  e.type === 'show' ? ((e as ShowEntry).show.name || 'Untitled') : ((e as BreakEntry).label || 'Break')

/** Ime brez številke na začetku, če je enaka mestu pesmi ("01 Opener" na 01 -> "Opener"). */
function nameWithoutNumber(e: RundownEntry, num: string): string {
  const name = entryName(e)
  if (num === '\u2014') return name
  const m = name.match(/^\s*0*(\d+)[\s._:-]+(.+)$/)
  return m && Number(m[1]) === Number(num) && m[2].trim() ? m[2].trim() : name
}

// Setlist (⌘L, F4): navpičen seznam celega večera kot cue list v QLabu. Ura, začetni TC, fps,
// BPM, dolžina in opombe imajo prostor, ki ga zavihek nima; filter po imenu, številki in opombah.
// SETUP: klik izbere, dvojni klik ureja, vlečenje premakne. SHOW: samo izbira (App zahteva drugi
// pritisk, kot pri kartici).
// V SHOW (F4b, S15) je list ob desnem robu čez stolpec COMING, pod kontrolnim pasom: UNLINK, GO in
// STOP ostanejo vidni in delujejo na prvi pritisk (pritisk zunaj lista ga ne zapre; Esc, ✕, ⌘L ga).

// Dolžina kot na preglednem traku in pri REMAINING (F9): konec zadnjega clipa ali zvoka, ne
// nastavljena dolžina timelinea (ta je bila 1:00, trak 0:50)
/** Konec vsebine v sli\u010dicah (0 = prazen timeline); tudi kartice v SETUP (CardRow). */
export function contentEndFrames(sh: ShowEntry['show']): number {
  const fps = sh.frameRate, toF = (t: string) => { const [h, m, s, f] = t.split(':').map(Number); return ((h * 60 + m) * 60 + s) * fps + f }
  let end = 0
  for (const t of sh.tracks) if (t.type === 'layer') for (const c of t.clips) end = Math.max(end, toF(c.time) + toF(c.duration))
  const a = sh.audioTrack
  if (a?.duration) end = Math.max(end, toF(a.startOffset ?? '00:00:00:00') + Math.round(a.duration * fps))
  return end
}
function contentLength(sh: ShowEntry['show']): string {
  const fps = sh.frameRate, end = contentEndFrames(sh)
  if (!end) return '\u2014'
  const p = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return `${p(end / fps / 3600)}:${p(end / fps / 60 % 60)}:${p(end / fps % 60)}:${p(end % fps)}`
}

const clockLabel = (src: string) => src === 'ltc-b' ? 'LTC B' : src === 'ltc-a' || src === 'ltc' ? 'LTC A' : 'INT'

export function Setlist({ rundown, activeId, showMode, confirmEntryId, onSelect, onEdit, onReorder, onClose }: {
  rundown: RundownEntry[]
  activeId: string
  showMode: boolean
  confirmEntryId: string | null
  onSelect: (id: string) => void
  onEdit: (id: string) => void
  onReorder: (next: RundownEntry[]) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const sheet = showMode
  useDismiss(!sheet, ref, onClose)
  // List: Esc ga zapre (pritisk drugam gre naprej, na pas)
  useEffect(() => {
    if (!sheet) return
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', esc, true)
    return () => window.removeEventListener('keydown', esc, true)
  }, [sheet, onClose])
  // List se poravna s sliko pod pasom (vrh) in s stolpcem COMING (širina), kakor ju je postavil ShowMain
  const [box, setBox] = useState<{ top: number; width: number } | null>(null)
  useLayoutEffect(() => {
    if (!sheet) return
    const place = () => {
      const row = document.querySelector('.show-main-row')?.getBoundingClientRect()
      const col = document.querySelector('.show-main-row > .show-column')?.getBoundingClientRect()
      setBox({ top: row ? Math.round(row.top) : 176, width: Math.max(380, Math.round(col ? window.innerWidth - col.left : 400)) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [sheet])
  const [filter, setFilter] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return rundown.map((e, idx) => ({ e, idx, num: songNumber(rundown, idx) }))
      .filter(r => !q || r.num.includes(q) || entryName(r.e).toLowerCase().includes(q) || (r.e.notes ?? '').toLowerCase().includes(q))
  }, [rundown, filter])
  const activeIdx = rundown.findIndex(e => e.id === activeId)
  const shows = rundown.filter(e => e.type === 'show').length

  return (
    <div className={`setlist${sheet ? ' sheet' : ''}`} ref={ref} role="dialog" aria-label="Setlist"
      style={sheet && box ? { top: box.top, width: box.width } : undefined}>
      <div className="setlist-head">
        <span className="setlist-title">Setlist</span>
        <span className="setlist-count">{shows} timelines · {rundown.length - shows} breaks</span>
        {/* V SHOW se filter ne izbere sam: Space (Play / Stop) in Enter (GO) ostaneta operaterju */}
        <input className="setlist-filter" autoFocus={!showMode} placeholder="Filter: name, number, notes" value={filter}
          onChange={e => setFilter(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && rows.length === 1) onSelect(rows[0].e.id)
          }} />
        <button className="btn ghost modal-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
      </div>
      <div className="setlist-cols">
        <span>#</span><span>Name</span><span>Clock</span><span>Start</span><span>fps</span><span>BPM</span><span>Length</span><span>Notes</span>
      </div>
      <div className="setlist-body">
        {rows.map(({ e, idx, num }) => {
          const sh = e.type === 'show' ? (e as ShowEntry).show : null
          const isActive = e.id === activeId
          const cls = `setlist-row${isActive ? ' active' : ''}${idx === activeIdx + 1 ? ' next' : ''}${idx < activeIdx && showMode ? ' played' : ''}${e.type === 'break' ? ' break' : ''}${overId === e.id && dragId ? ' over' : ''}`
          return (
            <div key={e.id} className={cls} style={{ ['--entry-color' as any]: e.color }}
              draggable={!showMode && !filter}
              onDragStart={ev => { setDragId(e.id); ev.dataTransfer.effectAllowed = 'move' }}
              onDragOver={ev => { if (dragId) { ev.preventDefault(); setOverId(e.id) } }}
              onDrop={ev => {
                ev.preventDefault()
                if (dragId && dragId !== e.id) {
                  const from = rundown.findIndex(x => x.id === dragId)
                  const list = rundown.filter(x => x.id !== dragId)
                  list.splice(list.findIndex(x => x.id === e.id) + (from < idx ? 1 : 0), 0, rundown[from])
                  onReorder(list)
                }
                setDragId(null); setOverId(null)
              }}
              onDragEnd={() => { setDragId(null); setOverId(null) }}
              onClick={() => onSelect(e.id)}
              onDoubleClick={() => { if (!showMode) onEdit(e.id) }}>
              <span className="setlist-num mono">{e.type === 'break' ? '⏸' : num}</span>
              <span className="setlist-name">
                {nameWithoutNumber(e, num)}
                {isActive && <span className="chip">{showMode ? 'Now' : 'Open'}</span>}
                {confirmEntryId === e.id && <span className="chip warn blink">Again: switch</span>}
              </span>
              <span className="mono">{sh ? clockLabel(sh.clock.source) : '\u2014'}</span>
              <span className="mono">{sh ? (sh.clock.offset || '00:00:00:00') : ''}</span>
              <span className="mono">{sh ? sh.frameRate : ''}</span>
              <span className="mono">{sh?.bpm ? `${sh.bpm}${sh.tempoMap && sh.tempoMap.length > 1 ? '~' : ''}` : '\u2014'}</span>
              <span className="mono">{sh ? contentLength(sh) : (e as BreakEntry).duration}</span>
              <span className="setlist-notes" title={e.notes || ''}>{e.notes}</span>
            </div>
          )
        })}
        {!rows.length && <div className="setlist-empty">Nothing matches "{filter}"</div>}
      </div>
      <div className="setlist-foot">
        {showMode ? 'SHOW: click selects (while playing, click twice). Esc closes.' : 'Click: open · double-click: edit · drag: reorder (without a filter) · Esc closes'}
      </div>
    </div>
  )
}
