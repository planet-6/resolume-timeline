import { useCallback, useEffect, useRef, useState } from 'react'
import { useDismiss } from './useEscape'
import { showModelOf, sectionAt, countdown, clockText } from '../showModel'
import { useFrame, useLtcTc } from '../frameStore'
import type { Show, EngineState } from '../../../shared/show'
import { framesToSmpte, smpteToFrames } from './timeUtils'
import {
  BPM_MIN, BPM_MAX, formatBarBeat, formatBpm, frameToBarBeat, roundBpm, tempoOf, validBpm,
  TC_SNAP_GRIDS, SNAP_GRID_LABEL, snapGridsFor, type SnapGrid, type SnapSettings,
  bpmAt,
} from '../grid'

// Tablet view (see TabletAccess): recording and LTC belong to the app on the computer
const remote: boolean = !!(window as any).timeline?.__remote

interface Props {
  engineState: EngineState
  show: Show | null
  offsetFrames: number
  endFrame: number          // last frame with content (clips / audio); 0 = empty show
  ltcActive: boolean
  ltcOutside: boolean         // LTC arrives but is outside this timeline's TC range
  followTc: boolean
  onToggleFollowTc: () => void
  anyLtcTimeline: boolean     // some timeline follows LTC (Follow TC makes sense)
  recordArmed: boolean
  onToggleRecord: () => void
  // Arena recording (Arena's own recorder): armed = the next Play records from the timeline start
  arenaRec: { armed: boolean; state: 'idle' | 'starting' | 'recording' }
  onToggleArenaRec: () => void
  readOnly: boolean
  onPlay: () => void
  onStop: () => void
  stopArmed: boolean          // SHOW mode: first stop press done, waiting for the second
  detached: boolean           // UNLINK pressed: the timeline let go of Arena
  onUnlink: (on: boolean) => void
  onLocate: (frame: number) => void
  onToggleBrowser: () => void
  browserOpen: boolean
  onToggleAutoPanel: () => void
  autoPanelOpen: boolean
  automationMode: boolean
  onToggleAutomationMode: () => void
  onSetBpm: (bpm: number | undefined) => void   // undefined = no BPM
  arenaBpm: number | null                        // Resolume's composition tempo (null = offline)
  onToggleLinkTempo: () => void
  onPushTempo: () => void                         // send this timeline's BPM to Arena now
  snap: SnapSettings                             // in effect (see snapOf)
  snapAuto: string                               // what 'auto' snaps to at the current zoom ("1/4 beat")
  onSetSnap: (patch: { on?: boolean; grid?: SnapGrid }) => void
  lockEnvelopes: boolean                         // Live's Lock Envelopes (see Show.lockEnvelopes)
  onToggleLockEnvelopes: () => void
  // A break is the rundown's current entry (SHOW bar): its planned length and what GO starts
  breakInfo?: { duration: string; next: string } | null
}

const TAP_RESET_MS = 2000   // idle time after which tapping starts over
const TAP_MAX_INTERVALS = 8
const TAP_MIN_TAPS = 4      // BPM is set from the 4th tap on

// Remaining-time thresholds (seconds) for the warning and danger colours
const WARN_S = 30
const DANGER_S = 10

export function TransportBar({
  engineState, show, offsetFrames, endFrame, ltcActive, ltcOutside, followTc, onToggleFollowTc, anyLtcTimeline, recordArmed, onToggleRecord, arenaRec, onToggleArenaRec,
  readOnly, onPlay, onStop, stopArmed, detached, onUnlink, onLocate, onToggleBrowser, browserOpen, onToggleAutoPanel, autoPanelOpen, automationMode, onToggleAutomationMode, onSetBpm, arenaBpm, onToggleLinkTempo, onPushTempo,
  snap, snapAuto, onSetSnap, lockEnvelopes, onToggleLockEnvelopes, breakInfo,
}: Props) {
  // The timeline's own rate: the engine's state only follows on its next push (a showfile
  // opened while stopped kept the old rate in the clock and the time to end)
  const { playing } = engineState
  const fps = show?.frameRate ?? engineState.fps
  const frame = useFrame()
  const tc = framesToSmpte(frame + offsetFrames, fps)
  const source = show?.clock.source ?? 'internal'
  const isLtc = source === 'ltc' || source === 'ltc-a' || source === 'ltc-b'
  const ltcName = source === 'ltc-b' ? 'LTC B' : 'LTC A'
  const tempo = show ? tempoOf(show) : null
  const barPos = tempo ? formatBarBeat(frameToBarBeat(frame, tempo)) : null
  // The song section at the playhead (from the markers), as the show view names it
  const section = show ? sectionAt(showModelOf(show).sections, frame) : null

  const remaining = Math.max(0, endFrame - frame)
  const remainingS = remaining / fps
  // The end warning colours only matter while it runs toward the end
  const remainClass = endFrame === 0 ? 'idle' : !playing ? '' : remainingS <= DANGER_S ? 'danger' : remainingS <= WARN_S ? 'warn' : ''

  const ltcRawTC = useLtcTc()   // last incoming timecode (only this bar re-renders with it)
  const clockChips = (
    <>
          {isLtc ? (
            !ltcActive
              ? <span className="chip warn blink" title="No LTC signal">○ {ltcName} no signal</span>
              : ltcOutside
                ? <span className="chip warn" title={`Incoming LTC ${ltcRawTC} is outside this timeline (starts at ${show?.clock.offset || '00:00:00:00'}, ends at the next LTC timeline's start)`}>{ltcName} {ltcRawTC} · not here</span>
                : <span className="chip live" title={`Receiving timecode ${ltcRawTC}`}>● {ltcName}</span>
          ) : (
            <span className="chip" title="Internal clock">INT</span>
          )}
          {anyLtcTimeline && (
            <button className={`chip follow-chip ${followTc ? 'on' : ''}`} onClick={onToggleFollowTc} disabled={remote}
              title={followTc
                ? 'Follow TC on: incoming LTC selects the timeline whose TC range it is in (click to turn off)'
                : 'Follow TC off: LTC only drives the selected timeline (click to switch timelines by timecode)'}
            >Follow TC</button>
          )}
    </>
  )

  // Arena's recorder: the take starts exactly at the timeline start (Play goes to 0 first)
  const arenaRecButton = (
    <button
      className={`tbtn arena-rec ${arenaRec.armed ? 'armed' : ''} ${arenaRec.state !== 'idle' ? 'recording' : ''}`}
      tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={onToggleArenaRec}
      title={arenaRec.state === 'recording' ? 'Recording in Arena — click to stop the take'
        : arenaRec.state === 'starting' ? 'Starting Arena\'s recorder…'
        : arenaRec.armed ? 'Armed: Play jumps to the timeline start and records in Arena from there (LTC: from its start TC) until the timeline end. Click to disarm.'
        : 'Record this timeline in Arena: arm, then Play — the recording starts exactly at the timeline start and stops at its end'}
    ><span className="arena-rec-icon">●</span><span className="tbtn-label">{
      arenaRec.state === 'recording' ? `REC ${framesToSmpte(frame, fps).slice(3, 8)}`
      : arenaRec.state === 'starting' ? 'START…'
      : arenaRec.armed ? 'ARMED' : 'REC ARENA'}</span></button>
  )

  // The transport buttons never keep keyboard focus: Enter is GO and Space Play / Stop wherever
  // the mouse clicked last (a focused ■ took Enter as a second click, and stopped the show)
  const buttons = (
      <div className="transport-buttons">
        <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className="tbtn" onClick={() => onLocate(0)} disabled={readOnly && playing}
          title={readOnly && playing ? 'Locked while the show runs (SHOW mode)' : 'Go to start (Home)'}>⏮</button>
        <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tbtn ${!playing ? 'stopped' : ''} ${stopArmed ? 'stop-armed' : ''}`} onClick={onStop}
          title={readOnly && playing ? 'Stop — SHOW mode: press twice (Space twice)' : 'Stop (Space)'}>
          ■{stopArmed && <span className="tbtn-label">AGAIN TO STOP</span>}
        </button>
        {/* Playing, it stops too (as Space does): armed, it says so itself, where the finger is */}
        {/* SHOW mode: only ■ stops (a second "did it register?" press on ▶ must not end the show) */}
        <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tbtn play ${playing ? 'on-live' : ''} ${stopArmed && !readOnly ? 'stop-armed' : ''}`}
          onClick={playing ? (readOnly ? undefined : onStop) : onPlay} disabled={detached}
          title={detached ? 'Unlinked: RELINK first, or GO to the next timeline' : playing ? (readOnly ? 'Playing: ■ stops (twice, SHOW mode)' : 'Playing: Space to stop') : 'Play (Space)'}>
          {stopArmed && !readOnly ? <>■<span className="tbtn-label">AGAIN TO STOP</span></> : <>▶{playing && <span className="tbtn-label">PLAYING</span>}</>}
        </button>
        {/* The emergency switch (timecode gone wrong): always in SHOW mode, in the editor while it
            plays. Apart from ■ and ▶ in its own colour, so it is never hit for them */}
        {(readOnly || playing || detached) && (
          <button tabIndex={-1} onMouseDown={e => e.preventDefault()}
            className={`tbtn unlink ${detached ? 'on' : ''}`}
            onClick={() => onUnlink(!detached)}
            title={detached
              ? 'Unlinked: Arena plays on its own. RELINK puts the timeline back on its clock; GO selects the next timeline as usual'
              : 'UNLINK (emergency, e.g. timecode gone wrong): this timeline stops and lets go of Arena. Clips playing in Arena play on, nothing more is sent, timecode is ignored. GO / the next timeline works as usual'}>
            <span className="tbtn-label">{detached ? 'RELINK' : 'UNLINK'}</span>
          </button>
        )}
        {/* Record sits with the transport like in a DAW: arm it, then change parameters in Resolume
            (not in SHOW mode: nothing is edited there) */}
        {!readOnly && <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tbtn rec ${recordArmed ? 'armed' : ''}`} onClick={onToggleRecord} disabled={remote}
          title={remote ? 'KEYS records on the computer running the app' : recordArmed
            ? 'KEYS armed (auto-key): changes to automated parameters in Resolume are written as keyframes at the playhead'
            : 'KEYS (auto-key): record changes you make in Resolume as keyframes — not a video recording (that is REC ARENA)'}>
          <span className="rec-dot">◆</span><span className="tbtn-label">KEYS</span>
        </button>}
        {!readOnly && arenaRecButton}
      </div>
  )

  // SHOW mode: the show view's language. Transport on the left as in the editor, where in the song
  // (it takes the free width), time to end and BPM on the right, REC ARENA last (rarely used live)
  if (readOnly && show && breakInfo) {
    return (
      <div className="transport-bar show-bar">
        {buttons}
        <div className="sb-pos">
          <div className="sb-pos-row"><span className="sb-bar">BREAK</span><span className="tc-badges">{clockChips}</span></div>
          <div className="sb-sect"><span className="sb-sect-next">GO starts {breakInfo.next}</span></div>
        </div>
        <div className="sb-remain" title="The break's planned length">
          <span className="sb-remain-value mono">{clockText(smpteToFrames(breakInfo.duration, fps), fps)}</span>
          <span className="sb-remain-label">PLANNED BREAK</span>
        </div>
        <div className="sb-rec">{arenaRecButton}</div>
      </div>
    )
  }
  if (readOnly && show) {
    const model = showModelOf(show)
    const nextSec = model.sections.find(sc => sc.start > frame)
    return (
      <div className="transport-bar show-bar">
        {buttons}
        <div className="sb-pos">
          <div className="sb-pos-row">
            <span className={`sb-bar mono ${playing ? 'running' : ''}`}>{tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : tc}</span>
            {tempo && <span className="sb-tc mono">{tc}</span>}
            <span className="tc-badges">{clockChips}</span>
          </div>
          <div className="sb-sect">
            {section && <span style={{ color: section.marker.color }}>{section.marker.name || 'Marker'}</span>}
            {nextSec && <span className="sb-sect-next">{section ? ' · ' : ''}◆ {nextSec.marker.name || 'Marker'} in {countdown(nextSec.start - frame, tempo, fps, frame)}</span>}
            {!section && !nextSec && <span className="sb-sect-next">No sections — add markers to name the song parts</span>}
          </div>
        </div>
        <div className={`sb-remain ${remainClass}`} title="Time until the end of the last clip or audio">
          <span className="sb-remain-value mono">{endFrame === 0 ? '—' : remaining === 0 ? 'END' : `−${clockText(remaining, fps, true)}`}</span>
          <span className="sb-remain-label">{endFrame === 0 ? 'EMPTY TIMELINE' : remaining === 0 ? 'TIMELINE END' : 'TO END'}</span>
          <span className="sb-prog"><i style={{ width: `${endFrame > 0 ? Math.min(100, frame / endFrame * 100) : 0}%` }} /></span>
        </div>
        {tempo && <div className="sb-bpm"><span className="mono">{formatBpm(Math.round(bpmAt(tempo, frame) * 10) / 10)}</span><span>BPM</span></div>}
        <div className="sb-rec">{arenaRecButton}</div>
      </div>
    )
  }

  return (
    <div className="transport-bar">
      <div className="tc-block">
        <div className={`tc-display ${playing ? 'running' : ''}`}>{tc}</div>
        <div className="tc-badges">
          <span className="fps-badge" title="Project frame rate">{fps}</span>
          {barPos && <span className={`bar-pos mono ${playing ? 'running' : ''}`} title="Musical position at the playhead (bar.beat.sixteenth)">{barPos}</span>}
          {section && <span className="chip section" style={{ color: section.marker.color, boxShadow: `inset 0 0 0 1px ${section.marker.color}` }}
            title="Song section at the playhead (from the markers)">◆ {section.marker.name || 'Marker'}</span>}
          {clockChips}
        </div>
      </div>

      {buttons}

      <div className={`remain ${remainClass}`} title="Time until the end of the last clip or audio">
        <span className="remain-label">
          {remainClass === 'danger' ? '!! End' : remainClass === 'warn' ? '▲ End' : 'Remaining'}
        </span>
        <span className="remain-value mono">
          {endFrame === 0 ? '--:--:--' : framesToSmpte(remaining, fps)}
        </span>
      </div>

      <BpmBlock show={show} readOnly={readOnly} onSetBpm={onSetBpm}
        arenaBpm={arenaBpm} onToggleLink={onToggleLinkTempo} onPush={onPushTempo} />

      <SnapBlock snap={snap} hasTempo={!!tempo} grids={show ? snapGridsFor(show) : TC_SNAP_GRIDS} autoText={snapAuto} disabled={readOnly || !show} readOnly={readOnly} onSetSnap={onSetSnap}
        lockEnvelopes={lockEnvelopes} onToggleLockEnvelopes={onToggleLockEnvelopes} />

      <div className="spacer" />


      {!readOnly && (
        <button className={`btn toggle clips-toggle ${automationMode ? 'on' : ''}`} onClick={onToggleAutomationMode}
          tabIndex={-1} onMouseDown={e => e.preventDefault()}
          title="Curves over clips (A): each layer row shows its automation curve over the clips. Hold A to peek.">
          Curves
        </button>
      )}
      {!readOnly && (
        <button className={`btn toggle clips-toggle ${autoPanelOpen ? 'on' : ''}`} onClick={onToggleAutoPanel}
          tabIndex={-1} onMouseDown={e => e.preventDefault()}
          title="Every automation of this timeline, by layer">
          Automation
        </button>
      )}
      <button className={`btn toggle clips-toggle ${browserOpen ? 'on' : ''}`} onClick={onToggleBrowser}
        title="Show or hide Resolume clips">
        Clips
      </button>
    </div>
  )
}

// BPM display / inline editor + tap tempo. Always visible ("—" without a BPM).
function BpmBlock({ show, readOnly, onSetBpm, arenaBpm, onToggleLink, onPush }: {
  show: Show | null; readOnly: boolean; onSetBpm: (bpm: number | undefined) => void
  arenaBpm: number | null; onToggleLink: () => void; onPush: () => void
}) {
  const tempo = show ? tempoOf(show) : null
  // Z avtomatizacijo tempa: tempo na playheadu (vpis spremeni odsek pod playheadom, App.onSetBpm)
  const frame = useFrame()
  const bpm = tempo?.map ? Math.round(bpmAt(tempo, frame) * 10) / 10 : show?.bpm
  const has = validBpm(bpm)
  const sig = `${tempo?.beatsPerBar ?? show?.beatsPerBar ?? 4}/4`
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  // After a BPM change / push Arena reports the old tempo until the next poll (~2 s)
  const [settling, setSettling] = useState(false)
  const settleTimer = useRef<ReturnType<typeof setTimeout>>()
  const lastClickRef = useRef(0)
  const settle = () => { setSettling(true); clearTimeout(settleTimer.current); settleTimer.current = setTimeout(() => setSettling(false), 2500) }
  useEffect(() => { settle() }, [bpm])
  useEffect(() => () => clearTimeout(settleTimer.current), [])
  const inputRef = useRef<HTMLInputElement>(null)
  const closedRef = useRef(false)   // Enter / Esc already handled: the blur that follows must not commit again
  const taps = useRef<number[]>([])
  const [tapCount, setTapCount] = useState(0)
  const tapTimer = useRef<ReturnType<typeof setTimeout>>()

  useEffect(() => { if (readOnly) setEditing(false) }, [readOnly])
  useEffect(() => () => clearTimeout(tapTimer.current), [])
  useEffect(() => { if (editing) inputRef.current?.select() }, [editing])

  const parsed = text.trim() === '' ? undefined : Number(text.trim().replace(',', '.'))
  const valid = parsed === undefined || (Number.isFinite(parsed) && parsed >= BPM_MIN && parsed <= BPM_MAX)

  const startEdit = () => {
    if (readOnly || !show) return
    setText(has ? String(roundBpm(bpm)) : '')
    closedRef.current = false
    setEditing(true)
  }
  const commit = () => {
    if (!valid || closedRef.current) return
    closedRef.current = true
    setEditing(false)
    const next = parsed === undefined ? undefined : roundBpm(parsed)
    if (next !== bpm) onSetBpm(next)
  }
  const step = (delta: number) => {
    const base = parsed !== undefined && Number.isFinite(parsed) ? parsed : has ? bpm : 120
    const v = Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round((base + delta) * 10) / 10))
    setText(String(v))
  }

  // Festival tracks are whole BPMs: round to 1 (Shift+tap keeps one decimal)
  const tap = (precise: boolean) => {
    if (readOnly || !show) return
    const now = performance.now()
    const t = taps.current
    if (t.length && now - t[t.length - 1] > TAP_RESET_MS) t.length = 0
    t.push(now)
    if (t.length > TAP_MAX_INTERVALS + 1) t.splice(0, t.length - TAP_MAX_INTERVALS - 1)
    setTapCount(t.length)
    clearTimeout(tapTimer.current)
    tapTimer.current = setTimeout(() => { taps.current = []; setTapCount(0) }, TAP_RESET_MS)
    if (t.length >= TAP_MIN_TAPS) {
      const avg = (t[t.length - 1] - t[0]) / (t.length - 1)
      const v = precise ? Math.round((60000 / avg) * 10) / 10 : Math.round(60000 / avg)
      // Into the open field: Enter sets it, as when typed
      if (v >= BPM_MIN && v <= BPM_MAX) setText(String(v))
    }
  }

  return (
    <div className={`bpm-block ${has ? '' : 'none'}`}>
      <div className="bpm-head">
        <span className="remain-label">BPM</span>
        <span className="bpm-sig mono" title="Time signature (beats per bar) — ✎ Edit timeline › Tempo">{has ? sig : ''}</span>
        {has && (() => {
          // LINK: this timeline's BPM drives Arena's tempo (pushed on load / change, beat
          // resynced at every bar line while playing). Arena at another tempo = amber, click to push.
          // Right after a change Arena still reports the old tempo until the next poll: no warning then.
          const linked = show?.linkTempo !== false
          const off = linked && !settling && arenaBpm != null && Math.abs(arenaBpm - (bpm as number)) >= 0.01
          const r = (v: number) => Math.round(v * 10) / 10
          const click = (e: React.MouseEvent) => {
            if (performance.now() - lastClickRef.current < 600) return   // no double-click push + unlink
            lastClickRef.current = performance.now()
            if (e.altKey || !off) { onToggleLink(); return }             // Alt-click: (un)link in any state
            onPush(); settle()
          }
          return (
            <button className={`bpm-link ${off ? 'off' : linked ? 'on' : ''}`} tabIndex={-1}
              onMouseDown={e => e.preventDefault()} disabled={readOnly && off} onClick={click}
              title={off
                ? `Arena runs at ${arenaBpm} BPM (changed in Resolume). Click: send ${bpm} BPM to Arena. Alt-click: unlink and keep Arena's tempo.`
                : linked
                  ? `Linked to Resolume${arenaBpm == null ? ' (offline)' : ''}: Arena's tempo follows this timeline's BPM (its beat is resynced to the bars only if ✎ Edit timeline › Tempo › Beat resync is Once). Click to unlink.`
                  : 'Free: Arena keeps its own tempo. Click to link this timeline\'s BPM to Resolume.'}
            >{off ? `↻ ${r(arenaBpm!)}→${r(bpm as number)}` : linked ? 'LINK' : 'FREE'}</button>
          )
        })()}
      </div>
      <div className="bpm-row">
        {editing ? (
          <input
            ref={inputRef}
            className={`bpm-input mono ${valid ? '' : 'invalid'}`}
            value={text} inputMode="decimal" placeholder="—"
            onChange={e => setText(e.target.value)}
            onBlur={() => { if (closedRef.current) return; if (valid) commit(); else { closedRef.current = true; setEditing(false) } }}
            onKeyDown={e => {
              e.stopPropagation()
              if (e.key === 'Enter') { e.preventDefault(); commit() }
              else if (e.key === 'Escape') { e.preventDefault(); closedRef.current = true; setEditing(false) }
              else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault()
                step((e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 0.1 : 1))
              }
            }}
            title={`BPM ${BPM_MIN}–${BPM_MAX}. Enter = set, Esc = cancel, ↑/↓ ±1, Shift+↑/↓ ±0.1, empty = no BPM`}
          />
        ) : (
          <button className="bpm-value mono" onClick={startEdit} disabled={readOnly || !show}
            title={readOnly ? 'BPM (locked in SHOW mode)' : has ? 'Click to change the BPM' : 'Click to set a BPM (bar grid on the timeline)'}
          >{formatBpm(bpm)}</button>
        )}
        {/* Tap tempo belongs to setting the BPM: only while the field is open (it keeps the
            field's focus, so Enter sets the tapped value) */}
        {editing && <button className={`bpm-tap ${tapCount > 0 ? 'on' : ''}`} tabIndex={-1}
          onPointerDown={e => { e.preventDefault(); if (e.button === 0) tap(e.shiftKey) }}
          disabled={readOnly || !show}
          title="Tap tempo: tap 4 or more times on the beat, then Enter (whole BPM; Shift+tap for decimals; resets after 2 s)"
        >{tapCount > 0 && tapCount < TAP_MIN_TAPS ? `TAP ${tapCount}` : 'TAP'}</button>}
      </div>
    </div>
  )
}

// Snap to grid: on/off toggle + grid size menu. Neither control ever takes keyboard focus
// (Enter must stay GO, Space play/stop); the menu is a flat popup, not a native <select>.

function SnapBlock({ snap, hasTempo, grids, autoText, disabled, readOnly, onSetSnap, lockEnvelopes, onToggleLockEnvelopes }: {
  snap: SnapSettings; hasTempo: boolean; grids: readonly SnapGrid[]; autoText: string; disabled: boolean; readOnly: boolean
  onSetSnap: (patch: { on?: boolean; grid?: SnapGrid }) => void
  lockEnvelopes: boolean; onToggleLockEnvelopes: () => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const musical = grids.includes('beat')
  // Auto shows what it snaps to right now
  // Berljivo: "5 fr", "1/2 beat", "4 bars", "15 s" (prej "A·5F")
  const autoReadable = autoText.replace(/frames?$/, 'fr')

  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  // Zapre se kot vsi meniji (useDismiss): pritisk zunaj samo zapre
  const closeGrid = useCallback(() => setOpen(false), [])
  useDismiss(open, rootRef, closeGrid)

  const label = (g: SnapGrid) => SNAP_GRID_LABEL[g]
  const toggleTitle = readOnly ? 'Snap to grid (locked in SHOW mode)'
    : `Snap to grid (N) — hold ⌘ to place freely, Option to copy. ${snap.on ? 'On' : 'Off'}`
  const gridTitle = readOnly ? 'Snap grid size (locked in SHOW mode)'
    : `Snap grid size${snap.grid === 'auto' ? ` — Auto follows the zoom (now ${autoText})` : ''}${musical ? '' : hasTempo ? '. BARS ruler for bar and beat grids' : '. Set a BPM for bar and beat grids'}`

  return (
    <div ref={rootRef} className={`snap-block ${snap.on ? '' : 'off'}`}>
      <div className="bpm-head">
        <span className="remain-label">Snap</span>
        <span className="snap-key mono" title="Keyboard shortcut">N</span>
      </div>
      <div className="bpm-row">
        <button className={`snap-toggle ${snap.on ? 'on' : ''}`} tabIndex={-1} disabled={disabled}
          onMouseDown={e => e.preventDefault()}
          onClick={() => onSetSnap({ on: !snap.on })}
          aria-pressed={snap.on} title={toggleTitle}
        >{snap.on ? 'ON' : 'OFF'}</button>
        <button className={`snap-grid ${open ? 'open' : ''}`} tabIndex={-1} disabled={disabled}
          onMouseDown={e => e.preventDefault()}
          onClick={() => setOpen(o => !o)}
          aria-haspopup="menu" aria-expanded={open} title={gridTitle}
        >
          <span className="snap-grid-label">{snap.grid === 'auto' ? <>Auto<span className="snap-grid-auto"> · {autoReadable}</span></> : label(snap.grid)}</span>
          <span className="snap-grid-caret">▾</span>
        </button>
        {/* Ableton Live's Lock Envelopes */}
        <button className={`snap-toggle lock-env ${lockEnvelopes ? 'on' : ''}`} tabIndex={-1} disabled={disabled}
          onMouseDown={e => e.preventDefault()}
          onClick={onToggleLockEnvelopes}
          aria-pressed={lockEnvelopes}
          title={readOnly ? 'Lock Envelopes (locked in SHOW mode)'
            : `Lock Envelopes (as in Ableton Live): ${lockEnvelopes
              ? 'on — moving, copying or deleting clips leaves the layer automation where it is'
              : 'off — the layer automation under a clip moves, copies and deletes with it'}`}
        >LOCK</button>
      </div>
      {open && (
        <div className="ctx-menu snap-menu" role="menu">
          <div className="ctx-title">Snap grid</div>
          {grids.map(g => (
            <button key={g} role="menuitemradio" aria-checked={snap.grid === g} tabIndex={-1}
              className={`ctx-btn snap-item ${snap.grid === g ? 'on' : ''}`}
              onMouseDown={e => e.preventDefault()}
              onClick={() => { onSetSnap({ grid: g, on: true }); setOpen(false) }}   // picking a grid means snapping to it
            >
              <span className="snap-check">{snap.grid === g ? '✓' : ''}</span>
              <span className="snap-item-label">{label(g)}</span>
              {g === 'auto' && <span className="snap-item-hint mono">{autoText}</span>}
            </button>
          ))}
          {!musical && <div className="ctx-note">{hasTempo ? 'Switch the ruler to BARS for bar and beat grids.' : 'Set a BPM for bar and beat grids.'}</div>}
        </div>
      )}
    </div>
  )
}
