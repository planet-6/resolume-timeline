// Desni dok (F2c): vodoravna vrstica zavihkov (32 px) na vrhu doka, v isti vrsti kot orodna vrstica
// časovnice: Clips · Automation · Inspector in ✕. Zaprt dok pusti ozek trak (28 px) z ikonami,
// s katerimi se zavihek spet odpre. CURVES ni več zavihek: je gumb "Automation A" v orodni vrstici.
export type DockTab = 'clips' | 'automation' | 'inspector'

interface TabInfo { t: DockTab; label: string; key: string; title: string }

function tabsFor(showMode: boolean, clipsOffline: boolean): TabInfo[] {
  const tabs: TabInfo[] = [{
    t: 'clips', label: 'Clips', key: '⌥1',
    title: clipsOffline ? 'Resolume clips (Arena is not answering: folded until it is back)' : 'Resolume clips: drag one onto a layer',
  }]
  if (!showMode) tabs.push(
    { t: 'automation', label: 'Automation', key: '⌥2', title: 'Every automation of this timeline, by layer' },
    { t: 'inspector', label: 'Inspector', key: '⌥3', title: 'The selected clip or layer: cue, layer and clip parameters' },
  )
  return tabs
}

// Gumbi nikoli ne vzamejo fokusa (Enter = GO, Space = Play / Stop)
const noFocus = (e: React.MouseEvent) => e.preventDefault()

export function DockTabBar({ open, onSelect, onClose, showMode, clipsOffline, inspectorHint }: {
  open: DockTab
  onSelect: (t: DockTab) => void
  onClose: () => void
  showMode: boolean
  clipsOffline: boolean                    // Arena ne odgovarja (pika na Clips)
  inspectorHint: boolean                   // nekaj je izbrano, inšpektor pa ni odprt (pika na zavihku)
}) {
  return (
    <div className="dock-tabbar" role="tablist" aria-label="Panels">
      {tabsFor(showMode, clipsOffline).map(({ t, label, key, title }) => {
        const dot = (t === 'inspector' && inspectorHint) || (t === 'clips' && clipsOffline)
        return (
          <button key={t} role="tab" aria-selected={open === t} className={`dock-tab${open === t ? ' on' : ''}`}
            tabIndex={-1} onMouseDown={noFocus} onClick={() => onSelect(t)} title={`${title} (${key})`}>
            {label}{dot && <span className={`dock-dot${t === 'clips' ? ' off' : ''}`} aria-hidden="true" />}
          </button>
        )
      })}
      <span className="dock-flex" />
      <button className="dock-close" tabIndex={-1} onMouseDown={noFocus} onClick={onClose}
        aria-label="Close panel" title="Close the panel (⌥0)">✕</button>
    </div>
  )
}

// Ikone traku zaprtega doka (risane, da so ostre in enake na vseh sistemih)
const ICONS: Record<DockTab, JSX.Element> = {
  clips: <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="M1 1H6V6H1Z M8 1H13V6H8Z M1 8H6V13H1Z M8 8H13V13H8Z" fill="currentColor" /></svg>,
  automation: <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="M1 11L4.5 4L8 8.5L13 2" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>,
  inspector: <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="M1 3H13M1 7H13M1 11H13" stroke="currentColor" strokeWidth="1.4" /><path d="M8.5 1.5V4.5M4 5.5V8.5M10 9.5V12.5" stroke="currentColor" strokeWidth="2.2" /></svg>,
}

export function DockRail({ onOpen, showMode, clipsOffline, inspectorHint }: {
  onOpen: (t: DockTab) => void
  showMode: boolean
  clipsOffline: boolean
  inspectorHint: boolean
}) {
  return (
    <div className="dock-rail" role="toolbar" aria-orientation="vertical" aria-label="Panels">
      {tabsFor(showMode, clipsOffline).map(({ t, label, key, title }) => (
        <button key={t} className="dock-railbtn" tabIndex={-1} onMouseDown={noFocus} onClick={() => onOpen(t)}
          aria-label={label} title={`${label}: ${title} (${key})`}>
          {ICONS[t]}
          {((t === 'inspector' && inspectorHint) || (t === 'clips' && clipsOffline)) &&
            <span className={`dock-dot${t === 'clips' ? ' off' : ''}`} aria-hidden="true" />}
        </button>
      ))}
    </div>
  )
}
