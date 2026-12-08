import { useState, useRef, useEffect, useCallback } from 'react'
import { useDismiss } from './useEscape'
import { ViewMenu } from './ViewMenu'
import { RigStatus, type LtcRig } from './RigStatus'
import { CardRow } from './CardRow'
import type { RundownEntry } from '../../../shared/concert'

interface Props {
  rundown: RundownEntry[]
  activeId: string
  playing: boolean
  showMode: boolean
  // The showfile (every timeline in one file)
  showfileName: string
  showfilePath: string | null
  showfileDirty: boolean
  autosave: boolean
  savedAt: number | null
  saveError: string | null
  resolumeConnected: boolean
  resolumeHost: string
  resolumePorts: { osc: number; rest: number }
  currentDeck: { index: number; name: string; color: string; count: number } | null  // deck selected in Resolume
  ltc: LtcRig                    // LTC A / B iz nastavitev showfila in stanje signala (okno Rig)
  dockWidth: number              // SETUP: širina stolpca doka od desnega roba okna (0 = zaprt)
  onSelect: (id: string) => void
  confirmEntryId: string | null   // SHOW mode while playing: this block was clicked once, click again to switch
  onReorder: (newOrder: RundownEntry[]) => void
  onAddShow: (afterId?: string) => void
  onAddBreak: (afterId?: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  onDuplicate: (id: string) => void
  onOpenSetlist: () => void
  viewMenuExtra?: React.ReactNode   // SHOW: redka dejanja v meniju VIEW (REC ARENA, F1)
  setupArmed?: boolean   // SHOW med predvajanjem: SETUP je bil pritisnjen enkrat, drugi pritisk zapusti SHOW
  onNewShowfile: () => void
  onOpenShowfile: () => void
  onSaveShowfile: () => void
  onSaveShowfileAs: (() => void) | null   // null: no file dialog (browser)
  onRenameShowfile: (name: string) => void
  onToggleAutosave: () => void
  onImportTimeline: () => void
  onExportTimeline: () => void
  onSettings: () => void
  onToggleShowMode: () => void
  onReconnect: () => void
}

const remote: boolean = !!(window as any).timeline?.__remote
const inApp: boolean = !(window as any).timeline?.__web
// Room for the traffic lights: only the app window on a Mac (hidden title bar), not a browser
const macWindow = /Electron/.test(navigator.userAgent) && /Mac/.test(navigator.platform)

// Zgornja vrstica (F2a, 36 px, oba načina): levo showfile (ime + stanje shranjevanja kot ena
// kontrola z menijem), desno VIEW ▾, pilula Rig in SETUP | SHOW. Pod njo v SETUP vrstica kartic
// (CardRow); v SHOW nič: kontrolni pas (ShowBand, F4a) nadomesti kartice in show bar.
export function RundownStrip({
  rundown, activeId, playing, showMode,
  showfileName, showfilePath, showfileDirty, autosave, savedAt, saveError,
  resolumeConnected, resolumeHost, resolumePorts, currentDeck, ltc, dockWidth,
  onSelect, confirmEntryId, onReorder, onAddShow, onAddBreak, onEdit, onDelete, onDuplicate, onOpenSetlist, setupArmed, viewMenuExtra,
  onNewShowfile, onOpenShowfile, onSaveShowfile, onSaveShowfileAs, onRenameShowfile, onToggleAutosave,
  onImportTimeline, onExportTimeline, onSettings,
  onToggleShowMode, onReconnect,
}: Props) {
  const [fileOpen, setFileOpen] = useState(false)
  const fileRef = useRef<HTMLDivElement>(null)
  const closeFile = useCallback(() => setFileOpen(false), [])
  useDismiss(fileOpen, fileRef, closeFile)
  // Renaming the showfile in place (Showfile menu › Rename…)
  const [renaming, setRenaming] = useState<string | null>(null)
  // New / Open over unsaved changes (autosave off) takes a second click
  const [confirmReplace, setConfirmReplace] = useState<'new' | 'open' | null>(null)
  useEffect(() => { if (!fileOpen) setConfirmReplace(null) }, [fileOpen])
  const replace = (what: 'new' | 'open') => {
    if (showfileDirty && !autosave && confirmReplace !== what) { setConfirmReplace(what); return }
    setFileOpen(false)
    if (what === 'new') onNewShowfile(); else onOpenShowfile()
  }
  // "Saved 21:04" ticks over to the right minute without a re-render from elsewhere
  const savedLabel = saveError ? 'Not saved'
    : showfileDirty ? (autosave && showfilePath ? 'Saving…' : 'Unsaved')
    : savedAt ? `Saved ${new Date(savedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
    : showfilePath ? 'Saved' : ''
  const unsaved = showfileDirty && !(autosave && showfilePath)
  const FILES = 'Files are opened and saved on the computer running the app'

  return (
    <div className="rundown">

      {/* ── App bar: showfile · VIEW · rig · SETUP | SHOW ── */}
      <div className="topbar">
        {macWindow && <div className="topbar-mac-spacer" />}
        <div className="menu-anchor showfile-anchor" ref={fileRef}>
          {renaming !== null ? (
            <input className="topbar-title-edit" autoFocus value={renaming} onFocus={e => e.target.select()}
              aria-label="Showfile name"
              onChange={e => setRenaming(e.target.value)}
              onBlur={() => { onRenameShowfile(renaming); setRenaming(null) }}
              onKeyDown={e => {
                e.stopPropagation()
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setRenaming(null)
              }} />
          ) : (
            <button className="showfile-btn" disabled={remote} aria-haspopup="menu" aria-expanded={fileOpen}
              title={remote ? `Showfile: ${showfileName}\n${FILES}`
                : `Showfile: ${showfileName}${showfilePath ? `\n${showfilePath}` : '\nnot saved yet'}${saveError ? `\n${saveError}` : ''}\n${autosave ? 'Autosave is on: every change is saved to the showfile' : 'Autosave is off: save with ⌘S'}`}
              onClick={() => setFileOpen(o => !o)}>
              <span className="showfile-name">{showfileName}</span>
              {!remote && (savedLabel || autosave) && (
                <span className={`save-state${saveError ? ' danger' : unsaved ? ' dirty' : ''}`}>
                  {unsaved && <span className="dirty-dot">●</span>}{savedLabel}{autosave ? `${savedLabel ? ' · ' : ''}auto` : ''}
                </span>
              )}
              {!remote && <span className="showfile-caret">▾</span>}
            </button>
          )}
          {fileOpen && (
            <div className="dropdown showfile-menu" role="menu">
              <button className={`dropdown-item ${confirmReplace === 'new' ? 'confirm' : ''}`} disabled={showMode}
                onClick={() => replace('new')}>{confirmReplace === 'new' ? 'Again: discard unsaved, new' : 'New'}</button>
              <button className={`dropdown-item ${confirmReplace === 'open' ? 'confirm' : ''}`} disabled={showMode}
                onClick={() => replace('open')}>{confirmReplace === 'open' ? 'Again: discard unsaved, open…' : 'Open…'}
                {confirmReplace !== 'open' && inApp && <span className="dropdown-key">⌘O</span>}</button>
              <button className="dropdown-item" onClick={() => { onSaveShowfile(); setFileOpen(false) }}>
                Save<span className="dropdown-key">⌘S</span>
              </button>
              {onSaveShowfileAs && (
                <button className="dropdown-item" onClick={() => { onSaveShowfileAs(); setFileOpen(false) }}>
                  Save As…<span className="dropdown-key">⇧⌘S</span></button>
              )}
              <button className="dropdown-item" disabled={showMode} onClick={() => { setFileOpen(false); setRenaming(showfileName) }}>Rename…</button>
              <div className="dropdown-sep" />
              <button className="dropdown-item" aria-checked={autosave} role="menuitemcheckbox" onClick={onToggleAutosave}
                title="Save every change to the showfile automatically">
                <span className="dropdown-check">{autosave ? '✓' : ''}</span>Autosave
                <span className="dropdown-key">{autosave ? 'every change' : 'off: ⌘S'}</span>
              </button>
              <div className="dropdown-sep" />
              <button className="dropdown-item" disabled={showMode} title="Add a timeline exported from another showfile"
                onClick={() => { onImportTimeline(); setFileOpen(false) }}>Import timeline…</button>
              <button className="dropdown-item" onClick={() => { onExportTimeline(); setFileOpen(false) }}>Export timeline…</button>
            </div>
          )}
        </div>

        <div className="spacer" />

        {/* SHOW: brez vrstice kartic je Setlist (⌘L) gumb v zgornji vrstici */}
        {showMode && (
          <button className="btn ghost topbar-ghost" onClick={onOpenSetlist}
            title="Setlist: every entry with its clock, BPM and notes (⌘L)">Setlist</button>
        )}
        {/* How this screen shows the app: show view, touch mode, size and scale (per device) */}
        <ViewMenu showMode={showMode} playing={playing} className="btn ghost topbar-ghost" label="View ▾">{viewMenuExtra}</ViewMenu>

        <RigStatus connected={resolumeConnected} host={resolumeHost} oscPort={resolumePorts.osc} restPort={resolumePorts.rest}
          deck={currentDeck} ltc={ltc} playing={playing} settingsDisabled={showMode || remote}
          onReconnect={onReconnect} onSettings={onSettings} />

        {/* SETUP | SHOW: a press on the other half switches; in SHOW while playing the first press
            on SETUP only arms it ("Again"), App decides (needsConfirm('setup')) */}
        <div className={`mode-switch ${showMode ? 'show' : 'setup'}`} role="group" aria-label="Mode">
          <button className={`${showMode ? '' : 'active'}${setupArmed ? ' armed' : ''}`}
            // Never takes the focus: no focus ring after a click, and Space (Play) can't toggle it
            tabIndex={-1} onMouseDown={e => e.preventDefault()} aria-pressed={!showMode}
            onClick={() => { if (showMode) onToggleShowMode() }}
            title={showMode ? (setupArmed ? 'Press again to leave SHOW while the show runs' : 'SETUP: the editor (unlocks editing)') : 'SETUP: editing allowed'}>
            {setupArmed ? <><span>Again</span><span>→ Setup</span></> : 'Setup'}
          </button>
          <button className={showMode ? 'active' : ''}
            tabIndex={-1} onMouseDown={e => e.preventDefault()} aria-pressed={showMode}
            onClick={() => { if (!showMode) onToggleShowMode() }}
            title={showMode ? 'SHOW: editing is locked' : 'SHOW: show view, locks editing'}>
            Show
          </button>
        </div>
      </div>

      {!showMode && (
        <CardRow rundown={rundown} activeId={activeId} playing={playing} confirmEntryId={confirmEntryId} dockWidth={dockWidth}
          onSelect={onSelect} onReorder={onReorder} onEdit={onEdit} onDelete={onDelete} onDuplicate={onDuplicate}
          onAddShow={onAddShow} onAddBreak={onAddBreak} onImportTimeline={onImportTimeline} onOpenSetlist={onOpenSetlist} />
      )}

    </div>
  )
}
