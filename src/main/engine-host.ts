// The engine (Transport + Scheduler + OSC + REST + Arena recorder) and every call the UI
// makes into it. One instance per process: the Electron main process (its window over IPC,
// tablets over the LAN web server) or the Vite dev bridge (`npm run web`).
// Also holds the session (all open timelines) so every connected UI shows the same state,
// persisted to disk as the crash/restart recovery.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ArenaRecorder } from './recorder'
import { Transport, smpteToFrames } from './transport'
import { OscClient } from './osc-client'
import { ResolumeRest } from './resolume-rest'
import { CompositionGate } from './composition-gate'
import { logEvent, openEventLog } from './event-log'
import { Scheduler, type LaneTarget, type FreeTarget } from './scheduler'
import { rv } from '../shared/resolume'
import { contentEndFrames, fillEntries, fillShow, isValidRundown, isValidShow, rundownProblem, type RundownEntry } from '../shared/concert'
import { applyDelta, applyShowDelta } from '../shared/sessionDelta'
import { cachedStringify } from '../shared/cachedJson'
import { NativeLtc, listInputs, type NativeLtcMsg } from './ltc-native'
import { LtcFollower, decodedLtcInput, isLtcSource, LTC_LOST_FALLBACK_MS } from '../shared/ltcFollow'
import { SHOWFILE_EXT, SHOWFILE_FORMAT, isShowfile, showfileData, showfileFileName, completeSettings, withProject, type ShowfileMeta, type ProjectSettings } from '../shared/showfile'
import type { Show, ClipCue, ParamRef } from '../shared/show'

/** Per-user data folder, the same for the packaged app and the dev bridge. */
export function appDataDir(): string {
  const home = os.homedir()
  const dir = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Resolume Timeline')
    : process.platform === 'win32' ? path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Resolume Timeline')
    : path.join(home, '.config', 'resolume-timeline')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* read-only: session stays in memory */ }
  return dir
}

/** Where showfiles go unless the user saves one elsewhere. */
export function showfilesDir(): string {
  return path.join(os.homedir(), 'Documents', 'Resolume Timeline')
}

const isShowfilePath = (p: unknown): p is string =>
  typeof p === 'string' && path.isAbsolute(p) && p.toLowerCase().endsWith(`.${SHOWFILE_EXT}`)

/** A path for a new showfile with this name that doesn't overwrite another one. */
export function freeShowfilePath(dir: string, name: string, keep?: string): string {
  const file = showfileFileName(name)
  const stem = file.slice(0, -(SHOWFILE_EXT.length + 1))
  for (let n = 1; ; n++) {
    const p = path.join(dir, n === 1 ? file : `${stem} ${n}.${SHOWFILE_EXT}`)
    if (p === keep || !fs.existsSync(p)) return p
  }
}

/** Reads a showfile, or an old .concert.json (timelines in their own files) as one.
 *  { error }: kaj je z datoteko narobe, za operaterja (null je samo preklican dialog). */
export function readShowfile(file: string): { data: unknown; path: string | null } | { error: string } {
  const base = path.basename(file)
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    // Naša datoteka, ki ne prestane pregleda: povej, kaj je narobe. Ne kot .concert.json (tam bi
    // izpadle vse pesmi, tudi dobre: filePath je v showfileu vedno null)
    if (d?.format === SHOWFILE_FORMAT) {
      const data = { ...d, entries: fillEntries(d.entries) }
      return isShowfile(data) ? { data, path: file } : { error: `${base}: ${rundownProblem(data.entries)}` }
    }
    if (!Array.isArray(d?.entries)) return { error: `${base} is not a showfile` }
    const entries = d.entries.map((e: any, i: number) => {
      if (e.type !== 'show') return { id: e.id ?? `b${i}`, type: 'break', label: e.label ?? 'Break', duration: e.duration ?? '00:20:00:00', color: e.color ?? '#333333', notes: e.notes ?? '' }
      let show = null
      try { show = e.filePath ? JSON.parse(fs.readFileSync(e.filePath, 'utf8')) : null } catch { /* missing file */ }
      return show && { id: e.id ?? `s${i}`, type: 'show', show: fillShow(show), filePath: null, dirty: false, color: e.color ?? '#56636e', notes: e.notes ?? '' }
    }).filter(Boolean)
    const name = d.name || path.basename(file).replace(/\.concert\.json$|\.json$/, '')
    // Converted: saved as a new showfile (path null), the old files stay as they are
    return { data: { format: SHOWFILE_FORMAT, version: 1, name, savedAt: Date.now(), activeId: entries[0]?.id, autosave: true, entries }, path: null }
  } catch (e) { return { error: e instanceof SyntaxError ? `${base} is damaged (not valid JSON)` : `${base}: ${(e as Error).message}` } }
}

/** Reads a timeline exported as its own file. */
export function readShowJson(file: string): { show: Show; filePath: string } | { error: string } {
  const base = path.basename(file)
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8')), show = fillShow(d)
    if (isValidShow(show)) return { show, filePath: file }
    return { error: d?.format === SHOWFILE_FORMAT ? `${base} is a showfile: use Open` : `${base} is not a timeline` }
  } catch (e) { return { error: e instanceof SyntaxError ? `${base} is damaged (not valid JSON)` : `${base}: ${(e as Error).message}` } }
}

/** The UI session: what the renderer autosaves (rundown, active timeline, showfile, SHOW mode). */
export interface Session { savedAt: number; rundown: unknown; [k: string]: unknown }

type Sink = (channel: string, payload: unknown) => void

const SESSION_WRITE_MS = 1000
const HINT_POLL_MS = 500   // poizvedba kompozicije na namig Arene: največ ena na toliko
const RELINK_GUARD_MS = 1000   // RELINK is ignored this long after UNLINK

export class EngineHost {
  readonly transport = new Transport(25)
  readonly osc = new OscClient('127.0.0.1', 7000)
  readonly recorder = new ArenaRecorder(this.osc, w => this.emit('rec:watch', w))
  readonly rest = new ResolumeRest('127.0.0.1', 8080)
  readonly scheduler = new Scheduler(this.transport, this.osc, this.rest)
  currentShow: Show | null = null
  resolumeConnected = false

  private sinks = new Set<Sink>()
  private pingTimer: NodeJS.Timeout
  private ltcWatch: NodeJS.Timeout
  private session: Session | null = null
  // Revision of the session: a UI pushes the revision its change is based on, so a tablet
  // that missed changes (asleep, reconnecting) can't overwrite them with an older state.
  // Starts at the clock so revisions from before an app restart are always older.
  private rev = Date.now()
  private sessionFile = path.join(appDataDir(), 'session.json')
  private sessionTimer: NodeJS.Timeout | null = null
  // Arena recording as the app window last reported it (that window runs the recorder;
  // tablets and phones show it and ask the window to arm / stop over 'remote:cmd')
  private arenaRec: unknown = null
  // The clock (LTC) as the app window last reported it: it decodes LTC, tablets show its alarms
  private clockStatus: unknown = null
  private detachedAt = 0
  private ltcOff = false                  // po UNLINK in PLAY: brez LTC do RELINK ali drugega timelinea
  // Timecode prihaja (tudi tuj in med UNLINK): RELINK je na voljo samo takrat. Izgubo javi dekoder; čas je
  // rezerva za okno, ki obvisi (kot ltcWatch)
  private ltcSeenAt: number | null = null
  private get ltcSignal() { return this.ltcSeenAt !== null && performance.now() - this.ltcSeenAt < ((this.transport.freewheelFrames + 25) / this.transport.fps) * 1000 }
  private noteLtc() {
    const had = this.ltcSignal
    this.ltcSeenAt = performance.now()
    if (!had) this.scheduler.notify()   // timeline med UNLINK stoji, tikov ni: gumbi izvedo tu
  }
  private get relinkWaits() { return (this.scheduler.isDetached || this.ltcOff) && isLtcSource(this.currentShow?.clock.source) && !this.ltcSignal }
  private get ltcLed() { return this.transport.ltcArrivedAt !== null }
  // Kje je bila pesem ob UNLINK: clipi v Areni tečejo naprej, zato PLAY nadaljuje, kjer bi zdaj bila
  private heldAt: { sec: number; at: number } | null = null   // sekunde: fps se med UNLINK lahko spremeni
  // Playhead premaknjen med UNLINK: Arena o tem še ne ve nič, prvi gib po RELINK postavi celo stanje
  private recallDue = false
  private recallIfDue() { if (this.recallDue) { this.recallDue = false; this.scheduler.recallNow() } }
  private showSeq: number | null = null   // zadnji show, ki ga je okno poslalo (loadShowDelta)
  // LTC z vhoda kartice prek CoreAudio pomočnika (vsak kanal; okno odpre največ 2). Engine sličice
  // uporabi sam (F5c, onNativeLtc): okno jih dobi samo za prikaz, transport od okna ni odvisen
  private nativeLtc = new NativeLtc(m => { try { this.onNativeLtc(m) } catch (e) { console.warn('[engine] native LTC', e) } })
  private ltcFollower = new LtcFollower()
  // Izbrani timeline (id vnosa v rundownu): selectShow ga pove takoj, seja (activeId) ob spremembi
  private activeEntryId: string | null = null
  private sessionActiveId: string | null = null
  private nativeFrameAt = 0          // zadnja sličica z vhoda kartice (performance.now())
  private nativeLostSent = true      // izguba že javljena (ali še ni bilo sličice)
  private nativeLostMs = 400
  private recTimer: NodeJS.Timeout | null = null
  private recFiredAt = -Infinity

  constructor() {
    try {
      const s = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'))
      const rundown = fillEntries(s?.rundown)
      if (isValidRundown(rundown)) this.session = { ...s, rundown }
    } catch { /* first start */ }
    // Seja, ki se ne prebere: kopija ostane, preden jo prvo shranjevanje prepiše
    if (!this.session) try { fs.copyFileSync(this.sessionFile, this.sessionFile.replace(/\.json$/, '.damaged.json')) } catch { /* datoteke ni */ }
    this.noteSessionActive(this.session?.activeId)
    // Arena z naslova iz nastavitev projekta v seji, še preden se okno oglasi (sicer bi engine prve
    // sekunde spraševal privzeti 127.0.0.1:8080, ki je lahko druga Arena)
    const r = (this.session as { showfile?: { settings?: { resolume?: { host?: unknown; oscPort?: unknown; restPort?: unknown } } } } | null)?.showfile?.settings?.resolume
    if (r && typeof r.host === 'string' && r.host && Number.isInteger(r.oscPort) && Number.isInteger(r.restPort)) {
      this.osc.host = r.host; this.osc.port = r.oscPort as number   // osc.connect() spodaj ju uporabi
      this.rest.setBase(r.host, r.restPort as number)
    }
    this.rest.quiet = () => !this.scheduler.linkAllowed()
    openEventLog(appDataDir())
    this.scheduler.onEvent((channel, payload) => this.emit(channel, payload))
    this.scheduler.onStructureHint(() => this.compositionHint())
    this.scheduler.onDeckSwitch(() => this.gate.deckSwitched())
    this.scheduler.onTick(() => this.emit('engine:tick', this.state()))
    this.scheduler.start()
    this.osc.connect()
    this.pingTimer = setInterval(() => this.checkResolume(), 2000)  // also feeds the live state strip
    // Besedilo seje pripravljeno vnaprej (cachedJson): prvi zapis po zagonu sicer pretvori vse (65 ms
    // pri gostem showu), ravno ob prvem urejanju; ne med predvajanjem
    setTimeout(() => { if (this.session && !this.transport.playing) { try { cachedStringify(this.session) } catch { /* zapis bo poskusil sam */ } } }, 3000)
    // LTC from the app window's decoder: a window that hung or crashed sends no more frames and no
    // "lost": the transport must know it runs on its own clock (PLAY / STOP unlock). Vhod kartice: pomočnik, ki
    // ne pošilja več (naprava izklopljena), ne da sporočila "lost" (dekoder ne dobi zvoka)
    this.ltcWatch = setInterval(() => {
      if (this.nativeLtc.running && !this.nativeLostSent && performance.now() - this.nativeFrameAt > this.nativeLostMs + LTC_LOST_FALLBACK_MS) this.nativeLost()
      this.stopAtEnd()
      if (this.ltcSeenAt !== null && !this.ltcSignal) { this.ltcSeenAt = null; this.scheduler.notify() }
      const at = this.transport.ltcArrivedAt
      if (at === null || performance.now() - at < ((this.transport.freewheelFrames + 25) / this.transport.fps) * 1000) return
      console.warn('[engine] LTC frames stopped arriving: the timeline runs on its own clock')
      this.methods.sendLtcStop('lost')
    }, 250)
    this.checkResolume()
  }

  /** Receive every engine event (ticks, Resolume status, overrides, session changes). */
  addSink(sink: Sink): () => void {
    this.sinks.add(sink)
    return () => { this.sinks.delete(sink) }
  }

  emit(channel: string, payload: unknown) {
    for (const sink of this.sinks) { try { sink(channel, payload) } catch { /* a closed client */ } }
  }

  state() {
    return {
      frame: this.transport.now(), playing: this.transport.playing, fps: this.transport.fps,
      resolumeConnected: this.resolumeConnected,
      detached: this.scheduler.isDetached, ltcLed: this.ltcLed, ltcOff: this.ltcOff, relinkWaits: this.relinkWaits,
    }
  }

  // One poll at a time (a slow Resolume would else stack them, and an older answer could land
  // after a newer one), one download each: the composition is also the "is it there" check
  private polling = false
  private pollFails = 0
  private pollStartedAt = -Infinity
  private hintTimer: NodeJS.Timeout | null = null
  private hintWaiting = false
  private gate = new CompositionGate()   // mešanica dveh deckov med preklopom ne gre naprej
  private lastComp: Awaited<ReturnType<ResolumeRest['getComposition']>> = null   // zadnja ustaljena
  private pollCounts = true   // poizvedba, ki teče, šteje za redno (tudi če jo je sprožil namig)
  private disposed = false
  private async checkResolume(hint = false) {
    // Poizvedba, ki že teče, se je začela pred namigom: po njej še ena. Redna, ki pride med
    // poizvedbo na namig, to naredi za redno: namigi nikoli ne izrinejo rednih (Arena, ki se zapira,
    // lahko po WebSocketu še pošilja, REST pa ne odgovarja več: WebSocket se mora vseeno zapreti)
    if (this.polling) { if (hint) this.hintWaiting = true; else this.pollCounts = true; return }
    this.polling = true
    this.pollCounts = !hint
    try {
      const polledAt = Date.now(), startedAt = performance.now()
      this.pollStartedAt = startedAt
      const comp = await this.rest.probe()
      const ok = !!comp
      // Poizvedba na namig, ki ni uspela, ne šteje: ali je Arena tam, povedo samo redne
      if (!ok && !this.pollCounts) return
      if (ok !== this.resolumeConnected) {
        this.resolumeConnected = ok
        this.emit('resolume:status', { connected: ok })
      }
      // Povezave z Areno (WebSocket, sprotno branje) samo, dokler odgovarja: Arena, ki se zapira,
      // čaka na odjemalce. Ena neuspela poizvedba (zasedena Arena, motnja) še ne zapre ničesar,
      // dve zapored ja; med predvajanjem se nič ne zapre (Scheduler.linkAllowed).
      this.pollFails = ok ? 0 : this.pollFails + 1
      if (ok || this.pollFails >= 2) this.scheduler.noteArena(ok, startedAt)
      if (comp) {
        if (this.gate.accept(comp, startedAt, performance.now())) this.applyComposition(comp, polledAt, startedAt)
        else {
          // Deck se še nalaga. Kateri je izbran, je res že zdaj (star podatek bi cue sprožil na
          // napačnem decku); clipi in parametri šele, ko se ustali: beremo kmalu znova
          this.noteDecks(comp, polledAt)
          this.compositionHint()
        }
      }
    } finally {
      this.polling = false
      if (this.hintWaiting) { this.hintWaiting = false; this.compositionHint() }
    }
  }

  // Arena je po WebSocketu poslala velik izpis (kompozicijo pošlje ob povezavi in ob spremembi
  // strukture: layer dodan, premaknjen, zbrisan): kompozicijo preberemo takoj, ne šele čez do 2 s.
  // Engine do takrat pošilja na stara mesta layerjev. Največ ena taka poizvedba na HINT_POLL_MS,
  // in samo, dokler Arena odgovarja.
  private compositionHint() {
    if (this.hintTimer || !this.resolumeConnected || this.disposed) return
    const wait = Math.max(0, HINT_POLL_MS - (performance.now() - this.pollStartedAt))
    this.hintTimer = setTimeout(() => { this.hintTimer = null; void this.checkResolume(true) }, wait)
  }

  private applyComposition(comp: NonNullable<Awaited<ReturnType<ResolumeRest['getComposition']>>>, polledAt: number, startedAt: number) {
    // Najprej mesta layerjev in clipov: vse, kar engine pošlje od zdaj, gre na mesta te kompozicije
    this.lastComp = comp
    this.scheduler.noteLayout(comp, startedAt)
    // Pred oddajo: layer, na katerem ta hip velja lastni čas reza, v odgovoru kaže svoj čas prehoda
    this.scheduler.noteLayerTransitions((comp as any).layers ?? [], polledAt)
    this.emit('resolume:compositionUpdate', comp)
    // Decki pred stanji clipov: stanja se berejo glede na deck, ki ga kaže TA kompozicija. Prej je
    // prva poizvedba po tem, ko je operater odprl drug deck, clip timelinea imela za odklopljen
    // (v kompoziciji ga ni več) in engine je layer spustil: clip se ob svojem koncu ni več ugasnil
    this.noteDecks(comp, polledAt)
    this.scheduler.noteClipStates((comp as any).layers ?? [], polledAt)
    this.scheduler.settleShownClips((comp as any).layers ?? [], polledAt)
    const tc = (comp as any).tempocontroller?.tempo
    this.scheduler.setArenaTempo(tc?.id != null ? { id: tc.id, value: Number(rv(tc, 0)) } : null)
  }

  private noteDecks(comp: NonNullable<Awaited<ReturnType<ResolumeRest['getComposition']>>>, polledAt: number) {
    this.scheduler.setDecks((comp.decks ?? []).map(d => ({ id: d.id, name: rv(d.name, ''), selected: !!rv(d.selected, false) })), polledAt)
  }

  loadShow(show: Show) {
    // A malformed timeline would throw in the tick, every tick: the engine keeps the last good one
    if (!isValidShow(show)) { console.warn('[engine] invalid timeline refused'); return this.currentShow }
    const was = this.relinkWaits, off = this.ltcOff
    this.currentShow = show
    if (!isLtcSource(show.clock.source)) { this.ltcOff = false; this.transport.coasting = false }   // ura je notranja: LTC, ki se vrne, ga ne ustavi
    if (was !== this.relinkWaits || off !== this.ltcOff) this.scheduler.notify()   // stoječ timeline ne tika: gumb RELINK izve tu
    // Every edit loads the show again: the OSC socket is only renewed when the address changes
    if (show.resolume.host !== this.osc.host || show.resolume.oscPort !== this.osc.port) this.osc.connect(show.resolume.host, show.resolume.oscPort)
    // Arena na drugem naslovu: tudi WebSocket (sicer je ostal na starem, dokler se steze niso spremenile)
    const moved = show.resolume.host !== this.rest.host || show.resolume.restPort !== this.rest.port
    this.rest.setBase(show.resolume.host, show.resolume.restPort)
    if (moved) this.scheduler.reconnectWs()
    this.scheduler.loadShow(show)
    return show
  }

  // Transport moves are announced, so the UI that plays the audio track follows a move
  // made on another UI (a tablet pressing Play)
  private transportCmd(cmd: 'play' | 'stop' | 'locate', from?: string) {
    this.scheduler.notify()
    this.emit('transport:cmd', { cmd, frame: this.transport.now(), playing: this.transport.playing, from: from ?? null })
    return null
  }

  private setSession(data: Session, from?: string, baseRev?: number) {
    // Based on an older revision: refused, the UI takes the current session instead
    if (baseRev != null && baseRev !== this.rev && this.session) return { ok: false, rev: this.rev, data: this.session }
    // Unchanged entries come as references to this revision's (sessionDelta.ts)
    const rundown = applyDelta(data?.rundown, baseRev === this.rev ? this.session?.rundown as RundownEntry[] : null)
    if (!rundown || !isValidRundown(rundown)) return { ok: false, rev: this.rev, data: this.session }
    this.session = { ...data, rundown }
    this.noteSessionActive(data?.activeId)
    const prevRev = this.rev
    this.rev++
    // Passed on as it came: the other UIs hold prevRev, or read the whole session
    // `from` first: a page recognizes its own echo from the start of the text without parsing it
    this.emit('session:changed', { from: from ?? null, rev: this.rev, prevRev, data })
    const result = { ok: true, rev: this.rev }
    if (this.sessionTimer) return result
    this.sessionTimer = setTimeout(() => this.flushSession(), SESSION_WRITE_MS)
    return result
  }

  // Pisanje seje je asinhrono (F2): sinhroni zapis je ustavil tick enginea. Hkrati teče največ
  // eno pisanje; sprememba med njim se zapiše takoj za njim. Ob izhodu (sync) se zapiše takoj, in
  // pisanje, ki je bilo še na poti, potem ne preimenuje svoje starejše vsebine čez novejšo.
  private sessionWriting = false
  private sessionWriteAgain = false
  private sessionSyncWritten = false
  // Izid zapisa seje oknu (opozorilo v vrstici zdravja): seja, ki je ni na disku, po sesutju izgine
  private sessionError: string | null = null
  private sessionWritten(e: unknown) {
    const error = e ? String((e as Error).message ?? e) : null
    if (error !== this.sessionError) logEvent(error ? `session not saved: ${error}` : 'session saved again')
    if (error || this.sessionError) this.emit('session:written', { error })
    this.sessionError = error
  }
  flushSession(sync = false) {
    if (this.sessionTimer) { clearTimeout(this.sessionTimer); this.sessionTimer = null }
    if (!this.session) return
    if (sync) {
      try {
        const tmp = `${this.sessionFile}.tmp`
        fs.writeFileSync(tmp, cachedStringify(this.session))
        fs.renameSync(tmp, this.sessionFile)
        this.sessionSyncWritten = true
      } catch (e) { this.sessionWritten(e) }
      return
    }
    if (this.sessionWriting) { this.sessionWriteAgain = true; return }
    this.sessionWriting = true
    const tmp = `${this.sessionFile}.async.tmp`
    let text: string
    try { text = cachedStringify(this.session) } catch (e) { this.sessionWriting = false; this.sessionWritten(e); return }
    fs.promises.writeFile(tmp, text)
      // Preimenovanje sinhrono takoj po preverjanju: zapis ob izhodu ne more priti vmes
      .then(() => { if (this.sessionSyncWritten) fs.unlinkSync(tmp); else fs.renameSync(tmp, this.sessionFile) })
      .then(() => this.sessionWritten(null), e => this.sessionWritten(e))
      .finally(() => {
        this.sessionWriting = false
        if (this.sessionWriteAgain && !this.sessionSyncWritten) { this.sessionWriteAgain = false; this.flushSession() }
      })
  }

  // Zapisi iste datoteke gredo eden za drugim (⌘S hkrati z autosave: dva asinhrona zapisa v isti
  // .tmp sta datoteko pokvarila), vsak v svojo začasno datoteko
  private showfileQueue = new Map<string, Promise<unknown>>()
  private showfileTmpSeq = 0
  private writeShowfile(file: string, data: unknown): Promise<{ ok: boolean; savedAt?: number; error?: string }> {
    if (!isShowfilePath(file) || !isShowfile(data)) return Promise.resolve({ ok: false, error: 'not a showfile' })
    // Besedilo zdaj (vsebina tega klica), pisanje v vrsti
    let text: string
    try { text = cachedStringify(data) } catch (e) { return Promise.resolve({ ok: false, error: String((e as Error).message ?? e) }) }
    const run = async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.${++this.showfileTmpSeq}.tmp`
        // Brez zamikov in s predpomnilnikom (F2): nespremenjeni timelinei so že besedilo seje
        await fs.promises.writeFile(tmp, text)
        await fs.promises.rename(tmp, file)
        return { ok: true, savedAt: Date.now() }
      } catch (e) { return { ok: false, error: String((e as Error).message ?? e) } }
    }
    const prev = this.showfileQueue.get(file) ?? Promise.resolve()
    const p = prev.then(run, run)
    this.showfileQueue.set(file, p)
    p.finally(() => { if (this.showfileQueue.get(file) === p) this.showfileQueue.delete(file) })
    return p
  }

  /** Calls the UI makes, by name (Electron IPC and the web RPC use the same names). */
  readonly methods: Record<string, (...args: any[]) => unknown> = {
    // Že teče (dva pritiska, zapoznel ukaz s tablice): nov začetek bi pesem vrnil tja, kjer je začela
    play: (from?: string) => {
      if (this.scheduler.isDetached) this.playUnlinked()
      else if (!this.transport.playing) { this.transport.play(); this.recallIfDue() }
      return this.transportCmd('play', from)
    },
    // LTC vodi: Stop bi držal samo do naslednje sličice. Gumbi so zaklenjeni, tu za okno ali tablico z zapoznelim stanjem
    stop: (from?: string) => {
      if (this.ltcLed) { this.scheduler.notify(); return null }
      this.heldAt = null
      this.transport.stop()
      return this.transportCmd('stop', from)
    },
    // Med UNLINK se premakne samo playhead (v Areno ne gre nič): od tam nadaljuje PLAY
    locate: (frame: number, from?: string) => {
      this.heldAt = null
      this.transport.locate(frame)
      if (this.scheduler.isDetached) this.recallDue = true; else this.recallIfDue()
      return this.transportCmd('locate', from)
    },
    // The emergency switch (timecode gone wrong): the timeline stops and lets go of Arena, whose
    // clips play on as they are. Any UI may call it (show view, mini window, tablets); it lasts
    // until Re-attach or another timeline is selected (GO, a card, Follow TC), which works as usual.
    setDetached: (on: boolean, from?: string) => {
      // The same button toggles: a "did it register?" second tap right after UNLINK must not
      // relink onto the timecode that went wrong
      if (!on && (this.scheduler.isDetached || this.ltcOff) && performance.now() - this.detachedAt < RELINK_GUARD_MS) return this.transportCmd('stop', from)
      // Brez signala RELINK nima česa ujeti: timeline bi obstal in ustavil clipe. Brez LTC gre naprej PLAY.
      // Brez ukaza stop: pesem, ki teče po PLAY, teče naprej
      if (!on && this.relinkWaits) { this.scheduler.notify(); return null }
      if (on && !this.scheduler.isDetached) this.detachedAt = performance.now()
      if (on) {
        this.cancelPendingRec()      // UNLINK ne začne snemanja
        if (!this.scheduler.isDetached) this.heldAt = this.transport.playing ? { sec: this.transport.now() / this.transport.fps, at: performance.now() } : null
        this.scheduler.detach()      // first: the stop below must not pause the clips
        this.transport.clearLtc()
        this.transport.stop()
        console.warn(`[engine] timeline detached${from ? ` by ${from}` : ''}`)
      } else if (this.scheduler.isDetached) { this.scheduler.attach(); this.scheduler.retakeTempo() }
      this.ltcOff = false; if (!on) this.heldAt = null   // po RELINK LTC prevzame z naslednjo sličico
      return this.transportCmd('stop', from)
    },
    getState: () => this.state(),
    ltcNativeInputs: () => listInputs(),
    // Velikost in čas spremembe zvočne datoteke: ključ predpomnilnika dekodiranega zvoka v oknu
    // (datoteka, zamenjana na disku, se naloži znova)
    audioFileStat: async (file: string) => {
      if (typeof file !== 'string' || !/\.(wav|mp3|ogg|flac|m4a|aac|aif|aiff|opus)$/i.test(file)) return null
      try { const st = await fs.promises.stat(file); return { size: st.size, mtimeMs: Math.round(st.mtimeMs) } } catch { return null }
    },
    ltcNativeStart: (uid: string, channel: number, fps: number, lostMs: number) => {
      if (typeof uid !== 'string' || !Number.isInteger(channel) || channel < 0) return null
      // Nov zagon (ne isti vhod znova): Follow TC in "outside" začneta znova, kot v oknu
      if (!this.nativeLtc.isInput(uid, channel)) { this.ltcFollower.reset(); this.nativeLostSent = true; this.nativeLostMs = Number(lostMs) || 400 }
      this.nativeLtc.start(uid, channel, Number(fps) || 25, this.nativeLostMs)
      return null
    },
    // Samo fps: čas izgube določa engine sam (freewheel izbranega timelinea)
    ltcNativeSet: (opts: { fps?: number }) => { if (opts?.fps) this.nativeLtc.set({ fps: opts.fps }); return null },
    ltcNativeStop: () => {
      this.nativeLtc.stop()
      this.cancelPendingRec()
      return null
    },
    recordStart: () => this.recorder.start(),
    recordStop: () => {
      // Preklican začetek ni več oborožen: naslednja sličica LTC bi ga sicer sprožila znova, preden okno objavi svoje stanje
      if (this.cancelPendingRec()) this.arenaRec = { ...(this.arenaRec as object), armed: false }
      this.recorder.stop()
      return null
    },
    arenaRecPublish: (state: unknown) => { this.arenaRec = state; this.emit('arena:rec', state); return null },
    arenaRecGet: () => this.arenaRec,
    clockPublish: (status: unknown) => { this.clockStatus = status; this.emit('clock:status', status); return null },
    // The incoming LTC as the window decodes it, every frame (also when it isn't this
    // timeline's): the mini window and tablets show which timecode is coming in
    ltcTcPublish: (tc: string, input: string) => {
      if (typeof tc !== 'string' || tc.length > 16) return null
      this.noteLtc()
      this.emit('ltc:tc', { tc, input: input === 'b' ? 'b' : 'a' })
      return null
    },
    clockGet: () => this.clockStatus,
    // A tablet / phone asks the app window to do what only it can ('arenaRec', 'play' armed)
    remoteCommand: (cmd: string, from?: string) => { this.emit('remote:cmd', { cmd, from: from ?? null }); return null },

    loadShowDirect: (show: Show, seq?: number) => {
      const r = this.loadShow(show)
      this.showSeq = r === show && typeof seq === 'number' ? seq : null
      // Ne cel show nazaj: pri gostem showu je bilo to 5 MB kopije za odgovor, ki ga nihče ne bere
      return { ok: r === show }
    },
    // Samo spremembe od zadnjega, kar je to okno poslalo (seq): nespremenjene steze in lane ostanejo
    // enginovi objekti, zato se njihove točke ne razčlenijo znova (F2: gost show 55-60 ms na urejanje)
    loadShowDelta: (sent: unknown, baseSeq: number, seq: number) => {
      if (this.showSeq === null || baseSeq !== this.showSeq || !this.currentShow) return { ok: false }
      const show = applyShowDelta(sent, this.currentShow) as Show | null
      if (!show || this.loadShow(show) !== show) { this.showSeq = null; return { ok: false } }
      this.showSeq = seq
      return { ok: true }
    },
    // Another timeline selected: loaded, stopped and at its start in one step, so the locate
    // recalls the new timeline's state (not the old one's), also when the playhead was at 0
    // entryId (F5c): kateri vnos rundowna je to; engine po njem ve, kateremu timelineu pripada LTC
    // z vhoda kartice (tablica brez njega: velja activeId seje, ko pride)
    selectShow: (show: Show, from?: string, entryId?: string) => {
      if (!isValidShow(show)) return null   // refused: the running timeline goes on as it was
      this.activeEntryId = typeof entryId === 'string' ? entryId : null
      this.showSeq = null
      this.cancelPendingRec()   // začetek snemanja je veljal za prejšnji timeline
      this.transport.stop()
      this.ltcOff = false; this.heldAt = null; this.recallDue = false
      this.transport.clearLtc()   // mesto prejšnjega po LTC ne velja za ta timeline; naslednja sličica ga postavi znova
      this.scheduler.attach()   // after the emergency switch: the next timeline runs as usual
      this.loadShow(show)
      this.transport.locate(0)
      this.scheduler.recallNow()
      // Izbira s tablice: okno jo prevzame takoj. Sicer bi zanjo izvedelo šele iz seje, ki ob izpadu
      // povezave ne pride: engine bi vodil eno pesem, vsi zasloni bi kazali drugo
      if (from && from !== 'ltc' && this.activeEntryId) this.emit('ltc:follow', { id: this.activeEntryId, from })
      return this.transportCmd('locate', from)
    },
    sessionGet: () => this.session && { ...this.session, rev: this.rev },

    // Showfile on disk (only .rtshow files; not reachable from the tablet server)
    showfileDefaultPath: (name: string) => freeShowfilePath(showfilesDir(), name),
    showfileWrite: (file: string, data: unknown) => this.writeShowfile(file, data),
    // Showfile iz enginove kopije seje (F2): okno ne pošlje 5 MB prek IPC. Samo če ima engine
    // revizijo, ki jo okno pozna kot svojo zadnjo; sicer { stale: true } in okno pošlje podatke samo
    showfileWriteSession: (file: string, name: string, activeId: string, composition: string | undefined, rev: number) => {
      if (rev !== this.rev || !this.session) return { ok: false, stale: true }
      const s = this.session as Session & { showfile?: ShowfileMeta }
      const meta: ShowfileMeta = s.showfile ?? { name, path: file, autosave: false }
      return this.writeShowfile(file, showfileData(meta, name, s.rundown as RundownEntry[], activeId, composition))
    },
    // Renaming the showfile in the app renames its file (same folder, never over another file)
    showfileRename: (file: string, name: string) => {
      if (!isShowfilePath(file)) return { ok: false, path: file }
      const next = freeShowfilePath(path.dirname(file), name, file)
      if (next === file) return { ok: true, path: file }
      // V vrsti pisanja te poti: shranjevanje, ki še teče, bi sicer po preimenovanju znova ustvarilo
      // staro datoteko (ali pa preimenovanja ne bi bilo, ker prva datoteka še ni zapisana)
      const run = async () => {
        try {
          await fs.promises.rename(file, next)
          return { ok: true, path: next }
        } catch (e) {
          // Datoteke še ni (nikoli shranjena): nova pot velja, prvo shranjevanje gre tja
          return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, path: next } : { ok: false, path: file }
        }
      }
      const prev = this.showfileQueue.get(file) ?? Promise.resolve()
      const p = prev.then(run, run)
      this.showfileQueue.set(file, p)
      p.finally(() => { if (this.showfileQueue.get(file) === p) this.showfileQueue.delete(file) })
      return p
    },
    sessionSet: (data: Session, from?: string, baseRev?: number) => this.setSession(data, from, baseRev),

    // Kompozicija, ki jo okno prebere samo (zagon, timeline pride v ospredje), je lahko novejša od
    // zadnje redne poizvedbe: engine iz nje vzame mesta layerjev, da ni za oknom
    getComposition: async () => {
      let startedAt = performance.now(), polledAt = Date.now()
      let comp = await this.rest.getComposition()
      // Med preklopom decka počakamo na ustaljeno (dlje od običajnega preklopa), sicer zadnja
      // ustaljena: mešanico zapornica zadrži še dlje, okno je ne sme dobiti
      for (const t0 = startedAt; comp && !this.gate.accept(comp, startedAt, performance.now());) {
        if (startedAt - t0 > 3500) return this.lastComp
        await new Promise(r => setTimeout(r, 200))
        startedAt = performance.now(); polledAt = Date.now()
        comp = await this.rest.getComposition()
      }
      if (comp) {
        this.lastComp = comp
        this.scheduler.noteLayout(comp, startedAt)
        // Kot redna poizvedba: lastni čas reza, ki ta hip velja, okno vidi kot operaterjev čas layerja
        this.scheduler.noteLayerTransitions((comp as any).layers ?? [], polledAt)
      }
      return comp
    },
    getThumbnail: (layerId: number, clipId: number) => this.rest.getThumbnail(layerId, clipId),
    getLayerRaw: (layerIndex: number) => this.rest.readForWindow(`/composition/layers/${layerIndex}`),
    getGroupRaw: (groupIndex: number) => this.rest.readForWindow(`/composition/layergroups/${groupIndex}`),
    // By clip id: also reaches a clip of a deck Resolume isn't showing, while it is playing
    getClipById: (clipId: number) => this.rest.readForWindow(`/composition/clips/by-id/${clipId}`),
    getClipRaw: (layerIndex: number, clipIndex: number) =>
      this.rest.readForWindow(`/composition/layers/${layerIndex}/clips/${clipIndex}`),

    selectDeck: async (index: number) => {
      const ok = await this.rest.selectDeck(index)
      if (ok) this.scheduler.noteDeckSelected(index)
      return ok
    },
    setParamById: (id: number, value: number | string | boolean) => {
      this.scheduler.noteSent(id, value)  // inspector fader: the app's own change, not an operator override
      this.scheduler.noteAppSet(id, value)   // prehod layerja (chip v glavi): od zdaj njegov čas
      return this.rest.setParamById(id, value)
    },
    getParamById: (id: number) => this.rest.readForWindow(`/parameter/by-id/${id}`),
    // Several at once (a timeline switch): all requests in flight together. refs: which clip parameter
    // each id was. Clip skritega decka ima lahko mrtev id (404) ali vrednost ob ugasnitvi izgubi: engine
    // si vrnitev zapomni in jo naredi, ko je njegov deck naložen (id 0 = parameter, ki ga okno ne vidi)
    resetParams: async (ids: number[], refs?: (ParamRef | null)[]) => {
      for (const id of ids) if (id) this.scheduler.forgetParam(id)
      // A few at a time: they land together with the new timeline's first cues
      let ok = true, next = 0
      const worker = async () => {
        while (next < ids.length) {
          const i = next++, id = ids[i], ref = refs?.[i]
          // Playhead je že za prvo točko (skok sredi pesmi): parameter vodi steza novega timelinea, tudi
          // če se je že končala. Default bi pokazal layer, ki mora biti črn
          if (id && this.scheduler.keepDriven(id)) continue
          const done = id ? await this.rest.resetParam(id) : false
          // Steza novega timelinea je lahko vrednost poslala pred vrnitvijo: pošlje jo znova
          if (id) this.scheduler.forgetParam(id)
          if (ref) this.scheduler.oweReset(ref, done ? id : 0)
          if (!done) ok = false
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, ids.length) }, worker))
      return ok
    },
    setTargets: (map: Record<string, LaneTarget>) => { this.scheduler.setTargets(map); return null },
    reenableAutomation: (ids?: string[]) => { this.scheduler.reenable(ids); return null },
    setRecordParams: (targets: FreeTarget[]) => { this.scheduler.setRecordParams(targets); return null },
    setRecordArmed: (armed: boolean) => { this.scheduler.setRecordArmed(armed); return null },
    connectResolume: async (host: string, oscPort: number, restPort: number) => {
      this.osc.connect(host, oscPort)
      this.rest.setBase(host, restPort)
      this.scheduler.reconnectWs()
      this.resolumeConnected = await this.rest.ping()
      this.emit('resolume:status', { connected: this.resolumeConnected })
      // Redna poizvedba takoj: kompozicija v okno in povezave z Areno odprte (WebSocket, branje),
      // ne šele čez 2 s. Če ena že teče, pride naslednja sama.
      if (this.resolumeConnected) await this.checkResolume()
      return this.resolumeConnected
    },
    fireClip: (cue: ClipCue, layer: number) => { this.scheduler.fireClip(cue, layer); return null },

    // LTC timecode from the window's audio decoder (vhod okna). Med LTC z vhoda kartice teče samo ta:
    // dva vira bi se prepirala za transport
    // at: kdaj jo je okno dekodiralo (Date.now()). Okno, ki zastane, pošlje zaostale sličice naenkrat: brez
    // tega bi playhead za hip skočil nazaj in znova sprožil clipe
    sendLtcFrame: (ltcAbsFrame: number, at?: number) => {
      const age = typeof at === 'number' ? Date.now() - at : 0
      if (age >= 5000) return null   // zaostanek dolgo obvisnega okna: sveže sličice so tik za njim
      if (!this.nativeLtc.running) { this.noteLtc(); this.applyLtcFrame(ltcAbsFrame, age > 0 ? performance.now() - age : undefined) }
      return null
    },
    // lost: ni signala (kabel, ustavljen predvajalnik): timeline teče naprej na svojo uro. outside: timecode je
    // tu, a ni od tega timelinea: ustavi se, tudi če je po izgubi že tekel sam. Brez: LTC ni več vir ure
    sendLtcStop: (why?: 'lost' | 'outside') => {
      if (why !== 'outside') this.ltcSeenAt = null
      if (why === 'lost') this.transport.coastLtc()
      else { this.transport.clearLtc(); if (why === 'outside' && this.transport.coasting) this.transport.stop() }
      this.scheduler.notify()   // ticks only fire on frame changes: tell the UI the transport stopped
      return null
    },
  }

  /** Po izgubi LTC se timeline na koncu vsebine ustavi (predvajalnik se je ustavil, ker je pesem končana): sicer bi tekel
   *  v prazno in GO bi v SHOW zahteval dva pritiska. Clip brez dolžine igra naprej: takrat ne. */
  private stopAtEnd() {
    const show = this.currentShow
    if (!this.transport.coasting || !this.transport.playing || !show) return
    let end = contentEndFrames(show)
    const upTo = (l: { time: string }[] | undefined) => { for (const x of l ?? []) end = Math.max(end, smpteToFrames(x.time, show.frameRate)) }
    for (const t of show.tracks) {
      if (t.type === 'layer' && t.clips.some(c => smpteToFrames(c.duration, show.frameRate) <= 0)) return
      if (t.type === 'layer' || t.type === 'group') for (const a of t.automations) upTo(a.keyframes)
      else upTo(t.type === 'trigger' ? t.events : t.keyframes)
    }
    upTo(show.tempoMap)
    if (!end || this.transport.now() < end) return
    this.transport.stop()
    this.scheduler.notify()
  }

  /** PLAY po UNLINK: timeline spet prevzame Areno in teče na notranjo uro; LTC, ki je šel narobe, čaka na RELINK. */
  private playUnlinked() {
    const h = this.heldAt; this.heldAt = null
    this.transport.locate(h ? Math.round((h.sec + (performance.now() - h.at) / 1000) * this.transport.fps) : this.transport.now())
    this.ltcOff = isLtcSource(this.currentShow?.clock.source)
    this.scheduler.attach(); this.scheduler.retakeTempo()
    this.transport.play()
    // Kar bi se medtem zgodilo (konec clipa, konec prehoda): celo stanje na tem mestu, kot ob skoku
    this.recallDue = false; this.scheduler.recallNow()
  }

  private applyLtcFrame(ltcAbsFrame: number, at?: number) {
    const show = this.currentShow
    if (!show || typeof ltcAbsFrame !== 'number' || this.scheduler.isDetached || this.ltcOff) return   // NaN arrives as null over JSON
    if (!isLtcSource(show.clock.source)) return
    const offsetFrame = smpteToFrames(show.clock.offset || '00:00:00:00', this.transport.fps)
    // A malformed offset gives NaN: the transport ignores it (it would break the tick)
    this.transport.setLtcFrame(Math.max(0, ltcAbsFrame - (Number.isFinite(offsetFrame) ? offsetFrame : 0)), at)
    this.recallIfDue()
  }

  /** activeId iz seje: šteje samo sprememba (starejša seja na poti ne povozi izbire, ki je že tu). */
  private noteSessionActive(id: unknown) {
    if (typeof id !== 'string' || id === this.sessionActiveId) return
    this.sessionActiveId = id
    this.activeEntryId = id
  }

  private projectSettings(): ProjectSettings | null {
    return completeSettings((this.session as { showfile?: { settings?: Partial<ProjectSettings> } } | null)?.showfile?.settings)
  }

  // ── LTC z vhoda kartice (F5c) ──────────────────────────────────────────────
  // Isto pravilo kot okno za vhod okna (shared/ltcFollow.ts): Follow TC, "outside", REC ARENA, izguba.
  // Sličica nosi čas zajema (ltc-native.ts), zato zasedena zanka ali okno ne premakneta časa.
  private onNativeLtc(m: NativeLtcMsg) {
    if ('error' in m) { this.emit('ltc:native', m); return }
    if ('lost' in m) { this.nativeLost(); return }
    // Brez seje (okno se še ni oglasilo) samo naloženi timeline
    const show = this.currentShow
    const activeId = () => this.activeEntryId ?? this.sessionActiveId ?? ''
    const rundown = (this.session?.rundown as RundownEntry[] | undefined)
      ?? (show ? [{ id: activeId(), type: 'show', show, filePath: null, dirty: false, color: '', notes: '' } as RundownEntry] : [])
    this.nativeFrameAt = performance.now()
    this.noteLtc()
    this.nativeLostSent = false
    const settings = this.projectSettings()
    const decide = () => {
      const sh = this.currentShow
      const fps = sh?.frameRate ?? this.transport.fps
      const rec = this.arenaRec as { armed?: unknown; state?: unknown } | null
      const input = decodedLtcInput(rundown, sh?.clock.source)
      return this.ltcFollower.frame(m.hh, m.mm, m.ss, m.ff, {
        rundown, activeId: activeId(), activeShow: sh,
        input, offset: (input === 'b' ? settings?.ltcB : settings?.ltcA)?.offset, fps, freewheelFrames: sh?.clock.freewheelFrames ?? 5,
        followTc: !!settings?.followTc, detached: this.scheduler.isDetached || this.ltcOff,
        recArmedIdle: rec?.armed === true && rec.state === 'idle' && !this.recTimer, now: performance.now(),
      })
    }
    let d = decide()
    // Follow TC: engine izbere timeline sam (naloži, ustavi, na 0) in to pove oknom; ista sličica ga
    // potem že poganja (brez čakanja na naslednjo)
    if (d.follow && settings) {
      const entry = rundown.find(e => e.id === d.follow && e.type === 'show')
      if (entry && entry.type === 'show') {
        this.methods.selectShow(withProject(entry.show, settings), 'ltc', entry.id)
        this.emit('ltc:follow', { id: entry.id })
        d = decide()
      }
    }
    // Od zajema sličice je že minilo nekaj časa (cev, zasedena zanka): toliko prej
    if (d.recInMs !== null) this.startRecOnLtc(Math.max(0, d.recInMs - (m.at !== undefined ? performance.now() - m.at : 0)))
    if (d.frame !== null) this.applyLtcFrame(d.frame, m.at)
    else if (d.stop) this.methods.sendLtcStop('outside')
    if (d.lostAfterMs !== this.nativeLostMs) { this.nativeLostMs = d.lostAfterMs; this.nativeLtc.set({ lostMs: d.lostAfterMs }) }
    const input = decodedLtcInput(rundown, this.currentShow?.clock.source)
    this.emit('ltc:tc', { tc: d.tc, input })
    this.emit('ltc:native', { hh: m.hh, mm: m.mm, ss: m.ss, ff: m.ff, df: m.df, fps: m.fps, outside: d.outside, lostAfterMs: d.lostAfterMs })
  }

  // Signal izgubljen (dekoder po zvočni uri ali rezerva v ltcWatch): timeline teče naprej na svojo uro
  private nativeLost() {
    if (this.nativeLostSent) return
    this.nativeLostSent = true
    this.methods.sendLtcStop('lost')
    this.emit('ltc:native', { lost: true })
  }

  // REC ARENA na timelineu z LTC: ukaz za snemanje pošlje engine ob pravem času (ne okno, ki je lahko
  // zasedeno); okno dobi stanje ('starting', potem izid) in ga objavi kot doslej
  private startRecOnLtc(inMs: number) {
    if (this.recTimer || performance.now() - this.recFiredAt < 3000) return
    this.arenaRec = { ...(this.arenaRec as object), state: 'starting' }
    this.emit('ltc:rec', { phase: 'starting' })
    this.recTimer = setTimeout(() => {
      this.recTimer = null
      this.recFiredAt = performance.now()
      this.recorder.start().then(r => this.emit('ltc:rec', { phase: 'started', ...r }),
        e => this.emit('ltc:rec', { phase: 'started', ok: false, file: null, error: String(e) }))
    }, inMs)
  }

  /** Začetek snemanja, ki še čaka na začetni TC, je preklican (Stop, UNLINK, drug timeline, vhod ugasnjen):
   *  brez tega je Arena snemala, aplikacija pa kazala, da ne. Okno ne sme ostati v "starting". */
  private cancelPendingRec(): boolean {
    if (!this.recTimer) return false
    clearTimeout(this.recTimer); this.recTimer = null
    this.arenaRec = { ...(this.arenaRec as object), state: 'idle' }
    this.emit('ltc:rec', { phase: 'cancelled' })
    return true
  }

  /** Before quitting: clips the engine paused play on again (at most `ms` waiting for Resolume). */
  releaseClips(ms = 500): Promise<unknown> {
    // Tudi layerji, ki jim rez ta hip drži lasten čas prehoda, dobijo svojega nazaj
    return Promise.race([Promise.all([this.scheduler.restoreAllClips(), this.scheduler.restoreTransitions()]), new Promise(r => setTimeout(r, ms))])
  }

  dispose() {
    this.nativeLtc.stop()
    if (this.recTimer) clearTimeout(this.recTimer)
    this.recorder.dispose()
    clearInterval(this.pingTimer)
    clearInterval(this.ltcWatch)
    this.disposed = true
    if (this.hintTimer) { clearTimeout(this.hintTimer); this.hintTimer = null }
    this.flushSession(true)
    void this.scheduler.restoreAllClips()   // usually done by releaseClips() already
    void this.scheduler.restoreTransitions()
    this.scheduler.stop()             // tudi WebSocket: odjave, close, po 300 ms zaprt v vsakem primeru
    this.rest.quiet = () => true      // okno, ki se zapira, Arene ne sprašuje več
    this.osc.close()
  }
}
