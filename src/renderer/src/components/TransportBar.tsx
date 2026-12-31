import { LTC_LOCK_TITLE, LTC_OFF_TITLE, PLAY_UNLINKED_TITLE, RELINK_WAITS_TITLE } from '../ltcLock'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { showModelOf, sectionAt } from '../showModel'
import { useFrame, useLtcTc } from '../frameStore'
import { ltcOffsetShort } from '../../../shared/ltcFollow'
import type { Show, EngineState } from '../../../shared/show'
import { framesToSmpte } from './timeUtils'
import {
  BPM_MIN, BPM_MAX, formatBarBeat, formatBpm, frameToBarBeat, roundBpm, tempoOf, validBpm,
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
  ltcOffset?: string       // offset vhoda (Rig settings), že v prikazanem timecodu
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
  onSetBpm: (bpm: number | undefined) => void   // undefined = no BPM
  entryId: string             // aktivni timeline: odprto polje BPM velja samo zanj
  arenaBpm: number | null                        // Resolume's composition tempo (null = offline)
  onToggleLinkTempo: () => void
  onPushTempo: (bpm: number) => void              // send this tempo to Arena now
  // SETUP (F2b): celica Health (App jo sestavi) in širina stolpca doka, s katerim se poravna
  health?: ReactNode
  dockWidth?: number            // širina stolpca doka od desnega roba okna (0 = zaprt: Health 360)
  ltcError?: string | null      // napaka vhoda LTC (besedilo za operaterja): v namigu celice LTC
}

const HEALTH_W = 360   // celica Health brez doka

const TAP_RESET_MS = 2000   // idle time after which tapping starts over
const TAP_MAX_INTERVALS = 8
const TAP_MIN_TAPS = 4      // BPM is set from the 4th tap on

// Remaining-time thresholds (seconds) for the warning and danger colours
const WARN_S = 30
const DANGER_S = 10

export function TransportBar({
  engineState, show, offsetFrames, endFrame, ltcActive, ltcOffset, ltcOutside, followTc, onToggleFollowTc, anyLtcTimeline, recordArmed, onToggleRecord, arenaRec, onToggleArenaRec,
  readOnly, onPlay, onStop, stopArmed, detached, onUnlink, onLocate, onSetBpm, entryId, arenaBpm, onToggleLinkTempo, onPushTempo,
  health, dockWidth = 0, ltcError,
}: Props) {
  // The timeline's own rate: the engine's state only follows on its next push (a showfile
  // opened while stopped kept the old rate in the clock and the time to end)
  const { playing, ltcLed } = engineState
  const relink = detached || !!engineState.ltcOff   // UNLINK velja: gumb je RELINK
  const relinkWaits = relink && !!engineState.relinkWaits   // brez signala LTC ga ni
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

  const ltcRawTC = useLtcTc()   // zadnji prejeti timecode (samo ta vrstica se riše z njim)
  // SETUP (F2b): celice na mreži 72 px: ura 280 | LTC 160 | tipke 236 | REMAINING 180 | BPM 150 |
  // snemanje (raste do Health, F2c) | Health, poravnan s stolpcem doka (UNLINK na njegovem desnem koncu).
  // Noben pas pod transportom: alarmi, MANUAL in opombe so v celici Health.
  const ltcLost = isLtc && !ltcActive
  const ltcOff = isLtc && !!engineState.ltcOff
  const ltcCls = !isLtc ? 'int' : ltcOff ? 'off' : ltcActive ? (ltcOutside ? 'outside' : 'ok') : playing ? 'lost' : 'idle'
  const offsetNote = isLtc ? ltcOffsetShort(ltcOffset, fps) : ''
  const ltcTitle = ltcOff ? LTC_OFF_TITLE : !isLtc ? 'Internal clock: the timeline runs on its own (✎ Edit timeline › Clock for LTC)'
    : ltcActive
      ? ltcOutside
        ? `Incoming ${ltcName} ${ltcRawTC} is outside this timeline (starts at ${show?.clock.offset || '00:00:00:00'}, ends at the next LTC timeline's start): it doesn't run`
        : `Receiving ${ltcName} ${ltcRawTC}${offsetNote ? ` (with the offset ${ltcOffset} from Rig settings)` : ''}`
      : `${ltcName}: no timecode arriving${playing ? '' : ' (nothing is expected while stopped)'}${ltcError ? `\n${ltcError}` : ''}`
  const showUnlink = playing || relink
  const healthW = dockWidth > 0 ? dockWidth : HEALTH_W
  return (
    <div className={`transport-bar tr-setup${detached ? ' unlinked' : ''}`}>
      <div className="tr-cell tr-clock">
        <div className={`tr-tc mono ${playing ? 'running' : ''}`}>{tc}</div>
        <div className="tr-sub mono">
          <span className="tr-fps" title="Frame rate of this timeline">{fps} fps</span>
          {barPos && <><span className="tr-fps-sep"> · </span><span className={`tr-barpos ${playing ? 'running' : ''}`} title="Musical position at the playhead (bar.beat.sixteenth)">{barPos}</span></>}
          {section && <><span> · </span><span className="tr-section" title="Song section at the playhead (from the markers)">
            <span style={{ color: section.marker.color }}>◆</span> {section.marker.name || 'Marker'}</span></>}
        </div>
      </div>

      <div className={`tr-cell tr-ltc ${ltcCls}`} title={ltcTitle}>
        <div className="tr-ltc-status">
          <span className={`tr-ltc-dot ${ltcLost && !playing ? 'ring' : ''}`} />
          {!isLtc ? 'INT' : ltcOff ? 'LTC OFF' : ltcActive ? `${ltcName} · OK` : 'NO SIGNAL'}
        </div>
        <div className="tr-ltc-row">
          {anyLtcTimeline && (
            <button className={`tr-follow ${followTc ? 'on' : ''}`} tabIndex={-1} onMouseDown={e => e.preventDefault()}
              onClick={onToggleFollowTc} disabled={remote} aria-pressed={followTc}
              title={followTc
                ? 'Follow TC on: incoming LTC selects the timeline whose TC range it is in (click to turn off)'
                : 'Follow TC off: LTC only drives the selected timeline (click to switch timelines by timecode)'}
            >FOLLOW TC</button>
          )}
          {offsetNote && <span className="tr-ltc-offset mono" title={`Offset ${ltcOffset} is added to ${ltcName} (Rig settings)`}>{offsetNote}</span>}
        </div>
      </div>

      <div className="tr-cell tr-keys">
        <div className="tr-keyblock">
          <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className="tr-key start" disabled={ltcLed} onClick={() => onLocate(0)}
            aria-label="Go to start" title="Go to start (Home)">
            <svg aria-hidden="true" width="18" height="16" viewBox="0 0 18 16"><path d="M2 2H4.5V14H2Z M16 2V14L6 8Z" fill="currentColor" /></svg>
          </button>
          <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tr-key stop ${!playing ? 'stopped' : ''} ${stopArmed ? 'armed' : ''}`}
            onClick={onStop} disabled={ltcLed} aria-label={stopArmed ? 'Stop: press again to confirm' : 'Stop'} title={ltcLed ? LTC_LOCK_TITLE : 'Stop (Space)'}>
            {ltcLed ? 'LTC' : stopArmed ? 'AGAIN'
              : <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" fill="currentColor" /></svg>}
          </button>
          <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tr-key play ${playing ? 'on-live' : ''}`}
            onClick={playing ? onStop : onPlay} disabled={ltcLed} aria-label={playing ? 'Playing: click to stop' : 'Play'}
            title={ltcLed ? LTC_LOCK_TITLE : detached ? PLAY_UNLINKED_TITLE : playing ? 'Playing: Space to stop' : 'Play (Space)'}>
            <svg aria-hidden="true" width="18" height="20" viewBox="0 0 18 20"><path d="M3 1.5L17 10L3 18.5Z" fill="currentColor" /></svg>
          </button>
        </div>
      </div>

      <div className={`tr-cell tr-remain ${remainClass}`} title="Time until the end of the last clip or audio">
        <span className="tr-label">{remainClass === 'danger' ? '!! End' : remainClass === 'warn' ? '▲ End' : 'Remaining'}</span>
        <span className="tr-value mono">{endFrame === 0 ? '--:--:--:--' : framesToSmpte(remaining, fps)}</span>
      </div>

      <BpmBlock key={entryId} show={show} readOnly={readOnly} onSetBpm={onSetBpm}
        arenaBpm={arenaBpm} onToggleLink={onToggleLinkTempo} onPush={onPushTempo} />

      <div className="tr-cell tr-rec">
        {/* AUTO-KEY (prej KEYS): spremembe avtomatiziranih parametrov v Resolumu se zapišejo kot ključi */}
        <button tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`tr-recbtn autokey ${recordArmed ? 'on' : ''}`}
          onClick={onToggleRecord} disabled={remote} aria-pressed={recordArmed}
          title={remote ? 'AUTO-KEY records on the computer running the app' : recordArmed
            ? 'AUTO-KEY on: turn a parameter in Resolume and it is written as a keyframe at the playhead. Stopped, a parameter without a lane gets one'
            : 'AUTO-KEY: record changes you make in Resolume as keyframes: not a video recording (that is REC ARENA)'}>
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><path d="M5 0.5L9.5 5L5 9.5L0.5 5Z" fill="currentColor" /></svg>
          <span className="tr-recbtn-label">AUTO-KEY</span><span className="tr-recbtn-short">KEYS</span>
        </button>
        <button tabIndex={-1} onMouseDown={e => e.preventDefault()}
          className={`tr-recbtn arena ${arenaRec.armed ? 'armed' : ''} ${arenaRec.state !== 'idle' ? 'recording' : ''}`}
          onClick={onToggleArenaRec} aria-pressed={arenaRec.armed || arenaRec.state !== 'idle'}
          title={arenaRec.state === 'recording' ? 'Recording in Arena: click to stop the take'
            : arenaRec.state === 'starting' ? 'Starting Arena\'s recorder…'
            : arenaRec.armed ? 'REC ARENA armed: Play jumps to the timeline start and records in Arena from there (LTC: from its start TC) until the timeline end. Click to disarm.'
            : 'REC ARENA: arm, then Play: Arena records exactly from the timeline start to its end'}>
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.5" fill="currentColor" /></svg>
          <span className="tr-recbtn-label">{arenaRec.state === 'recording' ? `REC ${framesToSmpte(frame, fps).slice(3, 8)}`
            : arenaRec.state === 'starting' ? 'START…' : arenaRec.armed ? 'REC ARMED' : 'REC ARENA'}</span>
          <span className="tr-recbtn-short">{arenaRec.state === 'recording' ? 'STOP' : arenaRec.armed ? 'ARMED' : 'REC'}</span>
        </button>
      </div>

      <div className="tr-cell tr-health" style={{ width: healthW }}>
        {health}
        {showUnlink && (
          <button tabIndex={-1} onMouseDown={e => e.preventDefault()}
            className={`tr-unlink ${relink ? 'on' : ''}`}
            onClick={() => onUnlink(!relink)} disabled={relinkWaits}
            title={relinkWaits ? RELINK_WAITS_TITLE : detached
              ? 'Unlinked: Arena plays on its own. RELINK puts the timeline back on its clock; PLAY runs it without timecode; GO selects the next timeline as usual (⌘.)'
              : relink ? LTC_OFF_TITLE
              : 'UNLINK (emergency, e.g. timecode gone wrong): this timeline stops and lets go of Arena. Clips playing in Arena play on, nothing more is sent, timecode is ignored. GO / the next timeline works as usual (⌘.)'}>
            {relink ? 'RELINK' : 'UNLINK'}{relinkWaits && <small>NO LTC</small>}
          </button>
        )}
      </div>
    </div>
  )
}

// BPM display / inline editor + tap tempo. Always visible ("-" without a BPM).
function BpmBlock({ show, readOnly, onSetBpm, arenaBpm, onToggleLink, onPush }: {
  show: Show | null; readOnly: boolean; onSetBpm: (bpm: number | undefined) => void
  arenaBpm: number | null; onToggleLink: () => void; onPush: (bpm: number) => void
}) {
  const tempo = show ? tempoOf(show) : null
  // Z avtomatizacijo tempa: tempo na playheadu (vpis spremeni odsek pod playheadom, App.onSetBpm)
  const frame = useFrame()
  const bpm = tempo?.map ? Math.round(bpmAt(tempo, frame) * 10) / 10 : show?.bpm
  const sent = tempo?.map ? roundBpm(bpmAt(tempo, frame)) : show?.bpm   // kot ga pošlje engine (0,01); bpm je za prikaz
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
  const openTextRef = useRef('')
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
    openTextRef.current = has ? String(roundBpm(bpm)) : ''
    setText(openTextRef.current)
    closedRef.current = false
    setEditing(true)
  }
  const commit = () => {
    if (!valid || closedRef.current) return
    closedRef.current = true
    setEditing(false)
    if (text === openTextRef.current) return   // nič vpisanega: tempo se je medtem lahko premaknil (prehod v mapi)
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
    <div className={`tr-cell tr-bpm ${has ? '' : 'none'}`}>
      <div className="tr-bpm-head">
        <span className="tr-label" title="Time signature (beats per bar): ✎ Edit timeline › Tempo">BPM{has ? ` ${sig}` : ''}</span>
        {has && (() => {
          // LINK: this timeline's BPM drives Arena's tempo (pushed on load / change, beat
          // resynced at every bar line while playing). Arena at another tempo = amber, click to push.
          // Right after a change Arena still reports the old tempo until the next poll: no warning then.
          const linked = show?.linkTempo !== false
          const off = linked && !settling && arenaBpm != null && Math.abs(arenaBpm - (sent as number)) >= 0.01
          const r = (v: number) => Math.round(v * 10) / 10
          const click = (e: React.MouseEvent) => {
            if (performance.now() - lastClickRef.current < 600) return   // no double-click push + unlink
            lastClickRef.current = performance.now()
            if (e.altKey || !off) { onToggleLink(); return }             // Alt-click: (un)link in any state
            onPush(sent as number); settle()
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
      <div className="tr-bpm-row">
        {editing ? (
          <input
            ref={inputRef}
            className={`bpm-input mono ${valid ? '' : 'invalid'}`}
            value={text} inputMode="decimal" placeholder={'\u2014'}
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
            title={`BPM ${BPM_MIN}-${BPM_MAX}. Enter = set, Esc = cancel, ↑/↓ ±1, Shift+↑/↓ ±0.1, empty = no BPM`}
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
