import { LTC_LOCK_TITLE, LTC_OFF_TITLE, RELINK_WAITS_TITLE, unlinkSwitch } from '../../ltcLock'
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { frameStore, useFrame, useFrameEvery } from '../../frameStore'
import type { Show } from '../../../../shared/show'
import type { BreakEntry, RundownEntry } from '../../../../shared/concert'
import { songCount, songNumber } from '../../../../shared/concert'
import type { LaneStatusMap } from '../../laneStatus'
import type { Alarm, ArenaRecState } from '../../alarms'
import { framesToSmpte } from '../timeUtils'
import { barFrames, beatsToFrame, formatBarBeat, frameToBarBeat, frameToBeats, tempoOf, type Tempo } from '../../grid'
import {
  showModelOf, countdown, seconds, clockText, imminent, eventAtOrAfter, sectionAt, clipAtFrame, moveAt, moveTarget, runAt, inSpan,
  sampleAt, laneValue, moveText, markerCode, type ShowModel, type ShowEvent, type ShowLayer,
} from '../../showModel'
import { Radar } from './Radar'
import { SHOW_ONLY, useMedia, useShowSize } from './view'
import { ViewMenu } from '../ViewMenu'
import { FULLSCREEN_SUPPORTED, enterFullscreen, useFullscreen, useShowDevice } from '../../fullscreen'
import type { Awake } from '../../wakeLock'
import { MissingCues } from '../../missing'
import { nameWithoutNumber } from '../CardRow'
import { useBreakClock } from './ShowBand'

// Show view: what an operator needs at showtime, readable from two metres, on a tablet, a phone
// or the computer (VIEW › Show view). Where in the song you are (bar, section, time to end), what
// is on air on every layer and which parameters move right now, what comes next with a countdown
// in bars, and the alarms. Every button calls the same App handler as the full UI, so SHOW-mode
// guards apply (two taps for STOP, GO, ← and giving a parameter back while playing).
//
// F4b (osnutek show/TabletLandscape, TabletPortrait, Phone): pas 48 (SHOW, 01 / 04, stanje, zdravje,
// VIEW), glava 100 (NOW / NEXT | BAR in odsek | čas do konca), trak odsekov 48 (kratice, ko je ozek),
// LAYER · NOW 240 | radar 32 taktov | COMING 360, spodaj UNLINK 120, 24 px praznine, ← BACK ■ STOP
// ▶ PLAY GO (88 visoko). Pokončna tablica: iste vrstice ena pod drugo, radar z imeni layerjev v
// vrsticah, COMING 300. Telefon: UNLINK v pasu desno (stran od STOP), NOW / NEXT, BAR | čas, odsek z
// barvnim trakom, naslednji trije trenutki, spodaj ■ STOP | ▶ PLAY in ← BACK | GO (STOP nad BACK).
// Show size (Compact / Normal / Large) množi vse mere v show.css (--k). The playhead never re-renders
// the whole view: the radar draws from frameStore, the clock reads it per frame, lists ten times a second.

const api = (window as any).timeline

// Okno potrditve (kot STOP_CONFIRM_MS v App): trak na oboroženem gumbu odšteva
const CONFIRM_MS = 2500
const RADAR_BARS = 32   // kot Desktop (F4a)
const RADAR_SECS = 60   // brez BPM

interface Props {
  rundown: RundownEntry[]
  activeId: string
  show: Show
  playing: boolean
  fps: number
  offsetFrames: number
  endFrame: number
  tempo: Tempo | null
  clockLabel: string            // INT, LTC A, LTC B
  clockOk: boolean | null       // LTC arriving; null = internal clock
  resolumeConnected: boolean
  showMode: boolean
  stopArmed: boolean            // SHOW mode: first Stop press done
  goArmed: string | null        // SHOW mode: the entry a first GO press asked for
  manualArmed: boolean          // SHOW mode: first "give back" press done
  setupArmed: boolean           // SHOW mode while playing: first SETUP press done
  detached: boolean             // UNLINK pressed: the timeline let go of Arena (the emergency switch)
  ltcLed: boolean               // LTC vodi: PLAY in STOP zaklenjena
  ltcOff: boolean               // UNLINK, nato PLAY: notranja ura, LTC se ne upošteva
  relinkWaits: boolean          // odklopljen, signala LTC ni: RELINK ni na voljo
  onUnlink: (on: boolean) => void
  arenaRec: ArenaRecState
  alarms: Alarm[]
  manual: { id: string; name: string }[]
  awake: Awake                  // how the screen is held on (tablet / phone on the LAN link)
  laneStatus: LaneStatusMap     // lane ranges, for values in real units
  onPlay: () => void
  onStop: () => void
  onLocate: (frame: number) => void   // jumps (start, bar, markers)
  onSeek: (frame: number) => void     // scrubbing
  onGo: (direction: 1 | -1) => void
  onToggleArenaRec: () => void
  onReenable: (ids?: string[]) => void
  onSetup: () => void           // leave SHOW mode: the editor
}

type Layout = 'phone' | 'portrait' | 'landscape'

const buzz = () => { try { navigator.vibrate?.(8) } catch { /* not supported */ } }

const entryName = (e: RundownEntry | undefined | null) =>
  !e ? '\u2014' : e.type === 'show' ? (e.show.name || 'Untitled') : e.label || 'Break'

const clockOf = (src: string) => src === 'ltc-b' ? 'LTC B' : src === 'ltc-a' || src === 'ltc' ? 'LTC A' : 'INT'

/** "LTC A · 02:00:00:00" (INT od 00:00:00:00 brez ničesar), odmor "⏸ 20:00". */
function entryMeta(e: RundownEntry): string {
  if (e.type === 'break') return `⏸ ${e.duration}`
  const src = clockOf(e.show.clock.source), start = e.show.clock.offset || '00:00:00:00'
  return src === 'INT' && start === '00:00:00:00' ? 'INT' : `${src} · ${start}`
}

// Gumbi, ki delujejo, nikoli ne vzamejo fokusa: Enter je GO, presledek Play / Stop
const keep = { tabIndex: -1, onMouseDown: (e: React.MouseEvent) => e.preventDefault() }

export function ShowView(p: Props) {
  const wide = useMedia('(min-width: 700px) and (min-height: 560px)')
  const portrait = useMedia('(orientation: portrait)')
  const big = useMedia('(min-width: 1400px) and (min-height: 700px)')
  const huge = useMedia('(min-width: 1800px) and (min-height: 700px)')
  const layout: Layout = !wide ? 'phone' : portrait ? 'portrait' : 'landscape'
  const phone = layout === 'phone'
  const size = useShowSize()

  const idx = p.rundown.findIndex(e => e.id === p.activeId)
  const entry = p.rundown[idx]
  const prev = p.rundown[idx - 1] ?? null
  const next = p.rundown[idx + 1] ?? null
  const isBreak = entry?.type === 'break'
  // SHOW mode while playing: the playhead only moves with the clock and GO. Po UNLINK prost: PLAY gre od tam
  const locked = (p.showMode && p.playing) || p.ltcLed
  // No link to the engine: taps would go nowhere, so nothing pretends to work
  const off = !useEngineLink()

  // During a break: what GO opens with (the next timeline from its start)
  const nextShow = isBreak && next?.type === 'show' ? next.show : null
  const viewShow = nextShow ?? (isBreak ? null : p.show)
  const model = viewShow ? showModelOf(viewShow) : EMPTY_MODEL
  const tempo = nextShow ? tempoOf(nextShow) : p.tempo
  const fps = viewShow?.frameRate ?? p.fps
  const fixedFrame = isBreak ? 0 : undefined
  // Vrstice LAYER · NOW in radarja visoke po vsebini (iste teže, kot v Desktop)
  const weights = useLayerWeights(model, tempo, fps, fixedFrame)

  // Right column: COMING while it runs, the rundown when stopped; a tap on the other tab peeks
  // until Play / Stop
  const [peek, setPeek] = useState<'coming' | 'rundown' | null>(null)
  useEffect(() => setPeek(null), [p.playing])
  const side = huge ? 'coming' : peek ?? (p.playing || isBreak ? 'coming' : 'rundown')
  // As many as fit: rows that don't fit whole are hidden by the list itself; telefon: trije trenutki
  const events = phone ? 3 : big ? 12 : 9

  // A tablet or phone: full screen from a tap, Back stays here
  useShowDevice(SHOW_ONLY)

  // Phones scroll and zoom the page on drags and double taps: not on this one
  useEffect(() => {
    document.documentElement.classList.add('show-view')
    return () => document.documentElement.classList.remove('show-view')
  }, [])

  const rundownList = <RundownList rundown={p.rundown} idx={idx} />
  return (
    <div className={`sv sv-${layout} size-${size}${big ? ' big' : ''}${huge ? ' huge' : ''}${p.showMode ? ' show-mode' : ''}${off ? ' offline' : ''}${p.detached && !off ? ' unlinked' : ''}`}>
      <Band {...p} off={off} locked={locked} phone={phone} idx={idx} isBreak={isBreak} />
      {off && <div className="sv-offline">No connection to the app · reconnecting…</div>}
      {p.detached && !off && <div className="sv-unlinked" role="alert">
        <b>UNLINKED</b> Arena plays on its own · nothing is sent, timecode is ignored · PLAY goes on without it · {p.relinkWaits ? 'RELINK waits for LTC' : 'RELINK follows it again'}
      </div>}
      {phone
        ? <PhoneHead rundown={p.rundown} entry={entry} next={next} idx={idx} fps={p.fps} tempo={p.tempo} offsetFrames={p.offsetFrames}
            endFrame={p.endFrame} playing={p.playing && !off} detached={p.detached} />
        : <Head rundown={p.rundown} entry={entry} next={next} idx={idx} fps={p.fps} tempo={p.tempo} offsetFrames={p.offsetFrames}
            endFrame={p.endFrame} model={isBreak ? EMPTY_MODEL : model} playing={p.playing && !off} showMode={p.showMode} detached={p.detached} ltcOff={p.ltcOff} />}
      {phone
        ? <PhoneSection isBreak={isBreak} entry={entry} next={next} fps={p.fps} endFrame={p.endFrame} model={model} tempo={p.tempo}
            locked={locked} disabled={off} onSeek={p.onSeek} onLocate={p.onLocate} />
        : isBreak
          ? <BreakStrip entry={entry} nextName={entryName(next)} />
          : <SectionStrip fps={p.fps} endFrame={p.endFrame} model={model} tempo={p.tempo} locked={locked} disabled={off} desk
              onSeek={p.onSeek} onLocate={p.onLocate} />}
      {layout === 'landscape' && <LayerNow model={model} fps={fps} tempo={tempo} laneStatus={p.laneStatus} fixedFrame={fixedFrame}
        preview={isBreak} weights={weights} desk />}
      {!phone && <Radar model={model} tempo={tempo} fps={fps} bars={RADAR_BARS} secs={RADAR_SECS} weights={weights}
        labels={layout === 'portrait'} fixedFrame={fixedFrame} title={nextShow ? `GO OPENS WITH ${nextShow.name}` : undefined} />}
      <section className="sv-side" aria-label={side === 'coming' ? 'Coming' : 'Rundown'}>
        <div className="sv-tabs" role="tablist">
          <button role="tab" aria-selected={side === 'coming'} className={side === 'coming' ? 'on' : ''}
            onClick={() => setPeek('coming')}>{isBreak ? 'AFTER GO' : 'COMING'}</button>
          {!huge && <button role="tab" aria-selected={side === 'rundown'} className={side === 'rundown' ? 'on' : ''}
            onClick={() => setPeek('rundown')}>RUNDOWN</button>}
        </div>
        {side === 'coming'
          ? <Coming model={model} tempo={tempo} fps={fps} laneStatus={p.laneStatus} max={events} fixedFrame={fixedFrame} />
          : rundownList}
      </section>
      {huge && <section className="sv-rundown-col" aria-label="Rundown"><div className="sv-colhead">RUNDOWN</div>{rundownList}</section>}
      <Controls {...p} prev={prev} next={next} isBreak={isBreak} off={off} phone={phone} />
    </div>
  )
}

export const EMPTY_MODEL: ShowModel = { layers: [], events: [], sections: [] }

/** Whether the page reaches the engine (the app window over IPC always does). */
export function useEngineLink(): boolean {
  const [up, setUp] = useState(true)
  useEffect(() => api.onLink?.(setUp), [])
  return up
}

// ── Top band: status and alarms ─────────────────────────────────────────────

function Band(p: Props & { off: boolean; locked: boolean; phone: boolean; idx: number; isBreak: boolean }) {
  const recording = p.arenaRec.state !== 'idle'
  const full = useFullscreen()
  // Arena recording has its own button here; the band lists what needs attention
  const alarms = p.alarms.filter(a => a.level !== 'rec')
  const rec = (menu: boolean) => (
    <RecButton rec={p.arenaRec} fps={p.fps} stopArmed={p.stopArmed && recording} menu={menu}
      disabled={p.off || (p.locked && !recording)} onToggle={() => { buzz(); p.onToggleArenaRec() }} />
  )
  const count = p.isBreak ? 'BREAK' : `${songNumber(p.rundown, p.idx)} / ${String(songCount(p.rundown)).padStart(2, '0')}`
  // LTC: "LTC A · OK" / "LTC A · NO SIGNAL"; notranja ura samo "INT"
  // (telefon brez signala samo "LTC A" z rdečo piko: NO LTC je v vrstici alarmov pod pasom)
  const clockState = p.ltcOff ? `${p.clockLabel} · OFF` : p.clockOk === null ? p.clockLabel : `${p.clockLabel}${p.clockOk ? ' · OK' : p.phone ? '' : ' · NO SIGNAL'}`
  // Zdravje: stalno mesto (nič ne premakne pasu); brez alarmov "All OK". Telefon: svoja vrstica pod
  // pasom (samo, ko je kaj), skupaj z REC, da pas ostane ena vrstica z UNLINK in VIEW
  const alarmsEl = (
    <div className="sv-alarms" role="alert">
      {!alarms.length && !p.phone && <span className="sv-allok">All OK</span>}
      {alarms.map(a => a.id === 'manual' ? (
        <span key={a.id} className="sv-alarm manual" title={`${a.detail}: moved in Resolume, so their automation is paused`}>
          <b>{a.title}</b>
          {p.manual.slice(0, 2).map(m => (
            <button key={m.id} className="sv-giveback" disabled={p.off} title={`Give ${m.name} back to the timeline`}
              {...keep} onClick={() => { buzz(); p.onReenable([m.id]) }}>{p.manualArmed ? `AGAIN · ${m.name.split(' › ').pop()} ↺` : `${m.name.split(' › ').pop()} ↺`}</button>
          ))}
          {p.manual.length > 2 && <button className="sv-giveback" disabled={p.off} {...keep} onClick={() => { buzz(); p.onReenable() }}>
            {p.manualArmed ? `AGAIN · ALL ${p.manual.length} ↺` : `ALL ${p.manual.length} ↺`}</button>}
        </span>
      ) : (
        <span key={a.id} className={`sv-alarm ${a.level} ${a.id}`} title={a.detail}>{a.level === 'danger' && <i />}<b>{a.title}</b></span>
      ))}
    </div>
  )
  const header = (
    <header className="sv-band">
      {p.showMode && <span className="sv-show-chip">SHOW</span>}
      {!p.phone && <span className="sv-band-count mono">{count}</span>}
      <span className="sv-band-fill" />
      <span className={`sv-dot engine ${p.off ? 'bad' : 'ok'}`}>{p.off ? 'No link' : 'Engine'}</span>
      {/* Without the link, Resolume's state is unknown here */}
      <span className={`sv-dot arena ${p.off ? 'unknown' : p.resolumeConnected ? 'ok' : 'bad'}`}>Arena</span>
      <span className={`sv-dot clock ${p.ltcOff || p.clockOk === null ? 'plain' : p.clockOk ? 'ok' : 'bad'}`}>{clockState}</span>
      {p.awake === 'lock' && <span className="sv-dot ok sv-awake" title="The screen stays on while this page is open">Awake</span>}
      {p.awake === 'video' && <span className="sv-dot unknown sv-awake"
        title="The screen is kept on by a hidden video, which not every browser honours: set the tablet's screen timeout to its longest, or open the show view over USB (localhost)">Awake?</span>}
      {!p.phone && <span className="sv-band-sep" />}
      {!p.phone && alarmsEl}
      {/* Only a tap away from going full screen: after a reload, or when Android took it away
          (telefon: VIEW › Full screen ali tap na pogled, v pasu ni prostora) */}
      {SHOW_ONLY && FULLSCREEN_SUPPORTED && !full && (
        <button className="sv-setup sv-fs" onClick={() => enterFullscreen()} title="Hide the browser and the status bar">⛶ FULL SCREEN</button>
      )}
      {/* Arena recording out in the band only while it is armed or runs (its state and its stop) */}
      {!p.phone && (p.arenaRec.armed || recording) && rec(false)}
      {/* Telefon: UNLINK v pasu desno, daleč od STOP (S05); 16 px do VIEW */}
      {p.phone && <UnlinkButton detached={p.detached} ltcOff={p.ltcOff} relinkWaits={p.relinkWaits} playing={p.playing} off={p.off} onUnlink={p.onUnlink} />}
      {/* This device only: show size, full screen; and at the bottom what is rarely used and must
          not be hit by accident: leaving SHOW mode, recording in Arena (S13) */}
      <ViewMenu showMode={p.showMode} playing={p.playing} className="sv-setup sv-view" label={p.phone ? 'VIEW' : <>VIEW <small>▾</small></>} band>
        {/* A tablet or phone has only this view: no editor to go to */}
        {!SHOW_ONLY && (
          <button className={`dropdown-item sv-menu-act${p.setupArmed ? ' armed' : ''}`} disabled={p.off} onClick={() => { buzz(); p.onSetup() }}
            title="Leave SHOW mode: the editor (timeline, lanes, clips). SHOW comes back here (Show view: Tablet).">
            {p.setupArmed ? 'AGAIN · → SETUP' : 'SETUP · the editor'}</button>
        )}
        {!(p.arenaRec.armed || recording) && rec(true)}
      </ViewMenu>
    </header>
  )
  if (!p.phone) return header
  return (
    <>
      {header}
      {(alarms.length > 0 || p.arenaRec.armed || recording) && <div className="sv-ph-alarms">
        {alarms.length > 0 && alarmsEl}
        {(p.arenaRec.armed || recording) && rec(false)}
      </div>}
    </>
  )
}

function RecButton({ rec, fps, stopArmed, disabled, menu, onToggle }: {
  rec: ArenaRecState; fps: number; stopArmed: boolean; disabled: boolean; menu: boolean; onToggle: () => void
}) {
  const frame = useFrameEvery(250)
  // V meniju (S13): oborožitev snemanja v Areni zahteva drugi tap (težak disk med showom)
  const [armFirst, setArmFirst] = useState(false)
  useEffect(() => {
    if (!armFirst) return
    const t = window.setTimeout(() => setArmFirst(false), CONFIRM_MS)
    return () => clearTimeout(t)
  }, [armFirst])
  const idle = rec.state === 'idle' && !rec.armed
  // "ARENA" drops out on a phone (sv-long), the rest must fit beside the status dots
  const label = stopArmed ? 'AGAIN · STOP REC'
    : armFirst ? 'AGAIN · ARM REC ARENA'
    : rec.state === 'recording' ? `REC ${clockText(frame, fps)} · STOP`
    : rec.state === 'starting' ? 'STARTING…'
    : rec.armed ? 'REC ARMED' : <>REC<span className="sv-long"> ARENA</span></>
  return (
    <button className={`${menu ? 'dropdown-item sv-menu-act ' : ''}sv-rec ${rec.armed ? 'armed' : ''} ${rec.state !== 'idle' ? 'recording' : ''} ${stopArmed || armFirst ? 'stop-armed' : ''}`}
      disabled={disabled} {...keep}
      onClick={() => {
        if (menu && idle && !armFirst) { buzz(); setArmFirst(true); return }
        setArmFirst(false); onToggle()
      }}
      title={rec.error ?? (rec.armed ? 'The next Play records from the timeline start until its end' : 'Record the output in Arena (two taps)')}>
      <span className="sv-rec-dot">●</span>{label}
    </button>
  )
}

function UnlinkButton({ detached, ltcOff, relinkWaits, playing, off, onUnlink }: { detached: boolean; ltcOff: boolean; relinkWaits: boolean; playing: boolean; off: boolean; onUnlink: (on: boolean) => void }) {
  // The emergency switch: one tap lets go (nothing changes on the output), one tap relinks
  const { relink, waits } = unlinkSwitch({ detached, ltcOff, relinkWaits, playing })
  return (
    <button className={`sv-btn unlink${relink ? ' on' : ''}`} disabled={off || waits} {...keep}
      onClick={() => { buzz(); onUnlink(!relink) }}
      aria-label={relink ? 'Relink the timeline to its clock' : 'Unlink: the timeline stops, Arena keeps playing'}
      title={waits ? RELINK_WAITS_TITLE : detached ? 'Unlinked: Arena plays on its own. RELINK puts the timeline back on its clock; PLAY runs it without timecode; GO works as usual'
        : relink ? LTC_OFF_TITLE : 'UNLINK (emergency, e.g. timecode gone wrong): this timeline lets go of Arena. Clips in Arena play on, nothing more is sent, timecode is ignored'}>
      <span className="sv-lb">{relink ? 'RELINK' : 'UNLINK'}</span>
      {waits && <span className="sv-sub">NO LTC</span>}
    </button>
  )
}

// ── Head: song, position, time to end ───────────────────────────────────────

function SongName({ rundown, idx, entry }: { rundown: RundownEntry[]; idx: number; entry: RundownEntry | undefined }) {
  if (!entry) return <span className="sv-song">{'\u2014'}</span>
  const num = songNumber(rundown, idx)
  return (
    <span className="sv-song" title={entryName(entry)}>
      {entry.type === 'show' && <span className="sv-song-num mono">{num}</span>}
      {entry.type === 'show' ? nameWithoutNumber(entry, num) : entryName(entry)}
    </span>
  )
}

function NextName({ rundown, idx, next }: { rundown: RundownEntry[]; idx: number; next: RundownEntry | null }) {
  if (!next) return <span className="sv-next-name none">End of rundown</span>
  const num = songNumber(rundown, idx + 1)
  return <span className="sv-next-name" title={entryName(next)}>{next.type === 'show' ? `${num} ${nameWithoutNumber(next, num)}` : entryName(next)}</span>
}

function Head({ rundown, entry, next, idx, fps, tempo, offsetFrames, endFrame, model, playing, showMode, detached, ltcOff }: {
  rundown: RundownEntry[]; entry: RundownEntry | undefined; next: RundownEntry | null; idx: number; fps: number; tempo: Tempo | null
  offsetFrames: number; endFrame: number; model: ShowModel; playing: boolean; showMode: boolean; detached: boolean; ltcOff: boolean
}) {
  const isBreak = entry?.type === 'break'
  const src = entry?.type === 'show' ? entry.show.clock.source : 'internal'
  const ltc = clockOf(src) === 'INT' ? null : clockOf(src)
  const start = entry?.type === 'show' ? entry.show.clock.offset || '00:00:00:00' : ''
  return (
    <section className="sv-head">
      <div className="sv-songs">
        <div className="sv-song-row">
          {/* Mint only while it is on air, as on the editor's rundown cards */}
          <span className={`sv-chip now${playing && !isBreak ? ' live' : ''}`}>NOW</span>
          <SongName rundown={rundown} idx={idx} entry={entry} />
        </div>
        <div className="sv-next-row">
          <span className="sv-chip next">NEXT</span>
          <NextName rundown={rundown} idx={idx} next={next} />
          {next && <span className="sv-next-meta mono">{entryMeta(next)}</span>}
        </div>
      </div>
      {isBreak ? (
        <div className="sv-pos break">
          <div className="sv-bar">BREAK</div>
          <div className="sv-sect dim">GO starts <b>{entryName(next)}</b></div>
        </div>
      ) : (
        <Position fps={fps} tempo={tempo} offsetFrames={offsetFrames} model={model} playing={playing} detached={detached}
          waits={ltcOff ? 'LTC OFF · INTERNAL CLOCK' : !playing && showMode && !detached && ltc ? `◷ WAITS FOR ${ltc} · ${start}` : null} />
      )}
      {isBreak
        ? <BreakTime entry={entry as BreakEntry} fps={fps} />
        : <TimeToEnd fps={fps} endFrame={endFrame} playing={playing} detached={detached} />}
    </section>
  )
}

/** BAR x.y (mint while playing) with the TC, the section in its colour and the next one with its countdown. */
function Position({ fps, tempo, offsetFrames, model, playing, detached, waits }: {
  fps: number; tempo: Tempo | null; offsetFrames: number; model: ShowModel; playing: boolean; detached: boolean; waits: string | null
}) {
  const frame = useFrame()
  const tc = framesToSmpte(frame + offsetFrames, fps)
  return (
    <div className="sv-pos">
      {/* An LTC timeline in SHOW mode doesn't stop: it waits for its timecode */}
      {waits && <div className="sv-wait mono">{waits}</div>}
      <div className="sv-pos-row">
        <span className={`sv-bar mono${playing ? ' running' : ''}${tempo ? '' : ' tc'}`}>{tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : tc}</span>
        {tempo && <span className="sv-tc mono">{tc}</span>}
      </div>
      {detached ? <div className="sv-sect held">HELD · NOTHING SENT</div> : <SectionLine model={model} frame={frame} tempo={tempo} fps={fps} />}
    </div>
  )
}

/** "◆ VERSE 2 · CHORUS 2 in 25 BARS": the section at the playhead and the next one. */
function SectionLine({ model, frame, tempo, fps }: { model: ShowModel; frame: number; tempo: Tempo | null; fps: number }) {
  const cur = sectionAt(model.sections, frame)
  const nextSec = model.sections.find(s => s.start > frame)
  if (!model.sections.length) return <div className="sv-sect dim">No sections</div>
  return (
    <div className="sv-sect">
      {cur ? <b style={{ color: cur.marker.color }}>◆ {cur.marker.name || 'Marker'}</b> : <span className="sv-sect-next">Start</span>}
      {nextSec
        ? <span className="sv-sect-next"> · {nextSec.marker.name || 'Marker'} in <b className="mono">{countdown(nextSec.start - frame, tempo, fps, frame)}</b></span>
        : <span className="sv-sect-next"> · last section</span>}
    </div>
  )
}

function TimeToEnd({ fps, endFrame, playing, detached }: { fps: number; endFrame: number; playing: boolean; detached: boolean }) {
  const frame = useFrame()
  const remaining = Math.max(0, endFrame - frame)
  const rs = remaining / fps
  // Warning colours only while it runs: a short timeline that is stopped is no emergency
  const cls = endFrame === 0 ? 'idle' : detached ? 'held' : !playing ? '' : rs <= 10 ? 'danger' : rs <= 30 ? 'warn' : ''
  return (
    <div className={`sv-remain ${cls}`} title="Time until the end of the last clip or audio">
      <div className="sv-remain-big mono">{endFrame === 0 ? '\u2014' : remaining === 0 ? 'END' : `\u2212${clockText(remaining, fps, true)}`}</div>
      <div className="sv-remain-meta">
        <div className="sv-prog"><i style={{ width: `${endFrame > 0 ? Math.min(100, frame / endFrame * 100) : 0}%` }} /></div>
        <small>{detached ? 'HELD' : endFrame === 0 ? 'EMPTY TIMELINE' : remaining === 0 ? 'TIMELINE END' : 'TO END'}</small>
      </div>
    </div>
  )
}

// Odmor (kot Desktop F4a): koliko že traja od izbire, od načrtovane dolžine; po njej rdeče "+1:23 OVER 20:00"
function BreakTime({ entry, fps }: { entry: BreakEntry; fps: number }) {
  const b = useBreakClock(entry.id, entry.duration, fps)
  return (
    <div className={`sv-remain break ${b.cls}`} title="Time since the break was selected, of its planned length">
      <div className="sv-remain-big mono">{b.text}</div>
      <div className="sv-remain-meta">
        <div className="sv-prog"><i style={{ width: `${b.pct}%` }} /></div>
        <small>{b.cap}</small>
      </div>
    </div>
  )
}

// ── Phone: NOW / NEXT, BAR | time to end, the section ──────────────────────

function PhoneHead({ rundown, entry, next, idx, fps, tempo, offsetFrames, endFrame, playing, detached }: {
  rundown: RundownEntry[]; entry: RundownEntry | undefined; next: RundownEntry | null; idx: number; fps: number; tempo: Tempo | null
  offsetFrames: number; endFrame: number; playing: boolean; detached: boolean
}) {
  const isBreak = entry?.type === 'break'
  return (
    <>
      <section className="sv-ph-now">
        <div className="sv-song-row">
          <span className={`sv-chip now${playing && !isBreak ? ' live' : ''}`}>NOW</span>
          <span className="sv-band-count mono">{isBreak ? 'BREAK' : `${songNumber(rundown, idx)} / ${String(songCount(rundown)).padStart(2, '0')}`}</span>
        </div>
        <SongName rundown={rundown} idx={idx} entry={entry} />
        <div className="sv-next-row">
          <span className="sv-chip next">NEXT</span>
          <NextName rundown={rundown} idx={idx} next={next} />
        </div>
      </section>
      {isBreak
        ? <section className="sv-ph-pos">
            <div className="sv-ph-bar"><span className="sv-bar">BREAK</span><span className="sv-tc">GO starts the next timeline</span></div>
            <BreakTime entry={entry as BreakEntry} fps={fps} />
          </section>
        : <PhonePos fps={fps} tempo={tempo} offsetFrames={offsetFrames} endFrame={endFrame} playing={playing} detached={detached} />}
    </>
  )
}

function PhonePos({ fps, tempo, offsetFrames, endFrame, playing, detached }: {
  fps: number; tempo: Tempo | null; offsetFrames: number; endFrame: number; playing: boolean; detached: boolean
}) {
  const frame = useFrame()
  const tc = framesToSmpte(frame + offsetFrames, fps)
  return (
    <section className="sv-ph-pos">
      <div className="sv-ph-bar">
        <span className={`sv-bar mono${playing ? ' running' : ''}${tempo ? '' : ' tc'}`}>{tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : tc}</span>
        <span className="sv-tc mono">{detached ? 'HELD · NOTHING SENT' : tempo ? tc : ''}</span>
      </div>
      <TimeToEnd fps={fps} endFrame={endFrame} playing={playing} detached={detached} />
    </section>
  )
}

/** Telefon: odsek ob playheadu 22 px, naslednji z odštevanjem, pod njima barvni trak celega timelinea
 *  (samo barve; ko ni zaklenjen, z vlečenjem in skoki). Med odmorom njegove opombe. */
function PhoneSection({ isBreak, entry, next, fps, endFrame, model, tempo, locked, disabled, onSeek, onLocate }: {
  isBreak: boolean; entry: RundownEntry | undefined; next: RundownEntry | null; fps: number; endFrame: number; model: ShowModel
  tempo: Tempo | null; locked: boolean; disabled: boolean; onSeek: (frame: number) => void; onLocate: (frame: number) => void
}) {
  if (isBreak) return <BreakStrip entry={entry} nextName={entryName(next)} />
  return (
    <section className="sv-ph-sec">
      <PhoneSectionLine model={model} tempo={tempo} fps={fps} />
      <SectionStrip fps={fps} endFrame={endFrame} model={model} tempo={tempo} locked={locked} disabled={disabled} mini
        onSeek={onSeek} onLocate={onLocate} />
    </section>
  )
}

function PhoneSectionLine({ model, tempo, fps }: { model: ShowModel; tempo: Tempo | null; fps: number }) {
  const frame = useFrame()
  const cur = sectionAt(model.sections, frame)
  const nextSec = model.sections.find(s => s.start > frame)
  return (
    <div className="sv-ph-secline">
      <span className="sv-ph-cur" style={cur ? { color: cur.marker.color } : undefined}>
        {cur ? `◆ ${cur.marker.name || 'Marker'}` : model.sections.length ? 'Start' : 'No sections'}</span>
      {nextSec && <span className="sv-ph-next">{nextSec.marker.name || 'Marker'} in <b className="mono">{countdown(nextSec.start - frame, tempo, fps, frame)}</b></span>}
    </div>
  )
}

// ── Section strip: the whole timeline, its sections, scrub and jumps ────────

// Drag anywhere on the strip to move the playhead; section starts catch the finger within a few px
const SCRUB_SEND_MS = 50
const MARKER_CATCH_PX = 10

/** The whole timeline with its sections: scrub, ⏮ -BAR / +BAR ◆▸ (also the Desktop SHOW style). */
export function SectionStrip({ fps, endFrame, model, tempo, locked, disabled, desk = false, mini = false, onSeek, onLocate }: {
  fps: number; endFrame: number; model: ShowModel; tempo: Tempo | null; locked: boolean; disabled: boolean
  desk?: boolean   // Desktop SHOW (F4a): vsi odseki berljivi (kratica, ko je ozek), začetni čas, odigrani zatemnjeni
  mini?: boolean   // telefon (F4b): samo barve odsekov; zaklenjen brez celic skokov, sicer skoki v vrstici pod njim
  onSeek: (frame: number) => void; onLocate: (frame: number) => void
}) {
  const frame = useFrame()
  const [drag, setDrag] = useState<number | null>(null)
  const barRef = useRef<HTMLDivElement>(null)
  // Desk: širina traku v px (ime ali kratica odseka po prostoru)
  const [stripW, setStripW] = useState(0)
  useEffect(() => {
    if (!desk || !barRef.current) return
    const el = barRef.current
    const ro = new ResizeObserver(() => setStripW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [desk])
  const spanRef = useRef(0)
  const sendRef = useRef({ last: 0, timer: 0 as any, pending: -1 })
  useEffect(() => () => clearTimeout(sendRef.current.timer), [])
  // The timeline's content (a minute when empty); frozen while dragging
  const span = drag != null ? spanRef.current : endFrame > 0 ? Math.max(endFrame, frame, fps) : Math.max(frame, fps * 60)
  const starts = model.sections.map(s => s.start)

  const frameAt = (clientX: number) => {
    const r = barRef.current!.getBoundingClientRect()
    const x = Math.min(r.width, Math.max(0, clientX - r.left))
    for (const f of starts) if (Math.abs(f / spanRef.current * r.width - x) <= MARKER_CATCH_PX) return f
    return Math.round(x / r.width * spanRef.current)
  }
  const send = (f: number, now = false) => {
    const s = sendRef.current
    s.pending = f
    clearTimeout(s.timer)
    const wait = SCRUB_SEND_MS - (performance.now() - s.last)
    const go = () => { s.last = performance.now(); onSeek(s.pending) }
    if (now || wait <= 0) go()
    else s.timer = setTimeout(go, wait)
  }
  // Step: to the previous / next bar line with a BPM (as in a DAW), else 5 seconds
  const step = (f: number, dir: 1 | -1) => {
    if (!tempo) return f + dir * 5 * fps
    const bars = frameToBeats(f, tempo) / tempo.beatsPerBar
    const to = dir > 0 ? Math.floor(bars + 1e-6) + 1 : Math.ceil(bars - 1e-6) - 1
    return Math.round(beatsToFrame(to * tempo.beatsPerBar, tempo))
  }
  // Jumps stay on the timeline: +BAR at the end goes no further than its end
  const jump = (to: (f: number) => number | undefined) => {
    const f = to(frameStore.get())
    if (f != null) { buzz(); onLocate(Math.max(0, endFrame > 0 ? Math.min(f, endFrame) : f)) }
  }
  const stepLabel = tempo ? 'BAR' : '5 s'
  const noJump = locked || disabled
  const shown = drag ?? frame
  const pct = (f: number) => `${Math.min(100, Math.max(0, f / span * 100))}%`
  const caught = drag != null ? model.sections.find(s => s.start === drag) : undefined

  return (
    <section className={`sv-strip ${locked ? 'locked' : ''} ${drag != null ? 'dragging' : ''}${desk ? ' desk' : ''}${mini ? ' ph-mini' : ''}`}>
      {!(mini && locked) && <div className="sv-jumps left">
        {locked
          // SHOW mode while playing: the jumps and the strip are locked, said where the jumps are
          ? <div className="sv-lockcell" title="SHOW mode: the playhead moves only with the clock and GO">
            {desk && <svg aria-hidden="true" width="12" height="14" viewBox="0 0 12 14" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="1" y="6" width="10" height="7" /><path d="M3.5 6V4a2.5 2.5 0 0 1 5 0v2" /></svg>}
            <span className="sv-lock-word">LOCKED</span></div>
          : <>
            <button {...keep} disabled={noJump} onClick={() => jump(() => 0)} aria-label="To the start">⏮</button>
            <button {...keep} disabled={noJump} onClick={() => jump(f => step(f, -1))}>{'\u2212'}{stepLabel}</button>
          </>}
      </div>}
      <div className="sv-secs" ref={barRef}
        onPointerDown={e => {
          if (locked || disabled) return
          try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* pointer already gone */ }
          spanRef.current = span
          const f = frameAt(e.clientX)
          setDrag(f); send(f)
        }}
        onPointerMove={e => {
          if (drag == null) return
          const f = frameAt(e.clientX)
          if (f !== drag) { setDrag(f); send(f) }
        }}
        onPointerUp={e => { if (drag == null) return; send(frameAt(e.clientX), true); setDrag(null) }}
        // Taken away (a system gesture): the playhead stays where the last sent position put it
        onPointerCancel={() => { clearTimeout(sendRef.current.timer); setDrag(null) }}
      >
        {!desk && !mini && <div className="sv-secs-fill" style={{ width: pct(shown) }} />}
        {model.sections.map(s => {
          const end = Math.min(s.end, span)
          if (s.start >= span) return null
          const cur = shown >= s.start && shown < s.end
          const played = !cur && end <= shown
          const name = s.marker.name || 'Marker'
          // Desk: celo ime, ko gre (≈ 7.4 px na znak pri 13 px), sicer stalna kratica; pod 28 px samo barva
          const wpx = stripW * (end - s.start) / span
          const label = !desk ? null : wpx < 28 ? '' : name.length * 7.4 + 14 <= wpx ? name : markerCode(name)
          return (
            <div key={s.marker.id} className={`sv-sec${cur ? ' cur' : ''}${(desk || mini) && played ? ' played' : ''}`}
              title={desk ? `${name} · ${clockText(s.start, fps)}` : undefined}
              style={{ left: pct(s.start), width: pct(end - s.start), borderLeftColor: s.marker.color, ['--sec' as any]: s.marker.color }}>
              {mini ? null : desk
                ? <span className="sv-sec-desk">{label && <b>{label}</b>}{label && wpx >= 40 && <i className="mono">{clockText(s.start, fps)}</i>}</span>
                : <SectionName name={name} />}
            </div>
          )
        })}
        {endFrame > 0 && endFrame < span && <div className="sv-secs-end" style={{ left: pct(endFrame) }} />}
        <div className="sv-secs-head" style={{ left: pct(shown) }} />
        {drag != null && <div className="sv-secs-target mono">{caught ? `◆ ${caught.marker.name || 'Marker'} ` : ''}{clockText(drag, fps)}</div>}
      </div>
      {!((desk || mini) && locked) && <div className="sv-jumps right">
        <button {...keep} disabled={noJump} onClick={() => jump(f => step(f, 1))}>+{stepLabel}</button>
        {/* Always there (disabled without a section ahead), so the row doesn't change between timelines */}
        <button {...keep} disabled={noJump || !starts.some(s => s > frame)} onClick={() => jump(f => starts.find(s => s > f))} aria-label="Next section">◆▸</button>
      </div>}
    </section>
  )
}

// During a break the strip carries its notes (what to do before the next song)
export function BreakStrip({ entry, nextName }: { entry: RundownEntry | undefined; nextName: string }) {
  // One line in the strip: the note's lines with a dot between them
  const notes = entry?.type === 'break' ? entry.notes.trim().split(/\s*\n+\s*/).join(' · ') : ''
  // Desk (F4a): oznaka BREAK NOTES in ime naslednje pesmi
  return (
    <section className="sv-strip break desk">
      <span className="sv-break-tag">BREAK NOTES</span>
      <div className={`sv-break-note${notes ? '' : ' none'}`} title={notes || undefined}>
        {notes || <>No notes for this break · GO starts <b>{nextName}</b> from its beginning</>}</div>
    </section>
  )
}

// ── LAYER · NOW: per layer, the clip on air and what moves now ─────────────

function useShownFrame(fixedFrame: number | undefined) {
  const frame = useFrameEvery(100)
  return fixedFrame ?? frame
}

/** Per layer: the clip on air and what moves now (also the Desktop SHOW style). */
export function LayerNow({ model, fps, tempo, laneStatus, fixedFrame, preview, weights, desk = false }: {
  model: ShowModel; fps: number; tempo: Tempo | null; laneStatus: LaneStatusMap; fixedFrame?: number; preview: boolean
  weights?: number[]   // višine vrstic po vsebini (iste kot vrstice radarja ob njem)
  desk?: boolean       // Desktop SHOW (F4a): napredek clipa, "next: ▶ clip in 25 BARS"
}) {
  const frame = useShownFrame(fixedFrame)
  // During a break: what the next timeline opens with (blue, not on air)
  return (
    <section className={`sv-layers${preview ? ' preview' : ''}`} aria-label="Layers now">
      <div className="sv-colhead">{preview ? 'LAYER · AT GO' : 'LAYER · NOW'}</div>
      {model.layers.length ? model.layers.map((L, i) => (
        <LayerCell key={L.id} layer={L} frame={frame} fps={fps} tempo={tempo} laneStatus={laneStatus} desk={desk}
          grow={weights?.[i]} />
      )) : <div className="sv-cell empty">Nothing plays on this timeline</div>}
    </section>
  )
}

/** Okno radarja v sličicah (32 taktov pri začetnem tempu, brez BPM 60 s), kot ga riše Radar. */
export const radarSpan = (tempo: Tempo | null, fps: number) =>
  tempo ? RADAR_BARS * barFrames(tempo.bpm, fps, tempo.beatsPerBar) : RADAR_SECS * fps

/** Teža vrstice layerja (radar in LAYER · NOW, F6 N9): po tem, kar je v etru in kar pride v oknu
 *  radarja, ne po vsej pesmi. Layer brez ničesar v naslednjih 32 taktih je nizek (ime in ena
 *  vrstica), clip v etru dobi največ, vsak parameter, ki se v oknu premika, še nekaj. */
function layerWeight(L: ShowLayer, f: number, span: number): number {
  const end = f + span
  const onAir = L.clips.some(c => c.start <= f && f < c.end)
  const clipSoon = !onAir && L.clips.some(c => c.start > f && c.start <= end)
  const lanes = L.lanes.filter(l => l.moves.some(m => m.from <= end && m.to >= f)).length
  if (!onAir && !clipSoon && !lanes) return 0.5
  return 1 + (onAir ? 2 : clipSoon ? 1 : 0) + 0.8 * Math.min(lanes, 3)
}

/** Teže vrstic, ki sledijo playheadu: preračun največ dvakrat na sekundo, render samo ob spremembi. */
export function useLayerWeights(model: ShowModel, tempo: Tempo | null, fps: number, fixedFrame?: number): number[] {
  const span = radarSpan(tempo, fps)
  const calc = (f: number) => model.layers.map(L => layerWeight(L, f, span)).join(',')
  const [key, setKey] = useState(() => calc(fixedFrame ?? frameStore.get()))
  useEffect(() => {
    const upd = () => { const k = calc(fixedFrame ?? frameStore.get()); setKey(prev => prev === k ? prev : k) }
    upd()
    if (fixedFrame !== undefined) return
    let t = 0
    const unsub = frameStore.subscribe(() => { if (!t) t = window.setTimeout(() => { t = 0; upd() }, 500) })
    return () => { unsub(); clearTimeout(t) }
  }, [model, span, fixedFrame])
  return useMemo(() => key ? key.split(',').map(Number) : [], [key])
}

function LayerCell({ layer, frame, fps, tempo, laneStatus, desk, grow }: {
  layer: ShowLayer; frame: number; fps: number; tempo: Tempo | null; laneStatus: LaneStatusMap; desk: boolean; grow?: number
}) {
  const clip = clipAtFrame(layer, frame)
  const missing = useContext(MissingCues)
  const gone = !!clip && missing.has(clip.id)
  const moving = layer.lanes.flatMap(lane => { const m = moveAt(lane, frame); return m ? [{ lane, m }] : [] })
  const strobing = layer.lanes.flatMap(lane => { const r = runAt(lane, frame); return r ? [{ lane, r }] : [] })
  // Nothing moving: the layer's next move, so a quiet layer still says what it waits for
  const upcoming = moving.length || strobing.length ? null : layer.lanes
    .flatMap(lane => lane.moves.filter(m => m.from > frame).slice(0, 1).map(m => ({ lane, m })))
    .sort((a, b) => a.m.from - b.m.from)[0]
  // Desk: tih layer pove, kaj ga čaka (naslednji clip ali gib), ali da v pesmi ni ničesar več
  const nextClip = desk && !clip ? layer.clips.find(c => c.start > frame) : undefined
  // Za oknom radarja (F6, N9) ni odštevanja v taktih ("in 262 BARS"), samo ura: "at 8:12"
  const span = radarSpan(tempo, fps)
  const when = (d: number) => d <= span ? `in ${countdown(d, tempo, fps, frame)}` : `in ${clockText(d, fps)}`
  const quiet = !desk ? null
    : nextClip && (!upcoming || nextClip.start <= upcoming.m.from) ? `next: ▶ ${nextClip.name} ${when(nextClip.start - frame)}`
    : upcoming ? `next: ${upcoming.lane.name} ${when(upcoming.m.from - frame)}`
    : !clip && !moving.length && !strobing.length ? 'nothing more in this song' : null
  return (
    <div className="sv-cell" style={{ ['--c' as any]: layer.color ?? 'var(--bg-splitter)', ...(grow ? { flexGrow: grow } : {}) }}>
      <div className="sv-cell-name"><span className="mono">{layer.tag}</span> {layer.name}</div>
      {layer.clips.length > 0 && (clip || !desk) && <div className={`sv-cell-clip${clip ? '' : ' none'}${gone ? ' gone' : ''}`}>
        {/* The tag first: the name is the part that gives way to an ellipsis */}
        {clip ? <>{gone ? <b className="sv-gone">EMPTY SLOT</b> : '▶ '}{clip.name}</> : 'no clip'}</div>}
      {desk && clip && <div className="sv-cell-prog">
        <span className="sv-prog"><i style={{ width: `${clip.end === Infinity ? 0 : Math.min(100, (frame - clip.start) / Math.max(1, clip.end - clip.start) * 100)}%` }} /></span>
        <span className="mono">{clip.end === Infinity ? 'until next' : `${clockText(clip.end - frame, fps, true)} left`}</span>
      </div>}
      {moving.map(({ lane, m }) => {
        const now = sampleAt(lane, frame)
        const v = inSpan(lane, now?.value ?? 0)   // the bar spans what the lane uses
        return (
          <div key={lane.lane.id} className="sv-mv">
            <span className="sv-mv-name">{lane.name}</span>
            <span className="sv-mv-bar"><i style={{ width: `${v * 100}%` }} /></span>
            <span className="sv-mv-val mono">{now ? laneValue(lane, laneStatus, now.value, now.option) : '\u2014'} → {laneValue(lane, laneStatus, moveTarget(m, frame))}</span>
          </div>
        )
      })}
      {strobing.map(({ lane, r }) => {
        const now = sampleAt(lane, frame)
        return (
          <div key={lane.lane.id} className="sv-mv">
            <span className="sv-mv-name">{lane.name}</span>
            <span className="sv-mv-bar"><i style={{ width: `${inSpan(lane, now?.value ?? 0) * 100}%` }} /></span>
            <span className="sv-mv-val mono">×{r.last - r.first + 1} steps · {now ? laneValue(lane, laneStatus, now.value, now.option) : '\u2014'}</span>
          </div>
        )
      })}
      {!desk && upcoming && <div className="sv-cell-quiet">{upcoming.lane.name} in {countdown(upcoming.m.from - frame, tempo, fps, frame)}</div>}
      {quiet && <div className="sv-cell-quiet">{quiet}</div>}
    </div>
  )
}

// ── COMING: the next events, grouped by time, with a countdown ──────────────

/** The next events, grouped by time, with a countdown (also the editor's COMING column in SHOW mode). */
export function Coming({ model, tempo, fps, laneStatus, max, fixedFrame }: {
  model: ShowModel; tempo: Tempo | null; fps: number; laneStatus: LaneStatusMap; max: number; fixedFrame?: number
}) {
  const frame = useShownFrame(fixedFrame)
  const gone = useContext(MissingCues)
  // What happens on this very frame is done: the list starts after it
  const groups: { frame: number; items: ShowEvent[] }[] = []
  // Isti trenutek za operaterja: dogodki do pol dobe (brez BPM do četrt sekunde) za prvim v vrsti
  // so ena vrstica (marker in clip, postavljena ročno, sta lahko sličico narazen)
  const tol = tempo ? Math.max(1, Math.round(fps * 30 / tempo.bpm)) : Math.max(1, Math.round(fps / 4))
  for (let i = eventAtOrAfter(model.events, frame + 1); i < model.events.length && groups.length <= max; i++) {
    const ev = model.events[i]
    const g = groups[groups.length - 1]
    if (g && ev.frame - g.frame <= tol) { g.items.push(ev); g.items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]) }
    else if (groups.length < max) groups.push({ frame: ev.frame, items: [ev] })
    else break
  }
  if (!groups.length) return <div className="sv-ev-empty">Nothing more on this timeline</div>
  return (
    <div className="sv-events">
      {groups.map((g, i) => {
        const d = g.frame - frame
        const soon = i === 0 && imminent(d, tempo, fps, frame)
        return (
          <div key={g.frame} className={`sv-ev${i === 0 ? ' first' : ''}${soon ? ' imminent' : ''}`}>
            <div className="sv-cd mono">{countdown(d, tempo, fps, frame)}{tempo && <small>{seconds(d, fps)}</small>}</div>
            <div className="sv-its">
              {(g.items.length > 4 ? g.items.slice(0, 3) : g.items).map((ev, k) => <div key={k} className={`sv-it${ev.kind === 'section' ? ' sec' : ''}`}>{eventText(ev, laneStatus, gone)}</div>)}
              {g.items.length > 4 && <div className="sv-it more">+{g.items.length - 3} more</div>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** A section name with its number kept whole: "CHORU… 2" still tells two choruses apart. */
function SectionName({ name }: { name: string }) {
  const m = /^(.*?)(\s+\d+)$/.exec(name)
  return <span className="sv-sec-name"><span>{m ? m[1] : name}</span>{m && <b>{m[2]}</b>}</span>
}

// Within one moment: the section, then what moves, then the clips
export const ORDER: Record<ShowEvent['kind'], number> = { section: 0, move: 1, steps: 1, clip: 2, clear: 3 }

export function eventText(ev: ShowEvent, laneStatus: LaneStatusMap, gone?: ReadonlySet<string>): ReactNode {
  if (ev.kind === 'section') return <span className="sv-it-text" style={{ color: ev.marker.color }}>◆ {ev.marker.name || 'Marker'}</span>
  // The layer tag in its own column, so a text that wraps keeps its indent
  const ly = <span className="sv-ly mono">{ev.layer.tag}</span>
  const empty = ev.kind === 'clip' && gone?.has(ev.cueId) ? <b className="sv-gone">EMPTY SLOT</b> : null
  const text = ev.kind === 'clip'
    ? ev.from ? <>{ev.from === ev.name ? '↻ ' : `${ev.from} → `}{empty}<b>{ev.name}</b></> : <>{empty ?? '▶ '}<b>{ev.name}</b></>
    : ev.kind === 'clear' ? <>■ <b>{ev.name}</b> out</>
    : ev.kind === 'steps' ? <><b>{ev.lane.name}</b> ×{ev.count} steps</>
    : (() => {
      const t = moveText(ev.lane, ev.move, laneStatus)
      return t.startsWith(ev.lane.name + ' ') ? <><b>{ev.lane.name}</b>{t.slice(ev.lane.name.length)}</> : <b>{t}</b>
    })()
  return <>{ly}<span className="sv-it-text">{text}</span></>
}

export function RundownList({ rundown, idx }: { rundown: RundownEntry[]; idx: number }) {
  const nowRef = useRef<HTMLDivElement>(null)
  useEffect(() => { nowRef.current?.scrollIntoView({ block: 'nearest' }) }, [idx])
  return (
    <div className="sv-rundown">
      {rundown.map((e, i) => (
        <div key={e.id} ref={i === idx ? nowRef : undefined}
          className={`sv-rd${i === idx ? ' now' : ''}${i === idx + 1 ? ' next' : ''}${e.type === 'break' ? ' break' : ''}${i < idx ? ' done' : ''}`}>
          <span className="sv-rd-num mono">{songNumber(rundown, i)}</span>
          <span className="sv-rd-name">{entryName(e)}</span>
          {i === idx && <span className="chip live sv-tag">NOW</span>}
          {i === idx + 1 && <span className="chip next sv-tag">NEXT</span>}
        </div>
      ))}
    </div>
  )
}

// ── Transport: UNLINK · ← BACK · ■ STOP · ▶ PLAY · GO ──────────────────────

// Trak na dnu oboroženega gumba: odšteva okno potrditve (po njem tap spet samo oboroži)
const ArmBar = () => <span className="sd-armbar" style={{ animationDuration: `${CONFIRM_MS}ms`, ['--arm-ms' as any]: `${CONFIRM_MS}ms` }} />

function Controls(p: Props & { prev: RundownEntry | null; next: RundownEntry | null; isBreak: boolean; off: boolean; phone: boolean }) {
  const recording = p.arenaRec.state !== 'idle'
  const goArmed = !!p.next && p.goArmed === p.next.id
  const prevArmed = !!p.prev && p.goArmed === p.prev.id
  // Oboroženi gumbi ohranijo širino (stolpci mreže so stalni): "AGAIN" v prvi vrstici, dejanje v drugi
  return (
    <section className="sv-ctl">
      {/* Tablica: UNLINK levo, 24 px praznine do BACK (telefon: v pasu) */}
      {!p.phone && <UnlinkButton detached={p.detached} ltcOff={p.ltcOff} relinkWaits={p.relinkWaits} playing={p.playing} off={p.off} onUnlink={p.onUnlink} />}
      {!p.phone && <div className="sv-ctl-gap" aria-hidden="true" />}
      <button {...keep} className={`sv-btn prev${prevArmed ? ' armed' : ''}`} disabled={!p.prev || p.off} onClick={() => { buzz(); p.onGo(-1) }}
        aria-label={p.prev ? `Back to ${entryName(p.prev)}` : 'No previous timeline'}>
        {prevArmed
          ? <><span className="sv-again">AGAIN</span><span className="sv-lb">← BACK</span><ArmBar key="back" /></>
          : <><span className="sv-ic">←</span><span className="sv-lb">BACK</span></>}
      </button>
      <button {...keep} className={`sv-btn stop${p.stopArmed ? ' armed' : p.playing && !p.ltcLed ? ' ready' : ''}`} disabled={p.off || p.ltcLed} title={p.ltcLed ? LTC_LOCK_TITLE : undefined} onClick={() => { buzz(); p.onStop() }}
        aria-label={p.stopArmed ? 'Stop: tap again to confirm' : 'Stop'}>
        {p.stopArmed
          ? <><span className="sv-again">AGAIN</span><span className="sv-lb">{recording ? 'STOP + REC' : 'STOP'}</span><ArmBar key="stop" /></>
          : <><span className="sv-sq" /><span className="sv-lb">{p.ltcLed ? 'LTC' : 'STOP'}</span></>}
      </button>
      {/* Only STOP stops: a second "did it register?" tap on PLAY must not end the show */}
      <button {...keep} className={`sv-btn play${p.playing ? ' on' : ''}${p.arenaRec.armed && !recording && !p.playing ? ' rec-armed' : ''}`}
        disabled={p.off || p.ltcLed || (p.isBreak && !p.playing)} aria-pressed={p.playing}
        onClick={() => { if (p.playing) return; buzz(); p.onPlay() }}>
        <span className="sv-ic">{p.arenaRec.armed && !recording && !p.playing ? <><span className="sv-rec-dot">●</span>▶</> : '▶'}</span>
        <span className="sv-lb">{p.ltcLed ? 'LTC' : p.playing ? 'PLAYING' : p.arenaRec.armed && !recording ? 'PLAY + REC' : 'PLAY'}</span>
      </button>
      <button {...keep} className={`sv-btn go${goArmed ? ' armed' : ''}`} disabled={!p.next || p.off} onClick={() => { buzz(); p.onGo(1) }}>
        {goArmed
          ? <><span className="sv-go-lb">AGAIN</span><span className="sv-sub">GO → {entryName(p.next)}</span><ArmBar key="go" /></>
          : <><span className="sv-go-lb">GO →</span><span className="sv-sub">{p.next ? entryName(p.next) : 'End of rundown'}</span></>}
      </button>
    </section>
  )
}
