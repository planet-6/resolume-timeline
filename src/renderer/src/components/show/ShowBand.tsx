import { LTC_LOCK_TITLE, LTC_OFF_TITLE, PLAY_UNLINKED_TITLE, RELINK_WAITS_TITLE } from '../../ltcLock'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useFrame, useFrameEvery, useLtcTc } from '../../frameStore'
import { ltcOffsetShort } from '../../../../shared/ltcFollow'
import type { Show } from '../../../../shared/show'
import type { BreakEntry, RundownEntry } from '../../../../shared/concert'
import { songCount, songNumber } from '../../../../shared/concert'
import type { Alarm, ArenaRecState } from '../../alarms'
import { framesToSmpte, smpteToFrames } from '../timeUtils'
import { bpmAt, formatBarBeat, formatBpm, frameToBarBeat, tempoOf, type Tempo } from '../../grid'
import { clockText, countdown, sectionAt, showModelOf } from '../../showModel'
import { nameWithoutNumber } from '../CardRow'
import { useEngineLink } from './ShowView'
import { useDismiss } from '../useEscape'

// SHOW v slogu Desktop (F4a): en kontrolni pas 112 px namesto vrstice kartic in show bara.
// Levo UNLINK (24 px stran od vsega), nato NOW / NEXT, kje v pesmi smo, čas do konca, desno
// ← BACK · ■ STOP · ▶ PLAY in po 24 px GO →. Vsi gumbi so visoki 96 px in imajo v vseh stanjih
// enako širino (oborožen STOP / GO ne premakne ničesar). Pod pasom fiksna vrstica zdravja 28 px
// (ShowHealth): stanje, alarmi in BPM, nikoli ne potisne slike navzdol.

const WARN_S = 30     // čas do konca: oranžno pod 30 s, rdeče pod 10 s (samo med predvajanjem)
const DANGER_S = 10
const BREAK_WARN_S = 120   // odmor: jantarno zadnji 2 min načrtovane dolžine, nato rdeče "+1:23 OVER"

const entryName = (e: RundownEntry | null | undefined) =>
  !e ? '\u2014' : e.type === 'show' ? (e.show.name || 'Untitled') : (e.label || 'Break')

const clockLabel = (src: string) => src === 'ltc-b' ? 'LTC B' : src === 'ltc-a' || src === 'ltc' ? 'LTC A' : 'INT'

/** "LTC A · 02:00:00:00" (INT pri 00:00:00:00 brez začetka), "⏸ 20:00" za odmor. */
function entryMeta(e: RundownEntry): string {
  if (e.type === 'break') return `⏸ ${e.duration}`
  const src = clockLabel(e.show.clock.source), start = e.show.clock.offset || '00:00:00:00'
  return src === 'INT' && start === '00:00:00:00' ? 'INT' : `${src} · ${start}`
}

// Ura odmora teče od trenutka, ko je odmor izbran (modul: ostane, če se pas znova priklopi)
const breakClock = { id: '', at: 0 }
function breakStart(id: string | null): number {
  if (!id) { breakClock.id = ''; return 0 }
  if (breakClock.id !== id) { breakClock.id = id; breakClock.at = Date.now() }
  return breakClock.at
}

/** Ura stene, osvežena na `ms` (samo kadar je `on`). */
function useNow(on: boolean, ms = 1000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const t = window.setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}

/** Kako dolgo je pogoj že resničen (null, dokler ni). */
function useSince(on: boolean): number | null {
  const [since, setSince] = useState<number | null>(null)
  useEffect(() => { setSince(on ? Date.now() : null) }, [on])
  return since
}

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

interface BandProps {
  rundown: RundownEntry[]
  activeId: string
  show: Show                 // aktivni timeline (med odmorom prazen)
  playing: boolean
  detached: boolean          // UNLINK
  ltcLed: boolean            // LTC vodi: PLAY in STOP zaklenjena
  ltcOff: boolean            // UNLINK, nato PLAY: notranja ura, LTC se ne upošteva
  relinkWaits: boolean       // odklopljen, signala LTC ni: RELINK ni na voljo
  fps: number
  offsetFrames: number
  endFrame: number
  tempo: Tempo | null
  stopArmed: boolean         // prvi pritisk STOP opravljen
  goArmed: string | null     // vnos, ki ga je prvi pritisk GO / BACK oborožil
  confirmMs: number          // okno potrditve (trak odšteva)
  arenaRec: ArenaRecState
  onUnlink: (on: boolean) => void
  onPlay: () => void
  onStop: () => void
  onGo: (direction: 1 | -1) => void
}

export function ShowBand(p: BandProps) {
  const idx = p.rundown.findIndex(e => e.id === p.activeId)
  const entry = p.rundown[idx]
  const prev = idx > 0 ? p.rundown[idx - 1] : null
  const next = p.rundown[idx + 1] ?? null
  const isBreak = entry?.type === 'break'
  const since = breakStart(isBreak ? entry.id : null)
  const relink = p.detached || p.ltcOff
  return (
    <section className={`sd-band${p.detached ? ' unlinked' : ''}`} aria-label="Show controls">
      {/* Stikalo za silo: en pritisk spusti, en pritisk spet poveže (⌘.); 24 px stran od vsega */}
      <button className={`sd-unlink${relink ? ' on' : ''}`} tabIndex={-1} onMouseDown={e => e.preventDefault()}
        onClick={() => p.onUnlink(!relink)} disabled={p.relinkWaits}
        aria-label={relink ? 'Relink the timeline to its clock' : 'Unlink: the timeline lets go, Arena keeps playing'}
        title={p.relinkWaits ? RELINK_WAITS_TITLE : p.detached
          ? 'Unlinked: Arena plays on its own. RELINK puts the timeline back on its clock; PLAY runs it without timecode; GO selects the next timeline as usual (⌘.)'
          : relink ? LTC_OFF_TITLE
          : 'UNLINK (emergency, e.g. timecode gone wrong): this timeline stops and lets go of Arena. Clips playing in Arena play on, nothing more is sent, timecode is ignored. GO / the next timeline works as usual (⌘.)'}>
        <span className="sd-unlink-lb">{relink ? 'RELINK' : 'UNLINK'}</span>
        <span className="sd-unlink-key">{p.relinkWaits ? 'NO LTC' : '⌘.'}</span>
      </button>

      <div className="sd-info">
        <NowCell rundown={p.rundown} idx={idx} entry={entry} next={next} playing={p.playing} detached={p.detached} ltcOff={p.ltcOff} relinkWaits={p.relinkWaits} />
        {isBreak
          ? <div className="sd-cell sd-pos break">
              <div className="sd-break-word">BREAK</div>
              <div className="sd-break-go">GO starts</div>
              <div className="sd-break-next">{next ? entryName(next) : 'nothing (end of rundown)'}</div>
            </div>
          : <PosCell show={p.show} tempo={p.tempo} fps={p.fps} offsetFrames={p.offsetFrames} playing={p.playing} detached={p.detached} />}
        {isBreak
          ? <BreakTime duration={(entry as BreakEntry).duration} fps={p.fps} since={since} />
          : <TimeCell fps={p.fps} offsetFrames={p.offsetFrames} endFrame={p.endFrame} playing={p.playing} detached={p.detached} />}
      </div>

      <Controls {...p} prev={prev} next={next} isBreak={isBreak} />
    </section>
  )
}

function NowCell({ rundown, idx, entry, next, playing, detached, ltcOff, relinkWaits }: {
  rundown: RundownEntry[]; idx: number; entry: RundownEntry | undefined; next: RundownEntry | null; playing: boolean; detached: boolean; ltcOff: boolean; relinkWaits: boolean
}) {
  const isBreak = entry?.type === 'break'
  const num = entry ? songNumber(rundown, idx) : '\u2014'
  // Zadnja pesem pred odmorom: "BREAK · AFTER 01"
  let after = ''
  if (isBreak) for (let i = idx - 1; i >= 0; i--) if (rundown[i].type === 'show') { after = songNumber(rundown, i); break }
  // LTC timeline v SHOW ne stoji: čaka na svoj timecode
  const sh = entry?.type === 'show' ? entry.show : null
  const src = sh ? clockLabel(sh.clock.source) : 'INT'
  const waits = !playing && !detached && !ltcOff && !!sh && src !== 'INT'
  const nextNum = next ? songNumber(rundown, idx + 1) : ''
  return (
    <div className="sd-cell sd-now">
      <div className="sd-line1">
        {detached
          ? <><span className="sd-chip unlinked">UNLINKED</span><span className="sd-unlinked-text">Arena plays on its own · {relinkWaits ? 'no LTC' : '⌘. to relink'}</span></>
          : <>
            <span className={`sd-chip now${playing && !isBreak ? ' live' : ''}`}>NOW</span>
            {isBreak
              ? <span className="sd-cap">BREAK{after ? ` · AFTER ${after}` : ''}</span>
              : <span className="sd-count mono">{num} / {String(songCount(rundown)).padStart(2, '0')}</span>}
            {ltcOff && <span className="sd-waits" title={LTC_OFF_TITLE}>LTC OFF · internal clock</span>}
            {waits && <span className="sd-waits" title={`Starts when ${src} reaches ${sh!.clock.offset || '00:00:00:00'}`}>
              ◷ WAITS FOR {src} · {sh!.clock.offset || '00:00:00:00'}</span>}
          </>}
      </div>
      <div className="sd-song" title={entry ? entryName(entry) : ''}>
        {!isBreak && entry && <span className="sd-song-num mono">{num}</span>}
        {entry ? (isBreak ? entryName(entry) : nameWithoutNumber(entry, num)) : '\u2014'}
      </div>
      <div className="sd-next">
        <span className="sd-chip next">NEXT</span>
        {next ? <>
          <span className="sd-next-name" title={entryName(next)}>{next.type === 'show' ? `${nextNum} ${nameWithoutNumber(next, nextNum)}` : entryName(next)}</span>
          <span className="sd-next-meta mono">{entryMeta(next)}</span>
        </> : <span className="sd-next-name none">End of rundown</span>}
      </div>
    </div>
  )
}

function PosCell({ show, tempo, fps, offsetFrames, playing, detached }: {
  show: Show; tempo: Tempo | null; fps: number; offsetFrames: number; playing: boolean; detached: boolean
}) {
  const frame = useFrame()
  const model = showModelOf(show)
  const cur = sectionAt(model.sections, frame)
  const nextSec = model.sections.find(s => s.start > frame)
  const pos = tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : framesToSmpte(frame + offsetFrames, fps)
  return (
    <div className="sd-cell sd-pos">
      <div className={`sd-bar mono${tempo ? '' : ' tc'}${playing ? ' running' : ''}`}>{pos}</div>
      <div className="sd-sect" style={detached || !cur ? undefined : { color: cur.marker.color }}>
        {cur ? `◆ ${cur.marker.name || 'Marker'}` : model.sections.length ? 'Before the first section' : 'No sections'}</div>
      {detached
        ? <div className="sd-held">HELD · NOTHING SENT</div>
        : nextSec
          ? <div className="sd-sect-next">{nextSec.marker.name || 'Marker'} in <b className="mono">{countdown(nextSec.start - frame, tempo, fps, frame)}</b></div>
          : <div className="sd-sect-next">{model.sections.length ? 'Last section' : 'Add markers to name the song parts'}</div>}
    </div>
  )
}

function TimeCell({ fps, offsetFrames, endFrame, playing, detached }: {
  fps: number; offsetFrames: number; endFrame: number; playing: boolean; detached: boolean
}) {
  const frame = useFrame()
  const remaining = Math.max(0, endFrame - frame)
  const rs = remaining / fps
  const cls = endFrame === 0 ? 'idle' : !playing ? '' : rs <= DANGER_S ? 'danger' : rs <= WARN_S ? 'warn' : ''
  return (
    <div className={`sd-cell sd-time ${cls}`} title="Time until the end of the last clip or audio">
      <div className="sd-time-big mono">{endFrame === 0 ? '\u2014' : remaining === 0 ? 'END' : `\u2212${clockText(remaining, fps, true)}`}</div>
      <div className="sd-time-row">
        <span className="sd-tc mono">{framesToSmpte(frame + offsetFrames, fps)}</span>
        <span className="sd-cap">{detached ? 'HELD' : endFrame === 0 ? 'EMPTY TIMELINE' : remaining === 0 ? 'TIMELINE END' : 'TO END'}</span>
      </div>
      <div className="sd-prog"><i style={{ width: `${endFrame > 0 ? Math.min(100, frame / endFrame * 100) : 0}%` }} /></div>
    </div>
  )
}

// Odmor: koliko že traja od izbire, od načrtovane dolžine; po njej rdeče "+1:23 OVER 20:00"
function BreakTime({ duration, fps, since }: { duration: string; fps: number; since: number }) {
  const now = useNow(true)
  const planned = smpteToFrames(duration, fps) / fps * 1000
  const el = Math.max(0, now - since)
  const over = planned > 0 && el > planned
  const cls = over ? 'over' : planned > 0 && planned - el <= BREAK_WARN_S * 1000 ? 'warn' : ''
  const plannedText = clockText(smpteToFrames(duration, fps), fps)
  return (
    <div className={`sd-cell sd-time break ${cls}`} title="Time since the break was selected, of its planned length">
      <div className="sd-time-big mono">{over ? `+${mmss(el - planned)}` : mmss(el)}</div>
      <div className="sd-time-row end"><span className="sd-cap">{over ? `OVER ${plannedText}` : `ELAPSED OF ${plannedText}`}</span></div>
      <div className="sd-prog"><i style={{ width: `${planned > 0 ? Math.min(100, el / planned * 100) : 0}%` }} /></div>
    </div>
  )
}

/** Ura odmora za tablico in telefon (F4b): isti izračun kot BreakTime zgoraj. */
export function useBreakClock(entryId: string | null, duration: string, fps: number) {
  const since = breakStart(entryId)
  const now = useNow(!!entryId)
  const planned = smpteToFrames(duration, fps) / fps * 1000
  const el = Math.max(0, now - since)
  const over = planned > 0 && el > planned
  const warn = !over && planned > 0 && planned - el <= BREAK_WARN_S * 1000
  const plannedText = clockText(smpteToFrames(duration, fps), fps)
  return {
    text: over ? `+${mmss(el - planned)}` : mmss(el),
    cap: over ? `OVER ${plannedText}` : `ELAPSED OF ${plannedText}`,
    pct: planned > 0 ? Math.min(100, el / planned * 100) : 0,
    cls: over ? 'over' : warn ? 'warn' : '',
  }
}

// Trak na dnu oboroženega gumba: odšteva okno potrditve (po njem pritisk spet samo oboroži)
const ArmBar = ({ ms }: { ms: number }) => <span className="sd-armbar" style={{ animationDuration: `${ms}ms`, ['--arm-ms' as any]: `${ms}ms` }} />

function Controls(p: BandProps & { prev: RundownEntry | null; next: RundownEntry | null; isBreak: boolean }) {
  const recording = p.arenaRec.state !== 'idle'
  const goArmed = !!p.next && p.goArmed === p.next.id
  const prevArmed = !!p.prev && p.goArmed === p.prev.id
  const playOff = p.ltcLed || (p.isBreak && !p.playing)
  // Gumbi, ki delujejo, nikoli ne vzamejo fokusa: Enter je GO, presledek Play / Stop
  const keep = { tabIndex: -1, onMouseDown: (e: React.MouseEvent) => e.preventDefault() }
  return (
    <div className="sd-ctl">
      <button {...keep} className={`sd-btn sd-back${prevArmed ? ' armed' : ''}`} disabled={!p.prev} onClick={() => p.onGo(-1)}
        aria-label={p.prev ? `Back to ${entryName(p.prev)}` : 'No previous entry'}
        title={p.prev ? `Back to: ${entryName(p.prev)}${prevArmed ? ' (press again)' : ''}` : 'This is the first entry'}>
        {prevArmed
          ? <><span className="sd-again">AGAIN</span><span className="sd-lb">← BACK</span><ArmBar key="back" ms={p.confirmMs} /></>
          : <><span className="sd-ic">←</span><span className="sd-lb">BACK</span></>}
      </button>
      <button {...keep} className={`sd-btn sd-stop${p.stopArmed ? ' armed' : ''}${p.playing ? '' : ' stopped'}`} disabled={p.ltcLed} onClick={p.onStop}
        aria-label={p.stopArmed ? 'Stop: press again to confirm' : 'Stop'}
        title={p.ltcLed ? LTC_LOCK_TITLE : p.playing ? 'Stop: SHOW mode, press twice (Space twice)' : 'Stop (Space)'}>
        {p.stopArmed
          ? <><span className="sd-again">AGAIN</span><span className="sd-lb">{recording ? 'STOP + REC' : 'STOP'}</span><ArmBar key="stop" ms={p.confirmMs} /></>
          : <><span className="sd-sq" /><span className="sd-lb">{p.ltcLed ? 'LTC' : 'STOP'}</span></>}
      </button>
      {/* PLAY nikoli ne ustavi: drugi "je prijelo?" pritisk ne sme končati showa */}
      <button {...keep} className={`sd-btn sd-play${p.playing ? ' on' : ''}${p.arenaRec.armed && !recording && !p.playing ? ' rec-armed' : ''}`}
        disabled={playOff} aria-pressed={p.playing}
        onClick={() => { if (!p.playing) p.onPlay() }}
        title={p.ltcLed ? LTC_LOCK_TITLE : p.detached ? PLAY_UNLINKED_TITLE
          : p.isBreak ? 'A break: GO starts the next timeline'
          : p.playing ? 'Playing: ■ STOP stops (twice in SHOW mode)' : 'Play (Space)'}>
        <span className="sd-ic">{p.arenaRec.armed && !recording && !p.playing ? <><span className="sd-rec-dot">●</span>▶</> : '▶'}</span>
        <span className="sd-lb">{p.ltcLed ? 'LTC' : p.playing ? 'PLAYING' : p.arenaRec.armed && !recording ? 'PLAY + REC' : 'PLAY'}</span>
      </button>
      <div className="sd-gap" aria-hidden="true" />
      <button {...keep} className={`sd-btn sd-go${goArmed ? ' armed' : ''}`} disabled={!p.next} onClick={() => p.onGo(1)}
        title={p.next ? `GO: load "${entryName(p.next)}" (Enter)${goArmed ? ': press again' : ''}` : 'No next entry'}>
        {goArmed
          ? <><span className="sd-go-again">AGAIN</span><span className="sd-go-sub">GO → {entryName(p.next)}</span><ArmBar key="go" ms={p.confirmMs} /></>
          : <><span className="sd-go-lb">GO →</span><span className="sd-go-sub">{p.next ? entryName(p.next) : 'End of rundown'}</span></>}
      </button>
    </div>
  )
}

// ── Vrstica zdravja (28 px, fiksna) ─────────────────────────────────────────

// detail: druga vrstica v oknu opomb; hint: surovo besedilo (napaka), samo v namigu
export interface HealthNotice { key: string; text: string; detail?: string; hint?: string; level: 'warn' | 'note'; onDismiss: () => void }

interface HealthProps {
  alarms: Alarm[]
  manual: { id: string; name: string }[]
  manualArmed: boolean
  show: Show
  nextShow: Show | null      // med odmorom: kaj začne GO (BPM "at GO", LTC čaka na njegov začetek)
  isBreak: boolean
  detached: boolean
  ltcOff: boolean
  ltcActive: boolean
  ltcOffset?: string
  ltcOutside: boolean
  followTc: boolean
  anyLtcTimeline: boolean
  onToggleFollowTc: () => void
  arenaRec: ArenaRecState
  stopArmed: boolean
  fps: number
  notices: HealthNotice[]
  onToggleArenaRec: () => void
  onReenable: (ids?: string[]) => void
  onReconnect: () => void
  onDismissRecError: () => void
}

const remote: boolean = !!(window as any).timeline?.__remote

export function ShowHealth(p: HealthProps) {
  const link = useEngineLink()
  const ltcRawTc = useLtcTc()
  const get = (id: string) => p.alarms.find(a => a.id === id)
  const offline = get('offline'), noLtc = get('no-ltc'), recError = get('rec-error')
  const unlinkedSince = useSince(p.detached)
  const offSince = useSince(!!offline)
  const ltcSince = useSince(!!noLtc)
  const now = useNow(p.detached || !!offline || !!noLtc)
  const ago = (since: number | null) => since ? ` · ${mmss(now - since)}` : ''
  // Opozorila (nič ni izven etra) kot čipi; kar ustavi show, ima svoje mesto spredaj
  const warns = p.alarms.filter(a => a.level === 'warn' && a.id !== 'manual')
  const manualAlarm = get('manual')
  const dangers = p.alarms.filter(a => a.level === 'danger' && a.id !== 'unlinked').length
  const nWarn = warns.length + (manualAlarm ? 1 : 0)
  const summary = dangers || nWarn
    ? [dangers ? `${dangers} alarm${dangers > 1 ? 's' : ''}` : '', nWarn ? `${nWarn} warning${nWarn > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ')
    : 'All OK'

  // Ura timelinea (med odmorom: naslednjega, ki čaka na svoj začetek)
  const clockShow = p.isBreak ? p.nextShow : p.show
  const src = clockShow?.clock.source ?? 'internal'
  const ltcName = clockLabel(src)
  const isLtc = ltcName !== 'INT'
  const start = clockShow?.clock.offset || '00:00:00:00'
  const offsetNote = isLtc ? ltcOffsetShort(p.ltcOffset, p.fps) : ''
  const ltc = !isLtc ? { cls: 'plain', text: 'INT · internal clock' }
    : p.ltcOff ? { cls: 'warn', text: `${ltcName} · OFF, internal clock` }
    : p.isBreak ? { cls: 'ring', text: `${ltcName} · waits for ${start}` }
    : !p.ltcActive ? { cls: 'bad', text: `${ltcName} · NO SIGNAL` }
    : p.ltcOutside ? { cls: 'warn', text: `${ltcName} · ${ltcRawTc} not here` }
    : { cls: 'ok', text: `${ltcName} · OK${offsetNote && ` · ${offsetNote}`}` }

  const tempo = clockShow ? tempoOf(clockShow) : null
  const recording = p.arenaRec.state !== 'idle'
  return (
    <section className={`sd-health${noLtc ? ' ltc-lost' : ''}`} role="status" aria-label="Health">
      {p.detached
        ? <span className="sd-h-unlinked"><i />UNLINKED{ago(unlinkedSince)}</span>
        : <span className={`sd-h-sum${dangers ? ' bad' : nWarn ? ' warn' : ''}`}>{summary}</span>}
      {!p.detached && <span className="sd-h-sep" />}
      {noLtc
        ? <span className="sd-h-item bad shrink" title={`${noLtc.detail}`}><i className="bad" /><b>NO LTC</b><span className="sd-h-more">{ltcName}{ago(ltcSince)} · no timecode comes in</span></span>
        : <span className="sd-h-item" title={isLtc && p.ltcActive ? `Receiving ${ltcName} ${ltcRawTc}${offsetNote ? ` (with the offset ${p.ltcOffset} from Rig settings)` : ''}` : undefined}><i className={ltc.cls} />{ltc.text}</span>}
      {p.anyLtcTimeline && (
        <button className={`sd-h-follow${p.followTc ? ' on' : ''}`} tabIndex={-1} onMouseDown={e => e.preventDefault()}
          onClick={p.onToggleFollowTc} disabled={remote} aria-pressed={p.followTc}
          title={p.followTc
            ? 'Follow TC on: incoming LTC selects the timeline whose TC range it is in (click to turn off)'
            : 'Follow TC off: LTC only drives the selected timeline (click to switch timelines by timecode)'}>FOLLOW TC</button>
      )}
      {offline
        ? <span className="sd-h-item bad" title={offline.detail}><i className="bad" />Arena offline{ago(offSince)}
            <button className="sd-h-act" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={p.onReconnect}>Reconnect</button></span>
        : <span className="sd-h-item"><i className="ok" />Arena</span>}
      <span className={`sd-h-item${link ? '' : ' bad'}`}><i className={link ? 'ok' : 'bad'} />{link ? 'Engine' : 'No link to the app'}</span>
      {/* REC ARENA je v meniju VIEW; tu samo, ko je oborožen ali snema (daleč od GO) */}
      {(p.arenaRec.armed || recording) && (
        <RecChip rec={p.arenaRec} fps={p.fps} stopArmed={p.stopArmed && recording} onToggle={p.onToggleArenaRec} />
      )}
      {recError && <span className="sd-h-chip danger shrink" title={recError.detail}><span className="sd-h-ct">ARENA REC: {recError.detail}</span>
        <button className="sd-h-x" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={p.onDismissRecError} aria-label="Dismiss">✕</button></span>}
      <div className="sd-h-chips">
        {manualAlarm && (
          <span className="sd-h-chip manual" title={`${manualAlarm.detail}: moved in Resolume, so their automation is paused`}>
            <b>{manualAlarm.title}</b>
            {p.manual.slice(0, 2).map(m => (
              <button key={m.id} className="sd-h-give" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => p.onReenable([m.id])}
                title={`Give ${m.name} back to the timeline`}>{p.manualArmed ? `AGAIN · ${m.name.split(' › ').pop()} ↺` : `${m.name.split(' › ').pop()} ↺`}</button>
            ))}
            {p.manual.length > 2 && <button className="sd-h-give" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => p.onReenable()}>
              {p.manualArmed ? `AGAIN · ALL ${p.manual.length} ↺` : `ALL ${p.manual.length} ↺`}</button>}
          </span>
        )}
        {warns.filter(a => a.id !== 'ltc-off').map(a => <span key={a.id} className="sd-h-chip warn" title={`${a.title}: ${a.detail}`}><span className="sd-h-ct">{a.title}</span></span>)}
      </div>
      {/* Opombe (napaka vhoda LTC, autosave, obnovljena seja) so en čip s številom in oknom
          (F6, N5): vrstica nikoli ne preteče, noben gumb ne pade z zaslona */}
      {p.notices.length > 0 && <NotesChip notices={p.notices} />}
      {tempo && <BpmText tempo={tempo} fixed={p.isBreak} />}
    </section>
  )
}

/** "2 notes ▾": opombe v oknu pod vrstico, vsaka s svojim ✕ (in dejanjem, če ga ima). */
function NotesChip({ notices }: { notices: HealthNotice[] }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, rootRef, close)
  // Okno je fiksno ob desnem robu čipa (vrstica ima overflow: hidden)
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const r = rootRef.current?.getBoundingClientRect()
    if (r) setPos({ top: r.bottom + 2, right: Math.max(8, window.innerWidth - r.right) })
  }, [open])
  useEffect(() => { if (!notices.length) setOpen(false) }, [notices.length])
  const warn = notices.some(n => n.level === 'warn')
  const n = notices.length
  const keep = { tabIndex: -1, onMouseDown: (e: React.MouseEvent) => e.preventDefault() }
  return (
    <div ref={rootRef} className="sd-h-notes">
      <button {...keep} className={`sd-h-chip sd-h-notebtn ${warn ? 'warn' : 'note'}`} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(o => !o)} title={notices.map(x => x.text).join('\n')}>
        {n} {n === 1 ? 'note' : 'notes'} <span className="sd-h-caret">{open ? '▴' : '▾'}</span>
      </button>
      {open && pos && (
        <div className="sd-h-pop" role="dialog" aria-label="Notes" style={{ top: pos.top, right: pos.right }}>
          {notices.map(x => (
            <div key={x.key} className={`sd-h-note ${x.level}`} title={x.hint}>
              <div className="sd-h-note-text"><b>{x.text}</b>{x.detail && <span>{x.detail}</span>}</div>
              <button {...keep} className="sd-h-act" onClick={x.onDismiss}>Dismiss</button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function BpmText({ tempo, fixed }: { tempo: Tempo; fixed: boolean }) {
  const frame = useFrameEvery(250)
  const bpm = Math.round(bpmAt(tempo, fixed ? 0 : frame) * 10) / 10
  return <span className="sd-h-bpm mono" title={tempo.map ? 'Tempo at the playhead (the timeline has tempo changes)' : 'Tempo of this timeline'}>
    {formatBpm(bpm)} BPM · {tempo.beatsPerBar}/4{fixed ? ' at GO' : ''}</span>
}

function RecChip({ rec, fps, stopArmed, onToggle }: { rec: ArenaRecState; fps: number; stopArmed: boolean; onToggle: () => void }) {
  const frame = useFrameEvery(250)
  const label = stopArmed ? 'AGAIN · STOP REC'
    : rec.state === 'recording' ? `REC ${clockText(frame, fps)} · STOP`
    : rec.state === 'starting' ? 'REC STARTING…' : 'REC ARMED'
  return (
    <button className={`sd-h-rec${rec.state !== 'idle' ? ' recording' : ''}${stopArmed ? ' armed' : ''}`} tabIndex={-1}
      onMouseDown={e => e.preventDefault()} onClick={onToggle} disabled={rec.state === 'starting'}
      title={rec.state === 'recording' ? 'Recording in Arena: click to stop the take (twice while the show runs)'
        : 'REC ARENA armed: the next Play records from the timeline start until its end. Click to disarm.'}>
      <span className="sd-rec-dot">●</span>{label}
    </button>
  )
}
