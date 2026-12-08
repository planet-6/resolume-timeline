import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useDismiss } from './useEscape'
import type { RundownEntry, ShowEntry, BreakEntry } from '../../../shared/concert'
import { songNumber } from '../../../shared/concert'
import { contentEndFrames } from './Setlist'

// Vrstica kartic v SETUP (F2a): kartice po 280 px, vrstica se premika vodoravno kot zavihki v
// Chromu (kolesce, puščici ◂ ▸, meni "▾ n/m" z vsemi vnosi). Odprta kartica je zapolnjena, NEXT
// ima modro obrobo, ▶ LIVE med predvajanjem. Na desni, poravnano s stolpcem doka:
// "+ Timeline / Break ▾" in "Setlist ⌘L".

export const CARD_W = 280

export const entryName = (e: RundownEntry) =>
  e.type === 'show' ? ((e as ShowEntry).show.name || 'Untitled') : ((e as BreakEntry).label || 'Break')

/** Ime brez številke na začetku, če je enaka mestu pesmi ("01 Opener" na 01 -> "Opener"). */
export function nameWithoutNumber(e: RundownEntry, num: string): string {
  const name = entryName(e)
  if (num === '\u2014') return name
  const m = name.match(/^\s*0*(\d+)[\s._:-]+(.+)$/)
  return m && Number(m[1]) === Number(num) && m[2].trim() ? m[2].trim() : name
}

const tcSourceLabel = (src: string) => src === 'ltc-b' ? 'LTC B' : src === 'ltc-a' || src === 'ltc' ? 'LTC A' : 'INT'

/** Kratka dolžina: 10:31, nad uro 1:10:31 (sličice ne povedo ničesar na kartici). */
export function shortDuration(frames: number, fps: number): string {
  const s = Math.floor(frames / fps)
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`
}
/** "00:20:00:00" -> "20:00" (premor, brez sličic). */
function shortTc(tc: string): string {
  const [h, m, s] = tc.split(':').map(Number)
  const p = (n: number) => String(n || 0).padStart(2, '0')
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`
}

/** Druga vrstica kartice: ura · začetni TC · dolžina vsebine · BPM ("~" = tempo se spreminja). */
function cardMeta(e: RundownEntry): string {
  if (e.type === 'break') return `⏸ ${shortTc((e as BreakEntry).duration)}`
  const sh = (e as ShowEntry).show
  const src = tcSourceLabel(sh.clock.source)
  const start = sh.clock.offset || '00:00:00:00'
  const end = contentEndFrames(sh)
  const parts = [src]
  // Notranja ura od 00:00:00:00 ne potrebuje začetnega TC
  if (!(src === 'INT' && start === '00:00:00:00')) parts.push(start)
  parts.push(end ? shortDuration(end, sh.frameRate) : '\u2014')
  if (sh.bpm) parts.push(`${sh.bpm}${sh.tempoMap && sh.tempoMap.length > 1 ? '~' : ''}`)
  return parts.join(' · ')
}

interface Props {
  rundown: RundownEntry[]
  activeId: string
  playing: boolean
  confirmEntryId: string | null
  dockWidth: number                 // širina stolpca doka od desnega roba okna; 0 = dok zaprt
  onSelect: (id: string) => void
  onReorder: (next: RundownEntry[]) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  onDuplicate: (id: string) => void
  onAddShow: (afterId?: string) => void
  onAddBreak: (afterId?: string) => void
  onImportTimeline: () => void
  onOpenSetlist: () => void
}

const remote: boolean = !!(window as any).timeline?.__remote
const FILES = 'Files are opened and saved on the computer running the app'

export function CardRow({ rundown, activeId, playing, confirmEntryId, dockWidth, onSelect, onReorder, onEdit, onDelete, onDuplicate,
  onAddShow, onAddBreak, onImportTimeline, onOpenSetlist }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false })
  const activeIdx = rundown.findIndex(e => e.id === activeId)
  const nextId = rundown[activeIdx + 1]?.id
  // Metapodatki se računajo samo, ko se rundown spremeni (dolžina gre čez vse clipe)
  const metas = useMemo(() => new Map(rundown.map(e => [e.id, cardMeta(e)])), [rundown])

  // Puščici samo, ko kartice ne gredo v vrstico
  const measure = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const l = el.scrollLeft > 1, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setOverflow(o => o.left === l && o.right === r ? o : { left: l, right: r })
  }, [])
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure, rundown.length])

  // Odprta kartica in NEXT ostaneta vidni (po GO, izbiri v Setlistu, dodajanju). Rob pusti prostor
  // za puščico in preliv, razen pri prvi / zadnji kartici.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const reveal = (id: string | undefined) => {
      const card = id ? el.querySelector(`[data-entry="${CSS.escape(id)}"]`) as HTMLElement | null : null
      if (!card) return
      const pad = 96
      const left = card.offsetLeft, right = left + card.offsetWidth
      if (left - (card.previousElementSibling ? pad : 0) < el.scrollLeft) el.scrollLeft = card.previousElementSibling ? left - pad : 0
      else if (right + (card.nextElementSibling ? pad : 0) > el.scrollLeft + el.clientWidth)
        el.scrollLeft = card.nextElementSibling ? right + pad - el.clientWidth : el.scrollWidth
    }
    reveal(nextId)
    reveal(activeId)
    measure()
  }, [activeId, nextId, rundown.length, measure])

  // Kolesce (navpično) premika vrstico vodoravno: z miško brez Shift se je ne bi dalo premakniti
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const fn = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', fn, { passive: false })
    return () => el.removeEventListener('wheel', fn)
  }, [])
  // Puščici premakneta za eno kartico
  const page = (dir: 1 | -1) => scrollRef.current?.scrollBy({ left: dir * (CARD_W + 1), behavior: 'smooth' })

  // Premikanje z vlečenjem
  const [dragId, setDragId] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ id: string; side: 'before' | 'after' } | null>(null)
  const dropOn = (targetId: string, side: 'before' | 'after') => {
    if (!dragId || dragId === targetId) return
    const from = rundown.findIndex(x => x.id === dragId)
    const list = rundown.filter(x => x.id !== dragId)
    let to = list.findIndex(x => x.id === targetId)
    if (from < 0 || to < 0) return
    if (side === 'after') to++
    list.splice(to, 0, rundown[from])
    onReorder(list)
  }

  // Kontekstni meni, meni z vsemi vnosi in meni "+ Timeline / Break"
  const [ctx, setCtx] = useState<{ id: string; x: number; y: number; confirm: number } | null>(null)
  const [allOpen, setAllOpen] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const ctxRef = useRef<HTMLDivElement>(null), allRef = useRef<HTMLDivElement>(null), addRef = useRef<HTMLDivElement>(null)
  const closeCtx = useCallback(() => setCtx(null), [])
  const closeAll = useCallback(() => setAllOpen(false), [])
  const closeAdd = useCallback(() => setAddOpen(false), [])
  useDismiss(!!ctx, ctxRef, closeCtx)
  useDismiss(allOpen, allRef, closeAll)
  useDismiss(addOpen, addRef, closeAdd)

  const overflowing = overflow.left || overflow.right

  return (
    <div className="card-row">
      <div className="cards-view">
        <div className="cards-scroll" ref={scrollRef} onScroll={measure} role="tablist" aria-label="Timelines">
          {rundown.map((entry, idx) => {
            const num = songNumber(rundown, idx)
            const isActive = entry.id === activeId
            const isLive = isActive && playing && entry.type === 'show'
            const isNext = entry.id === nextId
            const armed = confirmEntryId === entry.id
            const name = entry.type === 'show' ? `${num} · ${nameWithoutNumber(entry, num)}` : entryName(entry)
            const cls = `card${isActive ? ' open' : ''}${isLive ? ' live' : ''}${isNext ? ' next' : ''}${entry.type === 'break' ? ' break' : ''}${armed ? ' armed' : ''}${drop?.id === entry.id ? ` drop-${drop.side}` : ''}`
            return (
              <div key={entry.id} data-entry={entry.id} className={cls} role="tab" aria-selected={isActive}
                style={{ ['--entry-color' as any]: entry.color, opacity: entry.id === dragId ? 0.4 : undefined }}
                title={`${entryName(entry)}${entry.type === 'show' ? '' : ' (break)'}\n${metas.get(entry.id)}\nDouble-click: edit · right-click: more · drag: reorder`}
                draggable
                onDragStart={e => { setDragId(entry.id); e.dataTransfer.effectAllowed = 'move' }}
                onDragOver={e => {
                  if (!dragId) return
                  e.preventDefault()
                  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                  setDrop({ id: entry.id, side: e.clientX < r.left + r.width / 2 ? 'before' : 'after' })
                }}
                onDrop={e => { e.preventDefault(); if (drop) dropOn(drop.id, drop.side); setDragId(null); setDrop(null) }}
                onDragEnd={() => { setDragId(null); setDrop(null) }}
                onClick={() => onSelect(entry.id)}
                onDoubleClick={() => onEdit(entry.id)}
                onContextMenu={e => { e.preventDefault(); setCtx({ id: entry.id, x: e.clientX, y: e.clientY, confirm: 0 }) }}>
                <span className="card-stripe" />
                <span className="card-line1">
                  <span className="card-name">{name}</span>
                  {armed ? <span className="card-chip again">Again: open</span>
                    : isLive ? <span className="card-chip live">▶ Live</span>
                    : isNext ? <span className="card-chip next">Next</span> : null}
                  <button className="card-edit" tabIndex={-1} aria-label="Edit"
                    title="Edit (double-click)" onMouseDown={e => e.preventDefault()} onDoubleClick={e => e.stopPropagation()}
                    onClick={e => { e.stopPropagation(); onEdit(entry.id) }}>✎</button>
                </span>
                <span className="card-meta mono">{metas.get(entry.id)}</span>
              </div>
            )
          })}
        </div>
        {overflow.left && <>
          <span className="cards-fade left" aria-hidden />
          <button className="cards-arrow left" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => page(-1)}
            aria-label="Scroll timelines left" title="Earlier entries">
            <svg aria-hidden width="10" height="14"><path d="M7 2L2 7L7 12" stroke="currentColor" strokeWidth="2" fill="none" /></svg>
          </button>
        </>}
        {overflow.right && <>
          <span className="cards-fade right" aria-hidden />
          <button className="cards-arrow right" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => page(1)}
            aria-label="Scroll timelines right" title="Later entries">
            <svg aria-hidden width="10" height="14"><path d="M3 2L8 7L3 12" stroke="currentColor" strokeWidth="2" fill="none" /></svg>
          </button>
        </>}
      </div>

      {/* Poravnano s stolpcem doka (x = levi rob doka + 16); brez doka na desnem robu */}
      <div className={`card-actions${dockWidth ? ' docked' : ''}`} style={dockWidth ? { width: dockWidth } : undefined}>
        {overflowing && (
          <div className="menu-anchor" ref={allRef}>
            <button className="cr-btn all" tabIndex={-1} onMouseDown={e => e.preventDefault()} aria-haspopup="menu" aria-expanded={allOpen}
              onClick={() => setAllOpen(o => !o)} title={`All ${rundown.length} entries`}>
              ▾ <span className="mono">{activeIdx + 1}/{rundown.length}</span>
            </button>
            {allOpen && (
              <div className="dropdown cards-all-menu" role="menu">
                {rundown.map((e, idx) => {
                  const num = songNumber(rundown, idx)
                  return (
                    <button key={e.id} className={`dropdown-item${e.id === activeId ? ' on' : ''}`} role="menuitem"
                      onClick={() => { setAllOpen(false); onSelect(e.id) }}>
                      <span className="cards-all-stripe" style={{ background: e.type === 'break' ? undefined : e.color }} />
                      <span className="cards-all-num mono">{e.type === 'break' ? '⏸' : num}</span>
                      <span className="cards-all-name">{nameWithoutNumber(e, num)}</span>
                      {e.id === nextId && <span className="cards-all-tag">Next</span>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
        <div className="menu-anchor" ref={addRef}>
          <button className="cr-btn" aria-haspopup="menu" aria-expanded={addOpen} onClick={() => setAddOpen(o => !o)}
            title="Add a timeline or a break after the open one">
            + Timeline / Break <span className="cr-caret">▾</span>
          </button>
          {addOpen && (
            <div className="dropdown cr-add-menu" role="menu">
              <button className="dropdown-item" onClick={() => { setAddOpen(false); onAddShow() }}>New timeline</button>
              <button className="dropdown-item" onClick={() => { setAddOpen(false); onDuplicate(activeId) }}>Duplicate the open timeline</button>
              <button className="dropdown-item" disabled={remote} title={remote ? FILES : 'Add a timeline exported from another showfile'}
                onClick={() => { setAddOpen(false); onImportTimeline() }}>Import timeline…</button>
              <div className="dropdown-sep" />
              <button className="dropdown-item cr-break-item" onClick={() => { setAddOpen(false); onAddBreak() }}>
                <span className="cr-break-icon">⏸</span>Break after the open one
              </button>
              <div className="cr-item-note">A pause in the rundown for SHOW, 20:00 by default</div>
            </div>
          )}
        </div>
        <button className="cr-btn" onClick={onOpenSetlist}
          title="Setlist: every entry with its clock, BPM and notes; reorder, filter (⌘L)">
          Setlist <span className="cr-key mono">⌘L</span>
        </button>
      </div>

      {ctx && (() => {
        const e = rundown.find(x => x.id === ctx.id)
        if (!e) return null
        return (
          <div className="dropdown cards-ctx" role="menu" ref={ctxRef}
            style={{ left: Math.min(ctx.x, window.innerWidth - 236), top: ctx.y }}>
            <div className="dropdown-title">{entryName(e)}</div>
            <button className="dropdown-item" onClick={() => { setCtx(null); onEdit(e.id) }}>Edit…</button>
            <button className="dropdown-item" onClick={() => { setCtx(null); onDuplicate(e.id) }}>Duplicate</button>
            <div className="dropdown-sep" />
            <button className="dropdown-item" onClick={() => { setCtx(null); onAddShow(e.id) }}>Insert timeline after</button>
            <button className="dropdown-item" onClick={() => { setCtx(null); onAddBreak(e.id) }}>Insert break after</button>
            <div className="dropdown-sep" />
            {/* Brisanje v dveh korakih; drugi pritisk šteje šele po 400 ms (dvojni klik ni potrditev) */}
            <button className={`dropdown-item danger${ctx.confirm ? ' confirm' : ''}`} disabled={rundown.length <= 1}
              title={rundown.length <= 1 ? 'The showfile keeps at least one entry' : 'Remove from the showfile (⌘Z brings it back)'}
              onClick={ev => {
                if (!ctx.confirm) { setCtx({ ...ctx, confirm: performance.now() }); return }
                if (ev.detail > 1 || performance.now() - ctx.confirm < 400) return
                setCtx(null); onDelete(e.id)
              }}>{ctx.confirm ? 'Again: delete' : 'Delete'}</button>
          </div>
        )
      })()}
    </div>
  )
}
