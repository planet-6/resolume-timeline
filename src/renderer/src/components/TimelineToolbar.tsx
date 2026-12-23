import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useDismiss } from './useEscape'
import { SNAP_GRID_LABEL, type SnapGrid, type SnapSettings } from '../grid'

// Orodna vrstica časovnice (F2c, 32 px): nastavitve pogleda in urejanja, ki so bile raztresene po
// kotu glav (LAYERS, "▸ all", TC | BARS), transportu (SNAP, mreža, LOCK) in desnem traku (CURVES).
// Levi del je širok kot stolpec glav (LAYERS + Automation A), desni se začne nad platnom.
// Ožje okno najprej skrajša napise (stopnje data-level, glej useFitLevel), SNAP in LOCK ostaneta vedno.

// Kateri gumbi Lanes ustrezajo stanju (vsi animirani: All in Animated hkrati)
export type LanesState = { all: boolean; animated: boolean; none: boolean }

interface Props {
  layerCount: number
  focusName: string | null              // Focus (F): odprt je samo ta layer (klik: vsi)
  onExitFocus: () => void
  automationMode: boolean                // način A: krivulje čez clipe
  onToggleAutomation: () => void
  lanes: LanesState                      // gumbi Lanes, ki ustrezajo trenutnemu stanju
  onLanesAll: () => void
  onLanesAnimated: () => void
  onLanesNone: () => void
  rulerMode: 'timecode' | 'bars'
  hasTempo: boolean
  onSetRulerMode: (m: 'timecode' | 'bars') => void
  snap: SnapSettings
  snapAuto: string                       // kam 'auto' skoči pri tem zoomu ("1/4 beat")
  grids: readonly SnapGrid[]
  onSetSnap: (patch: { on?: boolean; grid?: SnapGrid }) => void
  lockEnvelopes: boolean
  onToggleLockEnvelopes: () => void
  onZoomOut: () => void
  onFit: () => void
  onZoomIn: () => void
  rowsAuto: boolean                      // Rows Auto (F2d: prave samodejne višine) / Fixed
  onSetRowsAuto: (auto: boolean) => void
}

// Gumbi nikoli ne vzamejo fokusa (Enter = GO, Space = Play / Stop)
const noFocus = (e: React.MouseEvent) => e.preventDefault()

// Stopnja skrajšanja: najmanjša, pri kateri vsebina vrstice paše (0 = napisi kot v dizajnu,
// 1 = mreža brez "· 5 s", 2 = Fit / Rows, 3 = brez Lanes in Anim, 4 = brez Rows). Merjeno, ne po
// fiksni širini, ker se napisi spreminjajo (mreža snapa, ime v Focus, širina stolpca glav).
// Atribut se nastavi neposredno na DOM (brez React stanja: nič dodatnih renderjev).
// F2d: 5 = brez skupine - Fit + (tipke + / -, Z in dvojni klik na ravnilo ostanejo), 6 = še brez
// TC | BARS. Če niti to ne paše, se vrstica pomika vodoravno (nikoli čez dok).
const MAX_LEVEL = 6
function fitLevel(main: HTMLElement) {
  const row = main.firstElementChild as HTMLElement | null
  if (!row) return
  for (let level = 0; level <= MAX_LEVEL; level++) {
    main.dataset.level = String(level)
    const cs = getComputedStyle(row)
    const gap = parseFloat(cs.columnGap) || 0
    const kids = [...row.children].filter(k => !(k as HTMLElement).classList.contains('tt-flex') && (k as HTMLElement).offsetWidth > 0) as HTMLElement[]
    const need = kids.reduce((n, k) => n + k.getBoundingClientRect().width, 0) + gap * kids.length
      + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
    // 4 px tolerance: največ toliko gre v desni rob 16 px (pri 1512 z glavami 280 manjka 1 px do stopnje 1)
    if (need <= main.clientWidth + 4) return
  }
}

export function TimelineToolbar(p: Props) {
  const mainRef = useRef<HTMLDivElement>(null)
  // Ko se spremeni napis, ki vpliva na širino (mreža snapa, ime v Focus), in ob vsaki spremembi širine
  const autoGrid = p.snap.grid === 'auto' ? p.snapAuto : ''
  useLayoutEffect(() => { if (mainRef.current) fitLevel(mainRef.current) }, [p.snap.grid, autoGrid, p.focusName, p.layerCount, p.hasTempo])
  useLayoutEffect(() => {
    const el = mainRef.current
    if (!el) return
    const ro = new ResizeObserver(() => fitLevel(el))
    ro.observe(el)
    // Pisave se lahko naložijo po prvem merjenju (drugačne širine napisov)
    let alive = true
    document.fonts?.ready.then(() => { if (alive) fitLevel(el) })
    return () => { alive = false; ro.disconnect() }
  }, [])
  const btn = (cls: string, label: React.ReactNode, onClick: () => void, title: string, on = false, disabled = false) => (
    <button className={`tt-btn ${cls}${on ? ' on' : ''}`} tabIndex={-1} onMouseDown={noFocus}
      aria-pressed={on} disabled={disabled} title={title} onClick={onClick}>{label}</button>
  )
  return (
    <div className="tl-toolbar" role="toolbar" aria-label="Timeline">
      <div className="tt-head">
        {p.focusName != null
          ? <button className="focus-crumb" tabIndex={-1} onMouseDown={noFocus} onClick={p.onExitFocus}
              title={`Focus: only ${p.focusName} is open. F or click: all layers`}>
              <span className="focus-name">{p.focusName}</span> ✕</button>
          : <span className="tt-cap">Layers {p.layerCount}</span>}
        <span className="tt-flex" />
        <button className={`tt-btn tt-auto${p.automationMode ? ' on' : ''}`} tabIndex={-1} onMouseDown={noFocus}
          aria-pressed={p.automationMode} onClick={p.onToggleAutomation}
          title="Automation mode (A): each layer row shows its automation curve over the clips. Hold A to peek.">
          <span className="tt-glyph" aria-hidden="true">{p.automationMode ? '◆' : '◇'}</span>Automation<span className="tt-key">A</span>
        </button>
      </div>
      {/* Reža kot delilnik med glavami in platnom (5 px + 2 × 1 px), da se desni del začne nad platnom */}
      <div className="tt-split" aria-hidden="true" />
      {/* tt-main nosi stopnjo skrajšanja (data-level), tt-row je vrstica z gumbi */}
      <div className="tt-main" ref={mainRef}><div className="tt-row">
        <span className="tt-group">
          <span className="tt-lbl tt-lanes-lbl">Lanes</span>
          <span className="tt-seg">
            {btn('', 'All', p.onLanesAll, 'Open the automation lanes of every layer', p.lanes.all)}
            {btn('', <><span className="tt-long2">Animated</span><span className="tt-short2">Anim</span></>, p.onLanesAnimated,
              'Open only the layers that have keyframes, close the rest (U)', p.lanes.animated)}
            {btn('', 'None', p.onLanesNone, 'Close every automation lane (⇧U)', p.lanes.none)}
          </span>
        </span>
        <span className="tt-flex" />
        <span className="tt-seg tt-ruler">
          {btn('tt-opt', 'TC', () => p.onSetRulerMode('timecode'), 'Ruler in timecode', p.rulerMode === 'timecode')}
          {btn('tt-opt', 'BARS', () => p.onSetRulerMode('bars'),
            p.hasTempo ? 'Ruler in bars and beats' : 'Set a BPM first (transport or ✎ Edit timeline › Tempo)',
            p.rulerMode === 'bars', !p.hasTempo)}
        </span>
        <SnapGroup snap={p.snap} autoText={p.snapAuto} grids={p.grids} hasTempo={p.hasTempo} onSetSnap={p.onSetSnap} />
        {btn('tt-capbtn tt-lock', 'LOCK', p.onToggleLockEnvelopes, `Lock Envelopes (as in Ableton Live): ${p.lockEnvelopes
          ? 'on: moving, copying or deleting clips leaves the layer automation where it is (⌘D still repeats a clip with it)'
          : 'off: the layer automation under a clip moves, copies and deletes with it'}`, p.lockEnvelopes)}
        <span className="tt-seg tt-zoom">
          <button className="tt-btn tt-sq" tabIndex={-1} onMouseDown={noFocus} onClick={p.onZoomOut} aria-label="Zoom out" title="Zoom out (-)">
            <svg aria-hidden="true" width="10" height="10"><path d="M1 5H9" stroke="currentColor" strokeWidth="1.5" /></svg>
          </button>
          {btn('', <><span className="tt-long">Fit song</span><span className="tt-short">Fit</span></>, p.onFit,
            'Zoom to the whole song (Z with nothing selected, or double-click the ruler) · X = back')}
          <button className="tt-btn tt-sq" tabIndex={-1} onMouseDown={noFocus} onClick={p.onZoomIn} aria-label="Zoom in" title="Zoom in (+)">
            <svg aria-hidden="true" width="10" height="10"><path d="M1 5H9M5 1V9" stroke="currentColor" strokeWidth="1.5" /></svg>
          </button>
        </span>
        <span className="tt-group">
          <span className="tt-lbl tt-rows-lbl"><span className="tt-long">Row height</span><span className="tt-short">Rows</span></span>
          <span className="tt-seg">
            {btn('tt-opt', 'Auto', () => p.onSetRowsAuto(true), 'Row height Auto: rows fill the height of the window (H)', p.rowsAuto)}
            {btn('tt-opt', 'Fixed', () => p.onSetRowsAuto(false), 'Row height Fixed: rows keep their own height (H)', !p.rowsAuto)}
          </span>
        </span>
      </div></div>
    </div>
  )
}

// SNAP (N) + velikost mreže ▾: prej SnapBlock v transportu. Meni je plosk (ne <select>), da
// nič ne vzame fokusa; zapre se kot vsi meniji (useDismiss).
function SnapGroup({ snap, autoText, grids, hasTempo, onSetSnap }: {
  snap: SnapSettings; autoText: string; grids: readonly SnapGrid[]; hasTempo: boolean
  onSetSnap: (patch: { on?: boolean; grid?: SnapGrid }) => void
}) {
  // Meni je fixed (F2d): celica orodne vrstice se lahko pomika vodoravno in bi absolutni meni odrezala
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null)
  const rootRef = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(null), [])
  useDismiss(!!open, rootRef, close)
  const musical = grids.includes('beat')
  // Berljivo: "5 fr", "1/2 beat", "4 bars"
  const autoReadable = autoText.replace(/frames?$/, 'fr')
  const gridTitle = `Snap grid size${snap.grid === 'auto' ? `: Auto follows the zoom (now ${autoText})` : ''}${musical ? '' : hasTempo ? '. BARS ruler for bar and beat grids' : '. Set a BPM for bar and beat grids'}`
  return (
    <span ref={rootRef} className={`tt-seg tt-snap${snap.on ? '' : ' off'}`}>
      <button className={`tt-btn tt-capbtn tt-snapbtn${snap.on ? ' on' : ''}`} tabIndex={-1} onMouseDown={noFocus}
        aria-pressed={snap.on} onClick={() => onSetSnap({ on: !snap.on })}
        title={`Snap to grid (N): hold ⌘ to place freely, Option to copy. ${snap.on ? 'On' : 'Off'}`}>SNAP</button>
      <button className={`tt-btn tt-grid${open ? ' open' : ''}`} tabIndex={-1} onMouseDown={noFocus}
        aria-haspopup="menu" aria-expanded={!!open} title={gridTitle}
        onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setOpen(o => o ? null : { x: r.left, y: r.bottom + 4 }) }}>
        <span className="tt-grid-label">{snap.grid === 'auto'
          ? <>Auto<span className="tt-griddetail tt-dim"> · {autoReadable}</span></>
          : SNAP_GRID_LABEL[snap.grid]}</span>
        <span className="tt-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="ctx-menu snap-menu" role="menu" style={{ position: 'fixed', left: open.x, top: open.y }}>
          <div className="ctx-title">Snap grid</div>
          {grids.map(g => (
            <button key={g} role="menuitemradio" aria-checked={snap.grid === g} tabIndex={-1}
              className={`ctx-btn snap-item ${snap.grid === g ? 'on' : ''}`}
              onMouseDown={noFocus}
              onClick={() => { onSetSnap({ grid: g, on: true }); setOpen(null) }}   // izbira mreže vklopi snap
            >
              <span className="snap-check">{snap.grid === g ? '✓' : ''}</span>
              <span className="snap-item-label">{SNAP_GRID_LABEL[g]}</span>
              {g === 'auto' && <span className="snap-item-hint mono">{autoText}</span>}
            </button>
          ))}
          {!musical && <div className="ctx-note">{hasTempo ? 'Switch the ruler to BARS for bar and beat grids.' : 'Set a BPM for bar and beat grids.'}</div>}
        </div>
      )}
    </span>
  )
}
