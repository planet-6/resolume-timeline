import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useDismiss } from './useEscape'
import { TOUCH, UI_SCALE, UI_SCALES, UI_SIZES, UI_SIZE_SUPPORTED, autoUiSize, touchSettings, uiSizeStore } from '../touch'
import { rowsAutoStore } from '../layout'
import { SHOW_ONLY, clearForcedView, showSize, showStyle, usePhone, useShowSize, useShowStyle } from './show/view'
import { FULLSCREEN_SUPPORTED, enterFullscreen, exitFullscreen, useFullscreen } from '../fullscreen'
import { SHORTCUTS_EVENT } from './ShortcutSheet'
import { MIDI_EVENT } from '../midi'

/** Postavitve urejevalnika (F7): App posluša ta dogodek (detail = ime postavitve). */
export const LAYOUT_EVENT = 'tl:layout'
const LAYOUTS: [string, string, string][] = [
  ['edit', 'Edit', 'Clips panel, curves off: placing and trimming clips'],
  ['automation', 'Automation', 'Automation panel, curves over clips, lanes with keyframes open'],
  ['preshow', 'Pre-show check', 'Whole song, lanes closed, no panel: read the timeline before the show'],
  ['reset', 'Reset', 'Default panel widths, Clips panel, whole song'],
]
const ZOOMS: [string, string, string][] = [
  ['zoom-fit', 'Whole song', 'Zoom to the whole song (Z; with a selection: the selection)'],
  ['zoom-back', 'Back', 'Back to the previous zoom (X)'],
  ['maximize', 'Maximize', 'Lanes over the whole window (`), again: full view'],
]

// Ali ima ta naprava zaslon na dotik. Mac (app ali Chrome) ga nima: nastavitve za tablice
// (Touch, slog Tablet) se tam ne pokažejo, razen če so že vklopljene (da jih lahko izklopiš).
const TOUCH_CAPABLE = typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0
  || (typeof matchMedia === 'function' && matchMedia('(any-pointer: coarse)').matches)

// VIEW menu, per device: what SHOW mode looks like here (Tablet / Desktop), full screen, touch
// mode, size and scale. In the editor's top bar and in the show view's band (a tablet must reach
// Scale there too), where it also holds the band's rare actions (children: SETUP, REC ARENA).
// A tablet or phone has only the show view: the settings for the editor aren't offered there.
// V pasu show viewa (band, F4b, S13): najprej Show size in Full screen, redka dejanja (SETUP, REC
// ARENA) šele na dnu, pod črto: pod gumbom VIEW nikoli ni REC ARENA.

export function ViewMenu({ showMode, playing = false, className = 'btn ghost', label = 'View ▾', band = false, children }: {
  showMode: boolean; playing?: boolean; className?: string; label?: ReactNode; band?: boolean; children?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const style = useShowStyle()
  const size = useShowSize()
  const phone = usePhone() || SHOW_ONLY
  const full = useFullscreen()
  const rootRef = useRef<HTMLDivElement>(null)
  // The mini show window (the app only: a browser can't float a window over Resolume)
  const api = (window as any).timeline
  const [miniOpen, setMiniOpen] = useState(false)
  // Touch, Size and Scale reload the page. The app window (not a tablet) decodes LTC and plays
  // the audio track: while the timeline runs they wait
  const reloadLocked = playing && !api?.__remote
  const lockedTitle = 'Stop the timeline first: this reloads the window (LTC and the audio track would drop)'
  useEffect(() => {
    if (!api?.miniGet) return
    api.miniGet().then((st: { open: boolean }) => setMiniOpen(st.open), () => {})
    return api.onMiniState?.((st: { open: boolean }) => setMiniOpen(st.open))
  }, [])

  const uiSetting = useSyncExternalStore(uiSizeStore.subscribe, uiSizeStore.setting)
  const uiZoom = useSyncExternalStore(uiSizeStore.subscribe, uiSizeStore.zoom)
  const rowsAuto = useSyncExternalStore(rowsAutoStore.subscribe, rowsAutoStore.get)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, rootRef, close)
  // The show view's type, bars and buttons (changes at once, no reload); only in SHOW, where it shows
  // (pas show viewa: prva vrstica menija)
  const sizeRow = (
    <div className="view-menu-row" title="Size of the show view: Compact fits more, Large reads from further away">
      <span>Show size</span>
      {(['compact', 'normal', 'large'] as const).map(z => (
        <button key={z} className={`seg-btn${size === z ? ' on' : ''}`} onClick={() => showSize.set(z)}>
          {z === 'compact' ? 'Compact' : z === 'normal' ? 'Normal' : 'Large'}</button>
      ))}
    </div>
  )

  return (
    <div className="menu-anchor" ref={rootRef}>
      <button className={className} aria-expanded={open} onClick={e => { e.stopPropagation(); setOpen(o => !o) }}>{label}</button>
      {open && (
        <div className="dropdown view-menu" onClick={e => e.stopPropagation()}>
          {children && !band && <>{children}<div className="dropdown-sep" /></>}
          {band && sizeRow}
          {FULLSCREEN_SUPPORTED && (
            <div className="view-menu-row" title="No browser bars or status bar. Android's Back brings full screen to an end; a tap anywhere on the view that isn't a button brings it back.">
              <span>Full screen</span>
              {([false, true] as const).map(on => (
                <button key={String(on)} className={`seg-btn${full === on ? ' on' : ''}`}
                  onClick={() => { if (full !== on) (on ? enterFullscreen() : exitFullscreen()) }}>{on ? 'On' : 'Off'}</button>
              ))}
            </div>
          )}
          {/* UI size (F2d): ves vmesnik okna appa; brskalnik ima svoj zoom */}
          {UI_SIZE_SUPPORTED && <>
            <div className="view-menu-row ui-size" title="Everything in this window bigger or smaller (this computer). Auto: 100 % below 1700 px window width, 115 % up to 2200 px, 130 % above.">
              <span>UI size</span>
              {UI_SIZES.map(v => (
                <button key={v} className={`seg-btn${uiSetting === v ? ' on' : ''}`} onClick={() => uiSizeStore.set(v)}>{Math.round(v * 100)}</button>
              ))}
              <button className={`seg-btn${uiSetting === 'auto' ? ' on' : ''}`} onClick={() => uiSizeStore.set('auto')}>Auto</button>
            </div>
            <div className="view-menu-note ui-size-note">
              <span>{uiSetting === 'auto' ? `Auto = ${Math.round(autoUiSize(window.outerWidth || window.innerWidth) * 100)} % on this window` : `${Math.round(uiZoom * 100)} % at any window width`}</span>
              <span className="dropdown-key">⌘+</span><span className="dropdown-key">⌘{'\u2212'}</span><span className="dropdown-key" title="Auto">⌘0</span>
            </div>
          </>}
          {!UI_SIZE_SUPPORTED && !SHOW_ONLY && !TOUCH && (
            <div className="view-menu-note" title="In a browser the page is scaled by the browser itself: pointer positions stay exact">UI size: the browser's zoom (⌘+ / ⌘{'\u2212'} / ⌘0)</div>
          )}
          {!SHOW_ONLY && <button className="dropdown-item" onClick={() => { setOpen(false); window.dispatchEvent(new Event(SHORTCUTS_EVENT)) }}>
            Keyboard shortcuts<span className="dropdown-key">?</span></button>}
          {/* Postavitve urejevalnika (F7): samo SETUP na računalniku */}
          {!SHOW_ONLY && !showMode && !TOUCH && (
            <div className="view-menu-row layouts" title="Layouts: a ready arrangement of panels for a kind of work. ` maximizes the lanes.">
              <span>Layout</span>
              {LAYOUTS.map(([id, label, tip]) => (
                <button key={id} className="seg-btn" title={tip} onClick={() => { setOpen(false); window.dispatchEvent(new CustomEvent(LAYOUT_EVENT, { detail: id })) }}>{label}</button>
              ))}
            </div>
          )}
          {!SHOW_ONLY && !showMode && !TOUCH && (
            <div className="view-menu-row layouts" title="Zoom and room: Z whole song, X back, ` maximize">
              <span>Zoom</span>
              {ZOOMS.map(([id, label, tip]) => (
                <button key={id} className="seg-btn" title={tip} onClick={() => { setOpen(false); window.dispatchEvent(new CustomEvent(LAYOUT_EVENT, { detail: id })) }}>{label}</button>
              ))}
            </div>
          )}
          {!SHOW_ONLY && !showMode && !TOUCH && (
            <div className="view-menu-row" title="Row height: Auto = the rows share the height of the window (layers 48-120 px, lanes 56-160 px); Fixed = every row keeps its own height (⌥H: compact). H switches.">
              <span>Row height</span>
              {([true, false] as const).map(on => (
                <button key={String(on)} className={`seg-btn${rowsAuto === on ? ' on' : ''}`}
                  onClick={() => window.dispatchEvent(new CustomEvent(LAYOUT_EVENT, { detail: on ? 'rows-auto' : 'rows-fixed' }))}>{on ? 'Auto' : 'Fixed'}</button>
              ))}
              <span className="dropdown-key">H</span>
            </div>
          )}
          {/* MIDI kontroler: samo okno appa na računalniku (tablica nima kontrolerja) */}
          {!SHOW_ONLY && !api?.__remote && <button className="dropdown-item" onClick={() => { setOpen(false); window.dispatchEvent(new Event(MIDI_EVENT)) }}>
            MIDI controller…</button>}
          {/* What SHOW mode looks like on this device (a tablet or phone has only the show view) */}
          {!phone && (TOUCH_CAPABLE || style === 'tablet') && <>
          <div className="view-menu-row" title="How this device looks in SHOW mode. Tablet: big clock, radar of the next bars and the coming events, no editor around it. Desktop: the same with the editor's top bar and show bar.">
            <span>Show view</span>
            {(['tablet', 'desktop'] as const).map(v => (
              <button key={v} className={`seg-btn${style === v ? ' on' : ''}`}
                onClick={() => { clearForcedView(); showStyle.set(v) }}>{v === 'tablet' ? 'Tablet' : 'Desktop'}</button>
            ))}
          </div>
          <div className="view-menu-note">Used in SHOW mode{showMode ? '' : ' \u2014 switch to SHOW to see it'}</div>
          </>}
          {api?.miniToggle && (
            <div className="view-menu-row" title="A bar along the screen's edge that floats over Resolume, beside this window (which stays open): NOW / NEXT, bar and section, time to end, what comes next, ⏮ · STOP · PLAY · BACK · GO. For one laptop without a tablet. Also View › Mini Window (⇧⌘M).">
              <span>Mini window</span>
              {([false, true] as const).map(on => (
                <button key={String(on)} className={`seg-btn${miniOpen === on ? ' on' : ''}`}
                  onClick={() => { if (miniOpen !== on) api.miniToggle().then((st: { open: boolean }) => setMiniOpen(st.open)) }}>{on ? 'On' : 'Off'}</button>
              ))}
            </div>
          )}
          {/* Show size (pas show viewa: na vrhu menija) */}
          {!band && (showMode || SHOW_ONLY) && sizeRow}
          {!SHOW_ONLY && (TOUCH_CAPABLE || TOUCH) && <>
          <div className="dropdown-sep" />
          <div className="view-menu-row">
            <span>Touch</span>
            {(['auto', 'on', 'off'] as const).map(m => (
              <button key={m} className={`seg-btn${touchSettings.mode() === m ? ' on' : ''}`}
                disabled={reloadLocked && touchSettings.mode() !== m}
                title={reloadLocked ? lockedTitle : m === 'auto' ? 'On for touch screens (tablets)' : m === 'on' ? 'Finger gestures and the touch toolbar on this device' : 'Mouse and keyboard only'}
                onClick={() => touchSettings.setMode(m)}>{m === 'auto' ? 'Auto' : m === 'on' ? 'On' : 'Off'}</button>
            ))}
          </div>
          {TOUCH && (
            <div className="view-menu-row">
              <span>Size</span>
              {(['large', 'compact'] as const).map(z => (
                <button key={z} className={`seg-btn${touchSettings.size() === z ? ' on' : ''}`}
                  disabled={reloadLocked && touchSettings.size() !== z}
                  title={reloadLocked ? lockedTitle : z === 'large' ? 'Finger-sized buttons and rows' : 'Desktop sizes: more fits on the screen'}
                  onClick={() => touchSettings.setSize(z)}>{z === 'large' ? 'Large' : 'Compact'}</button>
              ))}
            </div>
          )}
          </>}
          {/* Scale: tablice in zasloni na dotik (viewport); okno appa ima zgoraj UI size */}
          {TOUCH && (
            <div className="view-menu-row" title="The whole page drawn smaller, so more fits (tablets and the app window; in a desktop browser use its zoom)">
              <span>Scale</span>
              {UI_SCALES.map(v => (
                <button key={v} className={`seg-btn${UI_SCALE === v ? ' on' : ''}`}
                  disabled={reloadLocked && UI_SCALE !== v} title={reloadLocked ? lockedTitle : undefined} onClick={() => touchSettings.setScale(v)}>{Math.round(v * 100)}%</button>
              ))}
            </div>
          )}
          {children && band && <><div className="dropdown-sep" />{children}</>}
        </div>
      )}
    </div>
  )
}
