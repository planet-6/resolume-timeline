import { Transport, smpteToFrames } from './transport'
import { OscClient } from './osc-client'
import { ResolumeRest } from './resolume-rest'
import { ResolumeWs } from './resolume-ws'
import { logEvent } from './event-log'
import { isLocked } from '../shared/lock'
import type { Show, LayerTrack, GroupTrack, TriggerTrack, AutomationTrack, AutomationSubTrack, CueEvent, LaneKind, ClipCue, ParamRef } from '../shared/show'
import { frameKeyframes, lowerBound, sampleLane } from '../shared/automation'
import { toRestValue, normalize, resolveRef, sameRef, type LaneTarget, type FreeTarget } from '../shared/paramTree'
import { byLaneAge } from '../shared/clipLanes'
import { rv, layerTransitionParam } from '../shared/resolume'
import { continuesFrom, mediaStartOf, sameClipName, cutBefore, xfadeSeconds } from '../shared/cues'
import { beatsAtFrame, tempoAt, tempoChangeFrames, tempoMapOf, type TempoMap } from '../shared/tempo'

export type { LaneTarget, FreeTarget }

const SEEK_THRESHOLD = 30
const ECHO_MS = 600        // how long a value we sent may still come back from Resolume
// AUTO-KEY: Arena, ki zastane (nalaganje clipa), vrne naše vrednosti pozneje. Do prvega dotika po
// skoku natanko taka vrednost še vedno ni premik (sicer bi premik playheada sam zapisal točko)
const LATE_ECHO_MS = 3000
// Med nalaganjem decka Arena branje odgovori takoj, naš zapis pa obdela do 200 ms pozneje (izmerjeno
// 26. 12.): odgovor na poizvedbo tako kmalu po našem pošiljanju je lahko še stara vrednost
const STALE_READ_MS = 300
const QUIET_MS = 600       // AUTO-KEY, parameter brez steze: toliko mora mirovati, preden premik šteje za roko
const HAND_MS = 300        // ... in toliko po premiku drugega parametra ta ne začne nove steze (povezan z njim)
const FREE_STEP = 1e-4     // ... in najmanjši premik (delež razpona), ki naredi stezo
const AUTOMATION_MS = 16   // playing: lanes are sampled and sent this often (≈ 60 a second)
const AUTOMATION_STEP = 1e-5   // smallest change sent (normalised; 0.3 px of Position X)
const RELEASE_MS = 600     // REC: no operator change for this long = parameter released
const RETURN_OWED_MS = 30000   // vrnitev na deck, ki ni uspela (Arena je izginila): še tako dolgo jo poskusimo
const RECORD_MS = 40       // REC: at most one keyframe per lane per 40 ms (one frame at 25 fps)
const PREROLL_MS = 150     // cross-deck cues: deck switch starts this early (deck load ~100 ms)
const DRIFT_FRAMES = 2            // drift guard: a playing clip further off than this is corrected
const DECK_LOAD_MS = 2000        // toliko čaka connect, da Arena naloži deck (izmerjeno 100 do 300 ms)
const AIR_CHECK_MS = 200         // med predvajanjem: ali clip pod playheadom v Areni res igra (superviseClips)
const AIR_GRACE_MS = 400         // toliko časa ima connect, da se v Areni pokaže
const PRIME_MS = 400             // priprava clipa pred connectom sme trajati največ toliko (sicer 1-5 ms)
const AIR_TRIES = 3              // toliko ponovnih connectov na cue, potem do skoka ali Play nič več
const DRIFT_CHECK_MS = 2000       // ... checked this often (and after any small jump of the clock)
const TAKEOVER_FRAMES = 2         // a clip starting this soon after the previous one ends replaces it (no clear)
const AWAY_RESTORE_MS = 150      // a prepared connect puts the clip's playmodeaway back after this
const LINK_AFTER_CONNECT_MS = 30   // Resolume restarts a clip on connect; position it after that (~10 ms measured)
const TEMPO_RAMP_MS = 40          // tempo med prehodom gre v Areno največ tako pogosto (25 na sekundo)
const TEMPO_JUMP_BPM = 0.5        // večja sprememba (korak) gre takoj
const TEMPO_STOPPED_MS = 250      // ustavljeno: tempo na playheadu gre z zakasnitvijo (scrub ne utripa)
const TEMPO_EPS = 0.01            // manjša razlika ni sprememba (zaokroževanje Arene)
// Lastni prehod reza (ClipCue.xfade): čas gre v Areno toliko pred rezom. Connect gre po OSC, čas
// po REST: med kanaloma vrstni red ni zagotovljen, zato čas ne gre hkrati s connectom
const XFADE_LEAD_MS = 200
const XFADE_SETTLE_MS = 500       // toliko po koncu mešanja se vrne prehod layerja
const XFADE_POLL_GUARD_MS = 200   // poizvedba, začeta prej kot toliko po našem pošiljanju, kaže staro vrednost
const XFADE_EPS = 0.005           // sekunde: manjša razlika ni sprememba
const BOOT_ASK_MAX = 48            // zagon sredi showa: največ toliko clipov drugih deckov vprašamo po id-ju
// Naslov OSC, ki nosi mesto layerja ali skupine (stare steze brez `ref`)
const LAYER_ADDR = /^\/composition\/layers\/(\d+)(?=\/)/
const GROUP_ADDR = /^\/composition\/groups\/(\d+)(?=\/)/
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Equal within half a percent of the range (Resolume rounds floats), exact for discrete values
function sameValue(a: number | string | boolean, b: number | string | boolean, t: LaneTarget, tol = 0.005): boolean {
  if (typeof a === 'number' && typeof b === 'number')
    return Math.abs(a - b) <= Math.max(1e-6, tol * Math.abs((t.max ?? 1) - (t.min ?? 0)))
  return a === b
}

// Layers inside a muted group are muted too
function mutedGroupIds(show: Show): Set<number> {
  return new Set(show.tracks.filter(t => t.type === 'group' && (t as GroupTrack).muted)
    .map(t => (t as GroupTrack).resolumeGroupId))
}
const isMuted = (lt: LayerTrack, mutedGroups: Set<number>) =>
  !!lt.muted || (lt.groupId !== undefined && mutedGroups.has(lt.groupId))
const follows = (cue: ClipCue) => cue.follow !== false
// What of a cue decides how it is linked: an edit of these while stopped links it again
const linkSig = (cue: ClipCue) => `${cue.id}|${follows(cue)}|${mediaStartOf(cue)}|${cue.time}`

// The clip a layer shows at frame T: the last one started, while its duration runs
// (trigger-only clips, duration 0, until the next one)
function clipAt(lt: LayerTrack, T: number, fps: number): ClipCue | null {
  let best: ClipCue | null = null, bestF = -1
  for (const c of lt.clips) {
    const f = smpteToFrames(c.time, fps)
    if (f <= T && f > bestF) { best = c; bestF = f }
  }
  if (!best) return null
  const dur = smpteToFrames(best.duration, fps)
  return dur === 0 || T < bestF + dur ? best : null
}

// Where a cue's media should be at a playhead frame, from its clip's JSON: time since the cue's
// start plus its media start, × speed, inside in/out per play mode. null = not positioned
// (BPM Sync transport, Random play mode).
function mediaMsAt(cue: ClipCue, c: any, frame: number, fps: number): number | null {
  if (rv(c.transporttype, 'Timeline') !== 'Timeline') return null
  const pos = c.transport.position, ctl = c.transport.controls
  const ms = ((frame - smpteToFrames(cue.time, fps) + mediaStartOf(cue)) / fps) * 1000 * Number(rv(ctl?.speed, 1))
  return mediaPosition(Math.max(0, ms), Number(pos.in ?? pos.min ?? 0), Number(pos.out ?? pos.max ?? 0), String(rv(ctl?.playmode, 'Loop')))
}

// Where a clip's media is after `ms` of playing, per Resolume play mode (in..out range)
function mediaPosition(ms: number, inMs: number, outMs: number, mode: string): number | null {
  const len = outMs - inMs
  if (!(len > 0)) return null
  if (mode === 'Random') return null
  if (mode === 'Loop') return inMs + (ms % len)
  if (mode === 'Bounce') { const p = ms % (2 * len); return inMs + (p < len ? p : 2 * len - p) }
  return inMs + Math.min(ms, len)   // play once: holds / clears at the end
}

// Sličice časov clipov in dogodkov, predpomnjene po objektu (urejanje naredi nove objekte): tick
// jih je vsako sličico razčlenil znova (F2: 0,25 ms na sličico pri 333 clipih)
const frameCache = new WeakMap<object, { fps: number; t: number; d: number }>()
function cachedFrames(o: { time: string; duration?: string }, fps: number) {
  let c = frameCache.get(o)
  if (!c || c.fps !== fps) {
    c = { fps, t: smpteToFrames(o.time, fps), d: o.duration ? smpteToFrames(o.duration, fps) : 0 }
    frameCache.set(o, c)
  }
  return c
}
const timeF = (o: { time: string; duration?: string }, fps: number) => cachedFrames(o, fps).t
const durF_ = (o: { time: string; duration?: string }, fps: number) => cachedFrames(o, fps).d

// Ima layer kak rez z lastnim prehodom (ClipCue.xfade)? Po seznamu clipov (urejanje naredi novega).
// Layer brez njih ne dobi ničesar od spodnjega: ne naročila na WebSocketu ne pošiljanja
const xfadeCache = new WeakMap<ClipCue[], boolean>()
function hasXfade(clips: ClipCue[]): boolean {
  let v = xfadeCache.get(clips)
  if (v === undefined) { v = clips.some(c => c.xfade !== undefined); xfadeCache.set(clips, v) }
  return v
}

// Prehod enega layerja v Areni (layer.transition.duration, sekunde) in kaj engine z njim počne.
// `base` je layerjev čas (operaterjev: Arena ali chip v glavi layerja), `sent` lastni čas reza, ki
// ta hip velja v Areni namesto njega (null = v Areni je base).
interface LayerTransition {
  id: number             // id parametra
  base: number
  sent: number | null
  // Zadnji lastni čas, za katerega poizvedba kompozicije še ni potrdila, da ga v Areni ni več.
  // Taka vrednost nikoli ne postane `base` (PUT, ki ni prišel, odmev, ki zamuja): poizvedba, ki jo
  // še vidi, pošlje base znova
  stale: number | null
  cueId: string | null   // rez (id clipa in njegov xfade), za katerega je (bil) čas nastavljen: isti ga ne nastavi dvakrat
  fired: boolean         // rez se je že zgodil, Arena meša
  until: number          // performance.now(), ko se vrne base
  want: number           // zadnja naročena vrednost
  dirty: boolean         // med pošiljanjem je prišla novejša
  busy: Promise<void> | null
  putAt: number          // Date.now() zadnjega pošiljanja (naročenega ali končanega)
}

export class Scheduler {
  private transport: Transport
  private osc: OscClient
  private rest: ResolumeRest
  private show: Show | null = null
  private lastFrame = -1
  // Last value sent per automation lane (lane id → normalized value or option name)
  private lastSent = new Map<string, number | string>()
  // Lanes whose keyframe span contained the playhead on the previous tick
  private wasInside = new Set<string>()
  // Ena steza na parameter Arene (F1): katera je ta trenutek pošiljala (ključ: id parametra ali OSC naslov)
  private paramWinner = new Map<string, string>()
  private arbCands = new Map<string, { auto: AutomationSubTrack; track: LayerTrack | GroupTrack; prio: number; rank: number }>()
  private arbAll: { auto: AutomationSubTrack; inside: boolean }[] = []
  private targets = new Map<string, LaneTarget>()
  // Values sent per parameter id in the last ECHO_MS: Resolume reports them back with some
  // lag, so a read matching any of them is our own echo, anything else is the operator
  private recentSent = new Map<number, { value: number | string | boolean; at: number }[]>()
  private touchedAt = new Map<string, number>()      // REC: lane held by the operator (until release)
  private lastSeen = new Map<string, number | string | boolean>()
  // AUTO-KEY: parametri brez steze, ki jih okno posluša (layerji, skupine, clip pod playheadom).
  // Prvi premik v Areni jim naredi stezo (okno, onRecord). last = zadnja vrednost, movedAt = zadnja
  // sprememba, ki ni bila roka (naročilo, predvajanje, Arenina animacija), heldAt = zadnji premik roke
  // Dashboard Link premakne tudi parametre, ki so nanj povezani: novo stezo dobi en parameter
  // naenkrat (hand), Link pred povezanimi (lead). Kar se premakne tik po pošiljanju enginea ali okna
  // (sentAt: skok, urejanje, fader), je posledica in ne roka.
  private hand = { id: 0, at: 0 }
  private sentAt = 0
  private freeParams = new Map<number, { target: FreeTarget; last?: number | string | boolean; movedAt: number; heldAt: number; held: boolean; runAt: number; told: boolean }>()
  private echoedAt = new Map<number, number>()       // AUTO-KEY: parameter → kdaj je bila poslana zadnja vrednost, ki jo je Arena že vrnila
  private seenParam = new Map<string, number>()      // steza → parameter, za katerega velja lastSeen
  private overridden = new Map<string, number>()   // lane id → operator's value, normalized
  private recordArmed = false
  private watchHandle: NodeJS.Timeout | null = null
  // Resolume decks as last seen (composition polls). `homeDeck` is the deck the operator is on,
  // `shownDeck` what Resolume shows right now (we switch it while firing cross-deck cues).
  private decks: { id: number; name: string }[] = []
  private homeDeck = 0
  private shownDeck = 0
  private deckJobs = 0
  // Vrnitev na operaterjev deck po cueju drugega decka še teče (deckJobs je že 0), in kdaj se je
  // zadnji lastni preklop končal (Date.now()): poizvedba, začeta prej, lahko kaže vmesni deck
  private deckReturning = false
  // Vrnitev na operaterjev deck, ki ni uspela: s katerega decka, na katerega, do kdaj jo še poskusimo
  private returnOwed: { home: number; from: number; until: number } | null = null
  private deckSettledAt = 0
  private deckQueue: Promise<void> = Promise.resolve()
  // Bumped by stop, jumps and a new timeline: a queued cross-deck connect checks it is still wanted
  private epoch = 0
  private prerolled = new Map<string, number>()   // cue → žeton njegovega connecta
  // Naročilo connecta po layerjih: velja zadnji žeton. Prej je naročilo v vrsti preklical vsak skok
  // (epoch), tudi skok v isti clip: ta je veljal za povezanega in se ni sprožil nikoli (27. 12. 2026:
  // LTC, ki se začne sredi clipa skritega decka, vlečenje playheada, skok in takoj Play)
  private tokenSeq = 0
  private connectToken = new Map<number, number>()   // layer → žeton
  private connecting = new Map<number, number>()     // layer → žeton connecta, ki še čaka v vrsti deckov
  // Ali clip pod playheadom res igra (superviseClips). on = Arena ga je po našem connectu pokazala
  // povezanega: če pozneje izgine, ga je ugasnil operater (airTaken) in ga pustimo pri miru
  private air = new Map<number, { cueId: string; on: boolean; tries: number; at: number }>()
  private airTaken = new Map<number, string>()       // layer → cue, ki ga je operater ugasnil ali zamenjal
  private airWant = new Map<number, { sig: string; since: number }>()
  private airClip = new Map<number, { cueId: string; id: number }>()   // clip, ki je res v reži cuea
  private airBusy = new Set<number>()
  private airAt = 0
  // Steze, katerih parameter še nima njihove vrednosti (nov id parametra: deck ali kompozicija
  // naložena znova). Pošljejo jo, ko je njihov clip pod playheadom, tudi če so svoje točke že končale
  private owed = new Set<string>()
  // Vrnitve na default, ki še niso prišle v deck: clip skritega decka ima mrtve id-je parametrov ali pa
  // se vrednost ob ugasnitvi clipa izgubi. Naredijo se, ko je deck clipa spet naložen (flushResets)
  private owedResets = new Map<number, Map<string, { ref: ParamRef; id: number }>>()   // id clipa → parametri
  // Vrednost, ki je v parametru skočila (skok playheada, nov id): še nekaj časa lahko pride iz Arene
  // stara, ki je nismo poslali tik prej. To ni roka (ujeto 27. 12. 2026: lažni MANUAL 9 ms po pošiljanju)
  private leapAt = new Map<number, { at: number; was: number | string | boolean | undefined }>()   // id parametra → kdaj in s katere vrednosti (undefined = ni znana)
  private pausedFrom = new Map<number, string>()   // clip → smer predvajanja, preden smo ga prvič ustavili
  private deckChangedAt = 0                         // Date.now() zadnje menjave prikazanega decka
  private eventCb: ((channel: string, payload: unknown) => void) | null = null
  private tickHandle: NodeJS.Timeout | null = null
  private tickCb: ((frame: number) => void) | null = null
  // Which cue is currently showing on each Resolume layer (layer key, see `keyOf` → cue id).
  // A clip end only clears the layer if that clip is still the one showing.
  private activeCue = new Map<number, string>()
  private connectedAt = new Map<number, number>()   // layer → Date.now() of our last connect
  // Clip timelinea, ki ga je na layer dal engine in je tam (kolikor kažejo poizvedbe) še vedno:
  // ključ layerja → cue. Engine počisti layer samo, dokler je na njem tak clip (skok na mesto brez
  // clipa, drug timeline): clip, ki ga je operater sprožil z roko, ni naš in ostane, na kateremkoli
  // layerju. Za razliko od activeCue preživi UNLINK / RELINK; pozabi se, ko layer počistimo sami ali
  // ko poizvedba pokaže, da clipa tam ni več (operater ga je zamenjal ali ugasnil). Po RELINK pove, kaj še igra (attach).
  private ownCue = new Map<number, ClipCue>()
  // Zagon sredi showa (po sesutju aplikacije): clipi timelinea so morda še v Areni, engine pa jih
  // ni povezal sam. Enkrat, iz prve kompozicije, ko je timeline naložen: clip, ki je povezan na
  // layerju in ga ima naloženi timeline na tem layerju, šteje za našega (adoptBoot). Česar se ne da
  // dokazati, se ne čisti.
  private bootPending = true
  private bootComp: { id?: number; on: number[] }[] | null = null
  // Clips follow the playhead: stopped = paused on the playhead's frame, Play = resume from it.
  // pausedDir holds the play direction we replaced with '||' (clip id → layer, param, value).
  private linkedPlaying = false
  private pausedDir = new Map<number, { layer: number; paramId: number; value: string }>()
  private linkPending = new Map<number, { cue: ClipCue; delayMs: number; check: boolean; connectMs?: number }>()
  private driftCheckedAt = 0
  private linkRunning = new Set<number>()
  // Last-wins REST queue: one request in flight per parameter, newest value waits
  private restInFlight = new Set<number>()
  private restPending = new Map<number, number | string | boolean>()

  // Tempo kompozicije v Areni (tempocontroller) in kaj smo poslali. Timeline z BPM (in LINK) je
  // master (odločitev uporabnika 7. 12. 2026): tempo na playheadu gre v Areno, tudi ustavljeno, med
  // prehodi sproti; ročna sprememba v Areni (ponesrečen klik) se takoj vrne. Timeline brez BPM ali s
  // FREE se tempa Arene ne dotika: tam je tempo operaterjev.
  private arenaTempo: { id: number; value: number } | null = null
  private tempoSent: number | null = null   // zadnji poslan BPM (null = pošlji znova)
  private tempoSentAt = 0
  private tempoTimer: NodeJS.Timeout | null = null

  // Prehodi layerjev v Areni po id-ju layerja (vsaka poizvedba kompozicije), po id-ju parametra,
  // tisti z lastnim časom reza v veljavi, in layerji trenutnega timelinea, ki imajo kak tak rez
  private layerTr = new Map<number, LayerTransition>()
  private trByParam = new Map<number, LayerTransition>()
  private trActive = new Set<LayerTransition>()
  private xfadeLayers = new Set<number>()
  private xfadeSig = ''

  // Operator changes arrive over Resolume's WebSocket; polling covers what it doesn't (yet)
  private ws: ResolumeWs
  private lastFullPoll = 0
  // Arena odgovarja (zadnja poizvedba kompozicije, EngineHost.checkResolume). Ko je ni in ne
  // predvajamo, ne držimo WebSocketa in parametrov ne sprašujemo: Arena, ki se zapira, čaka na
  // odjemalce (65 s, izmerjeno 21. 12. 2026). Med predvajanjem se nič ne zapira (vrednosti gredo
  // po WebSocketu): tam velja samo, kar pove vtičnica sama.
  private arenaOk = false
  private arenaOkAt = 0   // začetek zadnje uspešne poizvedbe (performance.now())
  private wsLostAt = 0    // kdaj je Arena zadnjič sama zaprla vtičnico
  /** Smemo Areno sproti brati (parametri stez, inšpektor)? */
  readonly linkAllowed = () => this.arenaOk || this.transport.playing
  // WebSocket po tem, ko ga je Arena zaprla sama: nov šele, ko poizvedba, začeta po tem, dobi kompozicijo
  private wsAllowed = () => this.transport.playing || (this.arenaOk && this.arenaOkAt >= this.wsLostAt)

  constructor(transport: Transport, osc: OscClient, rest: ResolumeRest) {
    this.transport = transport
    this.osc = osc
    this.rest = rest
    this.ws = new ResolumeWs(() => ({ host: rest.host, port: rest.port }), this.wsAllowed)
    this.ws.onUpdate((id, value, initial) => this.onParamUpdate(id, value, initial))
    this.ws.onDrop(() => { this.wsLostAt = performance.now() })
  }

  /** Arena je po WebSocketu poslala velik izpis (kompozicija ob povezavi in ob spremembi
   *  strukture): lastnik naj kompozicijo prebere zdaj, ne šele ob naslednji redni poizvedbi. */
  onStructureHint(cb: () => void) { this.ws.onStructure(cb) }

  /** Izid poizvedbe kompozicije (startedAt = kdaj se je začela, performance.now()): odpre ali zapre WebSocket. */
  noteArena(ok: boolean, startedAt: number) {
    // Arena je spet tu (znova zagnana): kar je igralo, ne igra več, in tega ni ugasnil operater
    // (samo če je zaprla tudi vtičnico: ob motnji ostane, kar je operater ugasnil)
    if (ok && !this.arenaOk) { if (this.wsLostAt > this.arenaOkAt) this.forgetAir(); else { this.air.clear(); this.airWant.clear() } }
    this.arenaOk = ok
    if (ok) this.arenaOkAt = startedAt
    this.ws.check()
  }

  // ── Kje je kaj v Areni ta hip ─────────────────────────────────────────────────────────────
  // Timeline sledi layerjem in clipom po id-ju, Arena pa connect in clear sprejme samo po mestu
  // (indeks layerja, reža clipa). Mesta v showu popravlja okno, ko sinhronizira kompozicijo
  // (syncLayers): do takrat (okno zasedeno, skrito, zaprto, timeline, ki ni spredaj) so stara, in
  // nov layer pod obstoječimi v Areni je pomenil clip na napačnem layerju. Zato engine mesta bere
  // iz svoje zadnje kompozicije, ob pošiljanju: stanje po layerjih (activeCue, linkPending ...) je
  // po ključu layerja (njegov id), ki se ob premiku ne spremeni, mesto se določi šele v naslovu.
  // Mesto iz showa velja samo, dokler kompozicije še nismo videli (Arena ob zagonu ni dosegljiva).
  private layerPos: Map<number, number> | null = null         // id layerja → indeks (od 1); null = še brez kompozicije
  // id layerja → id decka → (id clipa → reža). Kompozicija kaže samo clipe prikazanega decka: reže
  // drugih deckov ostanejo, kot so bile, ko je bil tisti deck nazadnje prikazan (0 = brez deckov)
  private clipSlots = new Map<number, Map<number, Map<number, number>>>()
  private groupPos = new Map<number, number>()                 // id skupine → indeks (od 1)
  private storedPos = new Map<number, number>()                // id layerja → indeks iz showa
  private layoutAt = -Infinity

  /** Mesta layerjev, clipov prikazanega decka in skupin iz kompozicije (startedAt = začetek
   *  poizvedbe, performance.now(): starejši odgovor ne povozi novejšega). Enako šteje okno v
   *  syncLayers, zato se z njim ne more razhajati: engine ima vedno isto ali novejšo kompozicijo. */
  noteLayout(comp: unknown, startedAt: number) {
    const c = comp as { layers?: unknown; layergroups?: unknown; decks?: unknown } | null
    const layers = Array.isArray(c?.layers) ? (c!.layers as any[]).filter(Boolean) : []
    // Kompozicija brez layerjev (Arena jo nalaga ali podira) ne pove ničesar
    if (!layers.length || !(startedAt >= this.layoutAt)) return
    this.layoutAt = startedAt
    const decks = Array.isArray(c?.decks) ? (c!.decks as any[]).filter(Boolean) : []
    const shown = decks.find(d => rv(d.selected, false))
    const deck = typeof shown?.id === 'number' ? shown.id as number : 0
    const pos = new Map<number, number>()
    layers.forEach((l, i) => {
      if (typeof l.id !== 'number') return
      if (pos.has(l.id)) return
      pos.set(l.id, i + 1)
      const m = new Map<number, number>()
      if (Array.isArray(l.clips)) l.clips.forEach((clip: any, ci: number) => { if (typeof clip?.id === 'number') m.set(clip.id, ci + 1) })
      let byDeck = this.clipSlots.get(l.id)
      if (!byDeck) this.clipSlots.set(l.id, byDeck = new Map())
      byDeck.set(deck, m)
      // Decki, ki jih ni več (zbrisan deck, znova naložena kompozicija: novi id-ji), odpadejo
      if (byDeck.size > 1) for (const d of [...byDeck.keys()]) if (d !== deck && !decks.some(x => x.id === d)) byDeck.delete(d)
    })
    for (const id of [...this.clipSlots.keys()]) if (!pos.has(id)) this.clipSlots.delete(id)
    // Clip je na enem mestu: kar je na prikazanem decku, ni več tam, kjer smo ga videli prej (prestavljen
    // z drugega decka). Sicer bi ga stari cue sprožil po id-ju na layerju, ki ga ne vodi
    const here = new Set<number>()
    for (const byDeck of this.clipSlots.values()) for (const id of byDeck.get(deck)?.keys() ?? []) here.add(id)
    for (const byDeck of this.clipSlots.values()) for (const [d, m] of byDeck) if (d !== deck) for (const id of m.keys()) if (here.has(id)) m.delete(id)
    const groups = new Map<number, number>()
    if (Array.isArray(c?.layergroups)) (c!.layergroups as any[]).filter(Boolean).forEach((g, gi) => { if (typeof g.id === 'number' && !groups.has(g.id)) groups.set(g.id, gi + 1) })
    this.layerPos = pos
    this.groupPos = groups
  }

  // Ključ layerja za stanje enginea, 0 = layer ni dosegljiv (nič se ne pošlje). Id layerja v Areni;
  // steza brez id-ja (ročno narejen show) po svojem shranjenem mestu (negativen ključ). Steza, ki
  // jo je okno označilo kot offline (indeks 0), ostane offline, dokler okno ne reče drugače.
  private keyOf(lt: LayerTrack): number {
    const stored = lt.resolumeLayerIndex
    if (!(stored >= 1)) return 0
    const id = lt.resolumeLayerId
    if (!(typeof id === 'number' && id > 0)) return -stored
    // Kompozicija je znana in layerja v njej ni: zbrisan (ali druga kompozicija). Njegovo staro
    // mesto je zdaj mesto drugega layerja
    return this.layerPos && !this.layerPos.has(id) ? 0 : id
  }

  // Mesto layerja v Areni ta hip (od 1), 0 = ga ni
  private indexOf(layer: number): number {
    if (layer < 0) return -layer
    return (this.layerPos ? this.layerPos.get(layer) : this.storedPos.get(layer)) ?? 0
  }

  // Reža clipa na njegovem layerju ta hip: po id-ju clipa, samo na cuejevem layerju (clip z istim
  // id-jem drugje ni cuejev). Clip drugega decka: kjer je bil, ko je bil njegov deck nazadnje
  // prikazan. Clip, ki ga engine še ni videl (novi id-ji po ponovnem nalaganju kompozicije, deck
  // še ni bil prikazan), ostane v reži iz showa
  private slotOf(layer: number, cue: ClipCue): number {
    const byDeck = this.clipSlots.get(layer)
    if (byDeck) for (const m of byDeck.values()) { const slot = m.get(cue.clipId); if (slot !== undefined) return slot }
    return cue.clipIndex
  }

  // OSC connect na mesto, kjer sta layer in clip zdaj
  private oscConnect(layer: number, cue: ClipCue, releaseMs: number) {
    const idx = this.indexOf(layer)
    if (idx >= 1) this.osc.connectClip(idx, this.slotOf(layer, cue), releaseMs, Math.abs(layer))
  }

  // Naslov stare steze brez `ref` (pošilja po OSC). Naslov nosi mesto layerja ali skupine: ko je
  // to mesto steze, na kateri leži, gre vrednost tja, kjer je ta layer zdaj. null = layerja ni več.
  // Naslov, ki kaže drugam (ročno vpisan), ostane, kot je.
  private oscTarget(auto: AutomationSubTrack, track: LayerTrack | GroupTrack): string | null {
    if (track.type === 'layer') {
      const m = LAYER_ADDR.exec(auto.target)
      if (!m) return auto.target
      const stored = track.resolumeLayerIndex
      if (!(stored >= 1)) return null   // layer offline: njegovo staro mesto je lahko drug layer
      if (Number(m[1]) !== stored) return auto.target
      const idx = this.indexOf(this.keyOf(track))
      return idx < 1 ? null : idx === stored ? auto.target : `/composition/layers/${idx}${auto.target.slice(m[0].length)}`
    }
    const m = GROUP_ADDR.exec(auto.target)
    if (!m) return auto.target
    const stored = track.resolumeGroupIndex
    if (!(stored >= 1)) return null
    if (Number(m[1]) !== stored || !this.layerPos) return auto.target
    const idx = this.groupPos.get(track.resolumeGroupId) ?? 0
    return idx < 1 ? null : idx === stored ? auto.target : `/composition/groups/${idx}${auto.target.slice(m[0].length)}`
  }

  loadShow(show: Show) {
    const first = this.show === null
    this.show = show
    for (const t of show.tracks) {
      if (t.type !== 'layer') continue
      const lt = t as LayerTrack
      if (lt.resolumeLayerIndex >= 1 && typeof lt.resolumeLayerId === 'number') this.storedPos.set(lt.resolumeLayerId, lt.resolumeLayerIndex)
    }
    if (show.frameRate !== this.transport.fps) {
      if (this.lastFrame >= 0) this.lastFrame = Math.round(this.lastFrame * show.frameRate / this.transport.fps)
      this.transport.setFps(show.frameRate)
      if (!first) this.notify()   // ustavljen playhead je na drugi sličici: tick tega ne javi (za engine je mesto isto)
    }
    this.transport.freewheelFrames = show.clock.freewheelFrames ?? 5
    // Edits arrive many times while playing; resetting lastFrame here would skip the
    // cues between the last tick and now.
    if (first) this.lastFrame = this.transport.now()
    if (first && this.bootComp) this.adoptBoot()
    this.dropGoneLanes()
    this.indexLanes()
    this.indexXfadeLayers()
    // Only lanes whose value at the playhead changed are sent (dedupe by lane); re-sending
    // everything on every edit would overwrite what the operator does in Resolume.
    this.updateAllAutomation(this.automationFrame())
    this.relinkEdited()
  }

  // ── Lastni prehod reza (ClipCue.xfade) ────────────────────────────────────────────────────
  // Layer ima v Areni en čas prehoda. Rez z lastnim časom ga za čas mešanja zamenja: XFADE_LEAD_MS
  // pred rezom gre v Areno čas reza, XFADE_SETTLE_MS po koncu mešanja spet layerjev. Samo med
  // predvajanjem čez rez; skok, premik ustavljenega playheada, Stop pred rezom, UNLINK, drug
  // timeline in izhod vrnejo layerjev čas takoj. Kar v tem času nastavi operater, je njegovo.

  /** Layerji timelinea z rezi, ki imajo lasten prehod: samo njihov parameter poslušamo. */
  private indexXfadeLayers() {
    let sig = ''
    for (const t of this.show?.tracks ?? [])
      if (t.type === 'layer' && hasXfade((t as LayerTrack).clips)) sig += (t as LayerTrack).resolumeLayerId + ','
    if (sig === this.xfadeSig) return
    this.xfadeSig = sig
    this.xfadeLayers = new Set(sig.split(',').filter(Boolean).map(Number))
    this.syncWsParams()
  }

  /** Prehodi layerjev iz poizvedbe kompozicije (polledAt = kdaj se je začela, Date.now()). Layerju,
   *  na katerem ta hip velja lastni čas reza, v odgovor zapiše layerjev čas: glava layerja, rampe na
   *  platnu in inšpektor kažejo, kar je nastavil operater, ne trenutnega reza. */
  noteLayerTransitions(layers: unknown[], polledAt: number) {
    let resub = false
    const seen = new Set<number>()
    for (const l of layers as any[]) {
      const lid = l?.id, tr = layerTransitionParam(l)
      if (typeof lid !== 'number' || !tr || !Number.isFinite(tr.seconds)) continue
      seen.add(lid)
      let e = this.layerTr.get(lid)
      if (!e || e.id !== tr.paramId) {
        // Nov layer ali znova naložena kompozicija (novi id-ji): kar je veljalo za starega, ne velja več
        if (e) this.forgetTransition(lid, e)
        e = { id: tr.paramId, base: tr.seconds, sent: null, stale: null, cueId: null, fired: false, until: 0, want: tr.seconds, dirty: false, busy: null, putAt: 0 }
        this.layerTr.set(lid, e)
        this.trByParam.set(e.id, e)
        if (this.xfadeLayers.has(lid)) resub = true
      } else this.seeTransition(e, tr.seconds, polledAt)
      if ((e.sent !== null || e.stale !== null) && tr.seconds !== e.base) l.transition.duration.value = e.base
    }
    for (const [lid, e] of this.layerTr) if (!seen.has(lid)) { this.forgetTransition(lid, e); if (this.xfadeLayers.has(lid)) resub = true }
    if (resub) this.syncWsParams()
  }

  private forgetTransition(layerId: number, e: LayerTransition) {
    this.layerTr.delete(layerId)
    if (this.trByParam.get(e.id) === e) this.trByParam.delete(e.id)
    this.trActive.delete(e)
  }

  // Čas prehoda, kot ga javlja Arena. askedAt = začetek poizvedbe (Date.now()); brez njega je to
  // sporočilo WebSocketa. Poizvedba je posnetek stanja (potrdi ali popravi), sporočilo je sprememba.
  private seeTransition(e: LayerTransition, v: number, askedAt?: number) {
    if (!Number.isFinite(v)) return
    const poll = askedAt !== undefined
    const same = (a: number, b: number) => Math.abs(a - b) < XFADE_EPS
    // Poizvedba, začeta pred našim pošiljanjem (ali med njim), kaže staro vrednost
    if (poll && (e.busy || askedAt < e.putAt + XFADE_POLL_GUARD_MS)) return
    if (!poll) {
      // Odmev lastnega pošiljanja ni sprememba
      const now = Date.now()
      if ((this.recentSent.get(e.id) ?? []).some(x => now - x.at < ECHO_MS && same(Number(x.value), v))) return
    }
    if (e.sent !== null) {
      if (same(v, e.sent)) return
      // Med lastnim časom reza je v Areni nekaj drugega: operater ga je nastavil (ali naš PUT ni
      // prišel). Njegova vrednost velja, ta rez je njegov (cueId ostane, da ga ne nastavimo znova)
      e.stale = e.sent
      e.sent = null
      e.fired = false
      this.trActive.delete(e)
      e.base = v
      return
    }
    if (e.stale !== null) {
      if (same(v, e.stale) && !same(v, e.base)) {
        // Naš čas reza je ostal v Areni (vračilo ni prišlo): layerjev čas še enkrat, ne med UNLINK
        if (poll && !this.detached) void this.sendTransition(e, e.base)
        return
      }
      if (poll) e.stale = null
    }
    e.base = v
  }

  /** Aplikacija je parameter nastavila sama (chip v glavi layerja, inšpektor): če je to prehod
   *  layerja, je to od zdaj njegov čas, tudi sredi lastnega časa reza. */
  noteAppSet(paramId: number, value: unknown) {
    const e = this.trByParam.get(paramId)
    if (!e || typeof value !== 'number' || !Number.isFinite(value)) return
    e.base = value
    e.putAt = Date.now()   // poizvedba, začeta pred tem, kaže staro vrednost
    if (e.sent !== null) { e.stale = e.sent; e.sent = null; e.fired = false; this.trActive.delete(e) }
  }

  // Čas prehoda v Areno po REST, po en PUT naenkrat na parameter, zadnja vrednost zmaga: vrstni red
  // (čas reza, potem layerjev) je tako zagotovljen in na konec se da počakati (izhod iz aplikacije)
  private sendTransition(e: LayerTransition, value: number): Promise<void> {
    this.noteSent(e.id, value)   // odmev po WebSocketu ni operaterjev premik
    e.want = value
    e.putAt = Date.now()
    if (e.busy) { e.dirty = true; return e.busy }
    e.busy = (async () => {
      try {
        do {
          e.dirty = false
          await this.rest.setParamById(e.id, e.want)
          e.putAt = Date.now()
        } while (e.dirty)
      } catch { /* REST ne meče; za vsak primer */ } finally { e.busy = null }
    })()
    return e.busy
  }

  private restoreTransition(e: LayerTransition): Promise<void> | null {
    this.trActive.delete(e)
    if (e.sent === null) return null
    e.stale = e.sent
    e.sent = null
    e.cueId = null
    e.fired = false
    return this.sendTransition(e, e.base)
  }

  /** Vsi layerji nazaj na svoj čas prehoda (skok, UNLINK, drug timeline, izhod). Konča se, ko Arena odgovori. */
  restoreTransitions(): Promise<unknown> {
    // Rez, ki ga je prevzel operater, je po skoku spet rez timelinea
    for (const e of this.layerTr.values()) if (e.sent === null) e.cueId = null
    return Promise.all([...this.trActive].map(e => this.restoreTransition(e)))
  }

  // Vsak tick: mešanje je končano (čas Arene, teče tudi ustavljeno), layer dobi svoj čas nazaj
  private expireTransitions() {
    if (!this.trActive.size) return
    const now = performance.now()
    for (const e of [...this.trActive]) if (now >= e.until) void this.restoreTransition(e)
  }

  // Stop pred rezom: čas, nastavljen za rez, ki ga ne bo, gre takoj nazaj. Mešanje, ki že teče,
  // se izteče s svojim časom (Arena ga konča tudi ustavljena)
  private dropArmedTransitions() {
    for (const e of [...this.trActive]) if (!e.fired) void this.restoreTransition(e)
  }

  // Prehod layerja, ki ga smemo zamenjati: Arena ga je javila in nobena steza ga ne avtomatizira
  // (parameter ima enega lastnika: steza na Transition Duration ga vodi sama)
  private cutTransition(lt: LayerTrack): LayerTransition | null {
    const e = this.layerTr.get(lt.resolumeLayerId)
    return e && !this.lanesByParam.has(e.id) ? e : null
  }

  // Rez v `clip` je čez aheadMs (0 = zdaj): v Areni naj velja njegov čas, ali layerjev, če svojega
  // nima. Pošlje samo, kadar se vrednost razlikuje od tiste, ki tam že velja.
  private armCut(e: LayerTransition, lt: LayerTrack, clip: ClipCue, fps: number, aheadMs: number) {
    const now = performance.now()
    const key = `${clip.id}|${clip.xfade}`   // urejen xfade tik pred rezom je nov rez
    if (e.cueId === key) {
      // Že nastavljen za ta rez (ali ga je prevzel operater). Ob rezu rok šteje od zdaj: timecode,
      // ki je vmes zastal, ga ne prehiti
      if (aheadMs === 0 && e.sent !== null && !e.fired) { e.fired = true; e.until = now + e.sent * 1000 + XFADE_SETTLE_MS }
      return
    }
    let want: number | null = null
    if (clip.xfade !== undefined) {
      const clips = lt.clips
      const prev = cutBefore(clips.length, k => timeF(clips[k], fps), k => durF_(clips[k], fps), clips.indexOf(clip), TAKEOVER_FRAMES)
      // Clip, ki samo teče naprej (razrezan v urejevalniku), se ne poveže znova: Arena nima česa mešati
      if (prev >= 0 && !continuesFrom(clips[prev], clip, t => smpteToFrames(t, fps))) want = xfadeSeconds(clip, fps)
    }
    if (want === null || Math.abs(want - e.base) < XFADE_EPS) {
      // Rez brez lastnega časa (ali z enakim, kot ga ima layer): pred njim mora veljati layerjev
      if (e.sent !== null) void this.restoreTransition(e)
      return
    }
    if (e.sent === null || Math.abs(e.sent - want) >= XFADE_EPS) void this.sendTransition(e, want)
    e.sent = want
    e.cueId = key
    e.fired = aheadMs === 0
    e.until = now + aheadMs + want * 1000 + XFADE_SETTLE_MS
    this.trActive.add(e)
  }

  // An edit of the clip the playhead stands in (follow switched, media start, moved) takes
  // effect at once while stopped: it is parked on the playhead again, or let go to run free.
  private linkedSig = new Map<number, string>()
  private relinkEdited() {
    if (!this.show || this.transport.playing || this.detached) return
    const fps = this.show.frameRate, T = this.transport.now()
    for (const track of this.show.tracks) {
      if (track.type !== 'layer') continue
      const lt = track as LayerTrack, layer = this.keyOf(lt)
      const clip = clipAt(lt, T, fps)
      if (!layer || !clip || this.activeCue.get(layer) !== clip.id) continue
      const sig = linkSig(clip)
      const prev = this.linkedSig.get(layer)
      this.linkedSig.set(layer, sig)
      if (prev === undefined || prev === sig) continue
      if (follows(clip)) this.linkClip(layer, clip)
      else {
        // Runs free now: the direction we paused it with goes back
        const p = this.pausedDir.get(clip.clipId)
        if (p) { this.pausedDir.delete(clip.clipId); this.rest.setParamById(p.paramId, p.value) }
      }
    }
  }

  /** Tempo parameter from the latest composition poll (composition.tempocontroller.tempo). */
  setArenaTempo(t: { id: number; value: number } | null) {
    const changed = t?.id !== this.arenaTempo?.id
    if (changed) this.tempoSent = null   // nova kompozicija: pošlji znova
    this.arenaTempo = t
    if (changed) this.syncWsParams()
    if (t) this.onArenaTempo(t.value)
  }

  /** Tempo mapa timelinea, ki vodi tempo Arene; null = timeline tempa Arene ne vodi (brez BPM, FREE). */
  private linkedTempo(): TempoMap | null {
    const s = this.show
    if (!s || s.linkTempo === false) return null
    return tempoMapOf(s, t => smpteToFrames(t, s.frameRate))
  }

  private tempoTarget(T: number): number | null {
    const m = this.linkedTempo()
    return m ? Math.round(tempoAt(m, T) * 100) / 100 : null
  }

  private sendTempo(bpm: number) {
    if (!this.arenaTempo || this.detached) return
    this.tempoSent = bpm
    this.tempoSentAt = performance.now()
    this.noteSent(this.arenaTempo.id, bpm)
    this.restSend(this.arenaTempo.id, bpm)
  }

  /** Tempo na playheadu v Areno: med predvajanjem sproti (prehod največ vsakih TEMPO_RAMP_MS, korak
   *  takoj), ustavljeno z zakasnitvijo; force = takoj (skok, nov timeline). */
  private updateTempo(T: number, force = false) {
    if (this.detached || !this.arenaTempo) return
    const target = this.tempoTarget(T)
    if (target == null) { if (this.tempoTimer) { clearTimeout(this.tempoTimer); this.tempoTimer = null } return }
    const same = this.tempoSent !== null && Math.abs(target - this.tempoSent) < TEMPO_EPS
    if (same && !force) return
    if (force || this.transport.playing) {
      const jump = this.tempoSent === null || Math.abs(target - this.tempoSent) > TEMPO_JUMP_BPM
      if (!force && !jump && performance.now() - this.tempoSentAt < TEMPO_RAMP_MS) return
      if (this.tempoTimer) { clearTimeout(this.tempoTimer); this.tempoTimer = null }
      if (!same) this.sendTempo(target)
      return
    }
    if (this.tempoTimer) clearTimeout(this.tempoTimer)
    this.tempoTimer = setTimeout(() => {
      this.tempoTimer = null
      const t = this.tempoTarget(this.transport.now())
      if (t != null && (this.tempoSent === null || Math.abs(t - this.tempoSent) >= TEMPO_EPS)) this.sendTempo(t)
    }, TEMPO_STOPPED_MS)
  }

  /** Tempo, kot ga javlja Arena (WebSocket ali poll). Drugačen od tempa timelinea in ne naš odmev =
   *  nekdo ga je spremenil v Areni: takoj nazaj (dokler timeline z BPM vodi tempo). */
  private onArenaTempo(value: number) {
    if (this.detached || !this.arenaTempo || !Number.isFinite(value)) return
    const target = this.tempoTarget(this.transport.now())
    // Timeline brez BPM ali FREE: tempo je operaterjev. Kar smo poslali prej, ne velja več (sicer naslednji
    // timeline z istim tempom kot zadnji poslani ne bi poslal ničesar)
    if (target == null) { if (this.tempoSent !== null && Math.abs(value - this.tempoSent) >= TEMPO_EPS) this.tempoSent = null; return }
    if (Math.abs(value - target) < TEMPO_EPS) return
    const now = Date.now()
    const echo = (this.recentSent.get(this.arenaTempo.id) ?? []).some(e => now - e.at < ECHO_MS && Math.abs(Number(e.value) - value) < TEMPO_EPS)
    if (echo) return
    this.sendTempo(target)
  }

  /** WebSocket naročila: parametri stez in tempo kompozicije. */
  private syncWsParams() {
    const ids = new Set([...this.targets.values()].map(t => t.paramId))
    if (this.arenaTempo) ids.add(this.arenaTempo.id)
    // Prehodi layerjev z lastnimi časi rezov: operaterjeva sprememba v Areni pride takoj
    for (const lid of this.xfadeLayers) { const e = this.layerTr.get(lid); if (e) ids.add(e.id) }
    for (const id of this.freeParams.keys()) ids.add(id)
    this.ws.setParams(ids)
  }

  /** AUTO-KEY: parametri brez steze, ki jih je treba poslušati ([] = nobenega). */
  setRecordParams(targets: FreeTarget[]) {
    const now = Date.now()
    const next: typeof this.freeParams = new Map()
    if (this.recordArmed) for (const t of targets) {
      const old = this.freeParams.get(t.paramId)
      next.set(t.paramId, old ? { ...old, target: t } : { target: t, movedAt: now, heldAt: 0, held: false, runAt: now, told: true })
    }
    // Parameter, ki ga roka ravno drži, je pravkar dobil stezo: ostane, dokler je engine ne dobi
    // (indexLanes prevzame prijem), sicer bi steza roki poslala nazaj prvo zapisano vrednost
    if (this.recordArmed) for (const [id, p] of this.freeParams) if (!next.has(id) && p.held && now - p.heldAt < 2000) next.set(id, p)
    this.freeParams = next
    this.syncWsParams()
  }

  /** Dashboard Link (id) se je oglasil: parametri brez steze, ki so se začeli premikati v istem hipu
   *  in še niso zapisani, so povezani z njim. true = kaj je odpadlo. */
  private dropFollowers(id: number): boolean {
    let dropped = false
    for (const [key, r] of [...this.recordPending]) {
      const p = r.paramId !== undefined && r.paramId !== id ? this.freeParams.get(r.paramId) : undefined
      if (!p || p.target.lead) continue
      this.recordPending.delete(key)
      p.held = false; p.movedAt = Date.now()
      dropped = true
    }
    return dropped
  }

  /** Sprememba parametra brez steze. Samo ustavljeno: med predvajanjem Arena marsikaj premakne sama. */
  private observeFree(id: number, value: number | string | boolean, initial: boolean) {
    const p = this.freeParams.get(id)
    if (!p || this.lanesByParam.has(id)) return
    const now = Date.now(), last = p.last
    if (p.held && now - p.heldAt > RELEASE_MS) p.held = false
    if (initial || last === undefined || !this.recordArmed || this.detached || this.transport.playing) {
      p.last = value; p.movedAt = now; p.held = false
      return
    }
    // Fader v Inspectorju, ponastavitev: tudi odmev, ki pride pozno
    const sent = this.recentSent.get(id), newest = sent?.at(-1)
    const late = !p.held && !!sent?.some(e => now - e.at < LATE_ECHO_MS && e.at >= (this.echoedAt.get(id) ?? 0) && sameValue(e.value, value, p.target, AUTOMATION_STEP))
    if (newest && late && this.echoedAt.get(id) !== newest.at && sameValue(newest.value, value, p.target, AUTOMATION_STEP)) {
      this.echoedAt.set(id, newest.at)
      this.sentAt = now
    }
    if (late || this.isEcho(id, value, p.target)) { p.last = value; return }
    if (p.target.block) { p.last = value; this.hand = { id, at: now }; this.dropFollowers(id); return }
    if (!p.held) {
      // Še ne miruje: parameter, ki ga Arena premika sama (animacija, zvok), ne miruje nikoli
      const early = now - p.movedAt < QUIET_MS
      if (!early && sameValue(last, value, p.target, FREE_STEP)) return
      const other = this.hand.id !== id && this.hand.id !== p.target.pairWith && now - this.hand.at < HAND_MS
        && !(p.target.lead && this.dropFollowers(id))
      if (early || other || now - this.sentAt < QUIET_MS) {
        if (!early) { p.runAt = now; p.told = other }
        else if (other) p.told = true
        // Roka je začela prehitro po skoku in ne spusti: okno pove, da je treba za hip spustiti
        else if (!p.told && now - p.runAt > QUIET_MS) { p.told = true; this.eventCb?.('engine:record', { laneId: '', value: 0, paramId: id, wait: true }) }
        p.last = value; p.movedAt = now
        return
      }
      p.held = true
    }
    p.last = value; p.heldAt = now
    this.hand = { id, at: now }
    this.queueRecord(`param:${id}`, normalize(p.target, value), p.target.kind === 'choice' ? String(value) : undefined, id)
  }

  // Clips the operator triggers by hand and Arena's beat-synced effects then run in phase with the
  // timeline's bars: Arena's beat resynced to the timeline's bars (linked tempo) only when the timeline asks for it
  // (Beat resync: Once; off by default), once: at the first bar line after Play or a jump. Both clocks then run at the same tempo and stay together to a few ms over a
  // song. Pressing it every bar (the old way) made beat-synced content in Arena jump each bar: the
  // line is seen on the next frame, so the press lands up to a frame late.
  private resyncedSinceStart = false
  private resyncAtBars(lo: number, hi: number) {
    const m = this.linkedTempo()
    // Only while playing (scrubbing across a bar line stopped doesn't press it)
    if (m == null || !this.arenaTempo || !this.show || this.show.tempoResync !== 'start' || !this.transport.playing) return
    const fps = this.show.frameRate
    const bpb = this.show.beatsPerBar ?? 4
    const db = this.show.downbeat ? smpteToFrames(this.show.downbeat, fps) : 0
    if (hi < db || !(bpb > 0)) return
    // Takti po mapi tempa (z avtomatizacijo tempa niso enako dolgi)
    const bar = (f: number) => Math.floor((beatsAtFrame(m, f) - beatsAtFrame(m, db)) / bpb)
    // Sprememba tempa (korak, začetek ali konec prehoda) na poti: Arena jo dobi z zamikom ene
    // sličice, zato se njen beat malo zamakne; na naslednji črti takta se znova poravna
    if (this.resyncedSinceStart && m.segs.length > 1 && tempoChangeFrames(m).some(c => c > lo && c <= hi)) this.resyncedSinceStart = false
    if (this.resyncedSinceStart || bar(lo) >= bar(hi)) return
    this.resyncedSinceStart = true
    this.osc.send('/composition/tempocontroller/resync', 1)   // press + release, like the button
    setTimeout(() => this.osc.send('/composition/tempocontroller/resync', 0), 30)
  }

  /** Resolved targets from the renderer's resolver (lane id → Resolume parameter). */
  setTargets(map: Record<string, LaneTarget>) {
    this.targets = new Map(Object.entries(map))
    // Steza kaže na drug parameter (znova naložena kompozicija): prejšnja vrednost ni njegova in
    // razlika ni operaterjev premik
    for (const [id, t] of this.targets) if (this.seenParam.get(id) !== t.paramId) {
      if (this.seenParam.has(id)) { this.lastSeen.delete(id); this.touchedAt.delete(id) }
      this.seenParam.set(id, t.paramId)
      this.lastSent.delete(id)
      this.owed.add(id)
    }
    this.dropGoneLanes()
    this.syncWsParams()
    this.indexLanes()
    this.updateAllAutomation(this.automationFrame())
  }

  // Lanes no longer in the show (another timeline): what was seen of them is stale; when they
  // come back their parameter may have changed meanwhile (reset, another timeline) without the
  // operator touching it, so they start from a fresh baseline and not overridden. A lane still
  // in the show but unresolved for a moment (its clip's deck not shown, Resolume reconnecting)
  // keeps its override: the operator's hand stays on that parameter.
  private dropGoneLanes() {
    const ids = new Set<string>()
    for (const t of this.show?.tracks ?? []) if (t.type === 'layer' || t.type === 'group')
      for (const a of (t as LayerTrack | GroupTrack).automations) ids.add(a.id)
    for (const id of [...this.lastSeen.keys()]) if (!ids.has(id)) this.lastSeen.delete(id)
    for (const id of [...this.owed]) if (!ids.has(id)) this.owed.delete(id)
    for (const id of [...this.seenParam.keys()]) if (!ids.has(id) && !this.targets.has(id)) this.seenParam.delete(id)
    // Zmagovalec izbrisane steze ali prejšnjega timelinea ne velja več (ne ob vsakem urejanju:
    // to bi ob vlečenju vsakič znova poslalo vse parametre)
    for (const [k, id] of [...this.paramWinner]) if (!ids.has(id)) this.paramWinner.delete(k)
    let dropped = false
    for (const id of [...this.overridden.keys()]) if (!ids.has(id)) { this.overridden.delete(id); dropped = true }
    if (dropped) this.emitOverrides()
  }

  onTick(cb: (frame: number) => void) { this.tickCb = cb }
  onEvent(cb: (channel: string, payload: unknown) => void) { this.eventCb = cb }

  /** Deck list from the latest composition poll. */
  setDecks(decks: { id: number; name: string; selected: boolean }[], polledAt = Date.now()) {
    this.decks = decks.map(d => ({ id: d.id, name: d.name }))
    // While our own deck switches run, the poll may show a transient deck
    const sel = decks.findIndex(d => d.selected) + 1
    if (sel > 0 && !this.deckBusy(polledAt)) {
      // Vrnitev, ki ni uspela (Arena je izginila sredi preklopa), dolgujemo še: Arena je spet tu in
      // kaže deck, s katerega bi se morali vrniti. Brez tega je engine ta deck vzel za operaterjevega
      // in Arena je ostala na njem do konca (regresijski test 21. 12., t2-offline-play)
      const owed = this.returnOwed
      this.returnOwed = null
      if (owed && sel === owed.from && sel !== owed.home && Date.now() < owed.until && this.show?.deckReturn !== false) {
        this.shownDeck = sel
        this.homeDeck = owed.home
        this.returnHome(owed.until)
        return
      }
      if (sel !== this.shownDeck) this.deckChangedAt = Date.now()
      this.homeDeck = sel; this.shownDeck = sel
    }
  }

  // Vrnitev na operaterjev deck po preklopu (v isti vrsti kot preklopi). Če Arena ne odgovori,
  // ostane dolgovana do 30 s od prvega poskusa; naslednja dobra poizvedba jo poskusi znova.
  private returnHome(owedUntil = Date.now() + RETURN_OWED_MS) {
    this.deckReturning = true
    this.deckQueue = this.deckQueue.then(async () => {
      try {
        if (this.homeDeck && this.shownDeck !== this.homeDeck) {
          const from = this.shownDeck
          if (await this.rest.selectDeck(this.homeDeck)) { this.shownDeck = this.homeDeck; this.noteDeckSwitch() }
          else this.returnOwed = { home: this.homeDeck, from, until: owedUntil }
        }
      } finally { this.deckReturning = false; this.deckSettledAt = Date.now() }
    }).catch(() => {})
  }

  // Lastni preklop decka teče (tudi vrnitev) ali pa se je poizvedba začela pred njegovim koncem:
  // kar kaže o deckih in povezanih clipih, je lahko vmesno stanje. Prej je poizvedba, ki je
  // prišla med vrnitvijo, vmesni deck vzela za operaterjevega in vrnitve ni bilo.
  private deckBusy(polledAt: number) {
    return this.deckJobs > 0 || this.deckReturning || polledAt < this.deckSettledAt
  }

  // Engine je zamenjal deck: kompozicija je nekaj časa mešanica (CompositionGate), odmevi zamujajo
  private noteDeckSwitch() {
    this.deckChangedAt = Date.now()
    this.deckSwitchCb?.()
  }
  private deckSwitchCb: (() => void) | null = null
  onDeckSwitch(cb: () => void) { this.deckSwitchCb = cb }

  /** The app selected a deck itself (clip browser tabs). */
  noteDeckSelected(index: number) {
    if (this.deckJobs === 0) { this.homeDeck = index; this.shownDeck = index }
  }

  // 1-based deck index of a cue's deck: by id, else by name, else the stored index
  private deckIndexOf(cue: ClipCue): number {
    if (cue.deckId === undefined && cue.deckIndex === undefined) return 0
    const byId = this.decks.findIndex(d => d.id === cue.deckId)
    if (byId >= 0) return byId + 1
    const byName = cue.deckName ? this.decks.findIndex(d => d.name === cue.deckName) : -1
    if (byName >= 0) return byName + 1
    return cue.deckIndex ?? 0
  }

  // Fire a clip from its deck. Only the shown deck's clips can be triggered and Resolume loads a
  // deck asynchronously (~100 ms measured), so a cross-deck cue selects the deck, waits until
  // the slot shows the clip, connects over REST and (by default) returns to the operator's deck;
  // the clip keeps playing. While such a job runs, every other clip trigger joins the same queue
  // so it cannot hit the wrong deck. `atMs` delays the connect for cues queued ahead of time.
  // `fire` = sprožitev z roko (inšpektor), sicer cue timelinea. `queued`: žeton naročila, ki ga
  // connectShown preda vrsti deckov (clipa ni med naloženimi, čeprav naj bi bil deck prikazan).
  private connectCue(layer: number, cue: ClipCue, releaseMs: number, atMs?: number, opts: { fire?: boolean; queued?: number } = {}): number {
    const target = this.deckIndexOf(cue)
    const token = opts.queued ?? ++this.tokenSeq
    // Preroll prevzame layer šele ob začetku clipa (fireBetween), do takrat velja prejšnji žeton
    if (!opts.fire && atMs === undefined) this.connectToken.set(layer, token)
    // Preroll (atMs) gre vedno v vrsto: tam počaka na svoj trenutek in ve, da cue še ni na vrsti
    if (!opts.queued && atMs === undefined && this.deckJobs === 0 && !this.deckReturning && (!target || target === this.shownDeck || !this.decks.length)) {
      void this.connectShown(layer, cue, releaseMs, token, !!opts.fire)
      return token
    }
    this.deckJobs++
    if (!opts.fire) this.connecting.set(layer, token)
    const epoch = this.epoch
    // Še hočemo ta clip? Preroll in sprožitev z roko prekliče Stop ali skok (epoch); cue velja, dokler
    // je njegov clip tisti, ki ga timeline hoče na layerju (skok v isti clip ga ne prekliče)
    const wanted = () => opts.fire || this.prerolled.get(cue.id) === token ? epoch === this.epoch
      : this.stillWanted(layer, cue, token)
    this.deckQueue = this.deckQueue.then(async () => {
      if (!wanted()) return   // med čakanjem v vrsti je playhead že drugje: decka ne preklapljamo zastonj
      const want = target || this.homeDeck
      let slot: any = null
      let before: number | undefined   // clip v reži pred menjavo decka: dokler je tam, se deck še nalaga
      let old: Set<number> | undefined // clipi layerja pred menjavo, ko te reže ni (stolpec, izbrisan v Areni)
      const load = async () => {
        before ??= (slot ?? await this.slotJson(layer, cue))?.id
        if (before === undefined) old ??= new Set((await this.layerClips(layer) ?? []).map(k => k?.id))
        if (!want || !(await this.rest.selectDeck(want))) return
        this.shownDeck = want
        this.noteDeckSwitch()
        slot = await this.waitForSlot(layer, cue, before, old)
      }
      if (want && want !== this.shownDeck) await load()
      else {
        // Deck naj bi bil že prikazan. Operater ga je lahko pravkar zamenjal, poizvedba pa tega še ni
        // povedala: v reži je clip druge pesmi
        slot = await this.slotJson(layer, cue)
        if (!this.isCueClip(layer, cue, slot) && !this.onCueDeck(layer, cue, slot)) await load()
      }
      if (atMs !== undefined) { const d = atMs - Date.now(); if (d > 0) await sleep(d) }
      // Another clip or timeline, or (preroll) Stop or a jump while it waited: not on air now
      if (!wanted()) return
      // Clip, ki ga v reži ni, je lahko v Areni premaknjen: v drug stolpec (isti clip) ali na drug layer
      let away = false
      if (slot?.id !== cue.clipId) {
        const clips = await this.layerClips(layer)
        const moved = clips?.find(c => c?.id === cue.clipId)
        if (moved) slot = moved
        else away = !!clips
      }
      // Vrednosti stez v clip, preden se pokaže: sicer začne s tem, kar je shranjeno v decku
      if (!opts.fire && slot?.id === cue.clipId) {
        // Priprava ne sme zadržati ali preprečiti sprožitve: zastoj ali napaka = clip gre v eter brez nje
        const prepare = async () => {
          await this.flushResets(slot)
          await this.unfreeze(cue, slot)
          await this.primeLanes(cue, slot)
        }
        await Promise.race([prepare().catch(e => logEvent(`clip "${cue.clipName}" not prepared: ${(e as Error)?.message ?? e}`)), sleep(PRIME_MS)])
      }
      if (!wanted()) return
      const idx = this.indexOf(layer)
      if (idx >= 1) {
        // Šele zdaj je layer naš: preroll, ki ga je preklic (Stop, skok) ustavil pred tem, layerja ne
        // prisvoji, prejšnji clip na njem pa ostane naš (review 22. 12.)
        this.ownCue.set(layer, cue)
        // Po id-ju; po mestu samo clip, ki ga je v Areni zamenjal drug (id cuea ne obstaja več)
        // (clip, ki je zdaj na drugem layerju, ni cuejev: po id-ju bi ostal v etru na layerju, ki ga cue ne vodi)
        let ok = away ? false : await this.rest.connectClipById(cue.clipId)
        // V reži je bil, connect pa ga ne najde: Arena ravno nalaga drug deck (operaterjev klik). Deck
        // izbere še enkrat in poskuša, dokler ni naložen
        if (ok === false && slot?.id === cue.clipId && want && wanted() && (await this.rest.selectDeck(want))) {
          this.shownDeck = want
          this.noteDeckSwitch()
          for (const t0 = Date.now(); ok === false && Date.now() - t0 < DECK_LOAD_MS / 2 && wanted();) {
            await sleep(25)
            ok = await this.rest.connectClipById(cue.clipId)
          }
          if (!wanted()) return
        }
        // Prestavljen clip (drug layer): kar je zdaj v njegovi stari reži, ni cuejevo
        const moved = this.movedAway(layer, cue)
        let real = !moved && this.isCueClip(layer, cue, slot) ? slot : null
        if (ok === false && slot?.id !== cue.clipId && wanted()) {
          if (!real && !moved && cue.deckId !== undefined && !this.clipSlots.get(layer)?.has(cue.deckId)) real = await this.confirmSlot(layer, cue)
          // Po id-ju, ki je res v reži: med tem zamenjan deck da 404 in ne clipa druge pesmi
          if (real && wanted()) ok = await this.rest.connectClipById(real.id)
        }
        if (!ok) {
          // Deck je naložen, clipa pa ni: nadzor ga ne poskuša znova (vsak poskus bi zadržal druge cue)
          const gone = moved || (slot?.id !== cue.clipId && this.onCueDeck(layer, cue, slot))
          if (gone && !opts.fire) this.air.set(layer, { cueId: cue.id, on: false, tries: AIR_TRIES, at: Date.now() })
          logEvent(`clip "${cue.clipName}" not triggered: ${gone ? 'it is not in its slot in Arena' : 'its deck is not loaded in Arena'}`)
        }
        if (!opts.fire) {
          this.connectedAt.set(layer, Date.now())
          if (ok && real) this.airClip.set(layer, { cueId: cue.id, id: real.id })
        }
        void this.announceClip(layer, cue)
      }
    }).catch(() => {}).then(async () => {
      if (this.connecting.get(layer) === token) this.connecting.delete(layer)
      if (--this.deckJobs > 0) return
      this.deckReturning = true
      try {
        if (this.show?.deckReturn === false) { this.homeDeck = this.shownDeck; return }
        if (this.homeDeck && this.shownDeck !== this.homeDeck) {
          await sleep(30)
          const from = this.shownDeck
          if (await this.rest.selectDeck(this.homeDeck)) { this.shownDeck = this.homeDeck; this.noteDeckSwitch() }
          else this.returnOwed = { home: this.homeDeck, from, until: Date.now() + RETURN_OWED_MS }
        }
      } finally { this.deckReturning = false; this.deckSettledAt = Date.now() }
    })
    return token
  }

  // Connect na deck, ki naj bi bil prikazan. Po id-ju: zadnja poizvedba je lahko stara do 2 s in po
  // mestu bi se sprožil clip druge pesmi v isti reži (operater je pravkar odprl drug deck). Clipa ni
  // med naloženimi: v vrsto deckov, ki njegov deck izbere.
  private async connectShown(layer: number, cue: ClipCue, releaseMs: number, token: number, fire: boolean) {
    const epoch = this.epoch
    if (!fire) this.connecting.set(layer, token)
    const ok = this.movedAway(layer, cue) ? false : releaseMs > 0 ? await this.rest.connectClipById(cue.clipId) : null
    if (this.connecting.get(layer) === token) this.connecting.delete(layer)
    const wanted = fire ? epoch === this.epoch : this.stillWanted(layer, cue, token)
    if (ok === null) { if (!wanted) return; this.oscConnect(layer, cue, releaseMs) }   // REST ne odgovarja ali clip, ki ga gumb drži
    if (ok === false) {
      if (wanted) this.connectCue(layer, cue, releaseMs, undefined, { fire, queued: token })
      return
    }
    // Med čakanjem na Areno je playhead že zapustil clip: čiščenje (OSC) je lahko prehitelo connect (REST)
    if (!fire && this.unowned(layer)) { this.clearLayer(layer); return }
    if (!fire) this.connectedAt.set(layer, Date.now())
    void this.announceClip(layer, cue)
  }

  // Layerja ne vodi noben cue timelinea: clip, ki je pravkar prišel v eter, bi tam ostal
  private unowned(layer: number): boolean {
    return !this.detached && !this.activeCue.has(layer) && !this.ownCue.has(layer)
  }

  // Clipi layerja, kot jih Arena kaže zdaj; null = ni odgovora
  private async layerClips(layer: number): Promise<any[] | null> {
    const clips = (await this.rest.getJson(`/composition/layers/${this.indexOf(layer)}`) as any)?.clips
    return Array.isArray(clips) ? clips : null
  }

  // Cue je še v timelineu, na layerju, ki ni utišan, in nanj čaka to naročilo. Prejšnji timeline, ki
  // tega layerja ne vodi več, ne sme sprožiti ničesar
  private stillWanted(layer: number, cue: ClipCue, token: number): boolean {
    if (this.detached || !this.show || this.activeCue.get(layer) !== cue.id || this.connectToken.get(layer) !== token) return false
    const mutedGroups = mutedGroupIds(this.show)
    return this.show.tracks.some(t => t.type === 'layer' && !isMuted(t as LayerTrack, mutedGroups) && this.keyOf(t as LayerTrack) === layer
      && (t as LayerTrack).clips.some(c => c.id === cue.id))
  }

  // Reža kaže clip (ali prazno mesto) cuejevega decka, kot ga poznamo iz kompozicije
  private onCueDeck(layer: number, cue: ClipCue, c: any): boolean {
    return c?.id != null && cue.deckId !== undefined && !!this.clipSlots.get(layer)?.get(cue.deckId)?.has(c.id)
  }

  // Clip pod drugim id-jem na decku, ki ga še nismo videli: velja, ko je deck cuea res izbran in je v reži
  // dlje, kot traja nalaganje, isti clip z enakim imenom
  private async confirmSlot(layer: number, cue: ClipCue): Promise<any> {
    const read = async () => {
      const comp = await this.rest.getJson('/composition') as any
      const deck = (comp?.decks ?? []).find((d: any) => rv(d?.selected, false))
      const c = comp?.layers?.[this.indexOf(layer) - 1]?.clips?.[this.slotOf(layer, cue) - 1]
      return deck?.id === cue.deckId && c?.id != null && rv(c.connected, '') !== 'Empty'
        && !this.onOtherDeck(layer, cue, c) && sameClipName(String(rv(c.name, '')), cue.clipName) ? c : null
    }
    const a = await read()
    if (!a) return null
    await sleep(400)
    const b = await read()
    return b?.id === a.id ? b : null
  }

  // Clip cuea je v Areni zdaj na drugem layerju (premaknjen med urejanjem; id obdrži)
  private movedAway(layer: number, cue: ClipCue): boolean {
    let away = false
    for (const [l, decks] of this.clipSlots) for (const m of decks.values()) if (m.has(cue.clipId)) { if (l === layer) return false; away = true }
    return away
  }

  private onOtherDeck(layer: number, cue: ClipCue, c: any): boolean {
    for (const [d, m] of this.clipSlots.get(layer) ?? []) if (d !== cue.deckId && m.has(c?.id)) return true
    return false
  }

  private slotJson(layer: number, cue: ClipCue): Promise<any> {
    const idx = this.indexOf(layer)
    return idx >= 1 ? this.rest.getJson(`/composition/layers/${idx}/clips/${this.slotOf(layer, cue)}`) : Promise.resolve(null)
  }

  // Ali je clip iz reže res cuejev: isti id, ali clip, ki ga je na istem decku zamenjal drug. Clip
  // drugega decka v isti reži ni (Arena kaže drug deck ali se deck še nalaga)
  private isCueClip(layer: number, cue: ClipCue, c: any): boolean {
    if (c?.id == null || rv(c.connected, '') === 'Empty') return false
    if (c.id === cue.clipId) return true
    const decks = this.clipSlots.get(layer)
    const own = cue.deckId !== undefined ? decks?.get(cue.deckId) : undefined
    // Deck, ki smo ga že videli: velja samo, kar je na njem (isto ime v isti reži drugega decka ni dovolj)
    if (own) return own.has(c.id)
    if (cue.deckId === undefined || !this.decks.length) return true
    return false   // deck, ki ga še nismo videli: enako ime ni dokaz (confirmSlot)
  }

  // Cue pavziranega clipa (Arena pavzo videa shrani v deck in v kompozicijo: ustavljeno sredi pesmi,
  // potem odprt drug deck): clip, ki ga sproži timeline, teče. Prej je video ostal zamrznjen.
  private async unfreeze(cue: ClipCue, c: any) {
    const p = c?.transport?.controls?.playdirection
    if (!follows(cue) || p?.id == null || String(p.value) !== '||' || this.pausedDir.has(cue.clipId)) return
    logEvent(`clip "${cue.clipName}" was stored paused in Arena: set to play`)
    p.value = this.pausedFrom.get(cue.clipId) ?? '>'
    await this.rest.setParamById(p.id, p.value)
  }

  /** Kompozicija z naloženim deckom (EngineHost): clipi timelinea, ki so v decku ostali pavzirani, in
   *  vrnitve na default, ki do njih še niso prišle. */
  settleShownClips(layers: { clips?: any[] }[], polledAt: number) {
    if (this.detached || this.deckBusy(polledAt)) return
    let cues: Map<number, { cue: ClipCue; layer: number }> | null = null
    for (const l of layers) for (const c of l?.clips ?? []) {
      if (c?.id == null) continue
      if (this.owedResets.has(c.id)) void this.flushResets(c).catch(() => {})
      if (String(rv(c.transport?.controls?.playdirection, '')) !== '||' || String(rv(c.connected, '')).startsWith('Connected')) continue
      if (!cues) {
        cues = new Map()
        for (const t of this.show?.tracks ?? []) if (t.type === 'layer') for (const cue of (t as LayerTrack).clips) cues.set(cue.clipId, { cue, layer: this.keyOf(t as LayerTrack) })
      }
      const k = cues.get(c.id)
      // Clip, ki ga ta hip pripravljamo za connect, ustavimo sami
      if (k && !this.linkRunning.has(k.layer) && !this.linkPending.has(k.layer) && polledAt > (this.connectedAt.get(k.layer) ?? 0) + 200) void this.unfreeze(k.cue, c)
    }
  }

  /** Parameter clipa, ki naj gre na default, ko bo njegov deck naložen (id = parameter, ki ga je Arena
   *  že vrnila na default, 0 = ni uspelo). */
  oweReset(ref: ParamRef, id: number) {
    if (ref.scope !== 'clip' || ref.clipId == null || !Array.isArray(ref.path)) return
    let m = this.owedResets.get(ref.clipId)
    // Clip prikazanega decka: vrnitev velja in se shrani z deckom. Dolg bi pozneje povozil vrednost,
    // ki jo operater nastavi z roko
    const deck = this.decks[this.shownDeck - 1]?.id
    if (id && deck !== undefined && [...this.clipSlots.values()].some(d => d.get(deck)?.has(ref.clipId!))) {
      m?.delete(JSON.stringify(ref.path))
      return
    }
    if (!m) this.owedResets.set(ref.clipId, m = new Map())
    m.set(JSON.stringify(ref.path), { ref, id })
  }

  /** Ali parameter na playheadu vodi steza zdajšnjega timelinea (tudi že končana): njena vrednost gre v Areno znova. */
  keepDriven(paramId: number): boolean {
    if (!this.show || this.detached) return false
    const fps = this.show.frameRate, T = this.automationFrame()
    let kept = false
    for (const [a] of this.lanesByParam.get(paramId) ?? []) {
      if (a.enabled === false || !a.keyframes.length || this.overridden.has(a.id)) continue
      const t = this.show.tracks.find(t => (t.type === 'layer' || t.type === 'group') && (t as LayerTrack).automations.some(x => x.id === a.id))
      if (t?.type === 'layer' && this.followedCueAt(a, (t as LayerTrack).clips, T, fps) === -2) continue
      if (a.outside !== 'hold' && T < frameKeyframes(a.keyframes, fps, t => smpteToFrames(t, fps))[0].frame) continue
      this.owed.add(a.id); kept = true
    }
    if (kept) this.updateAllAutomation(T)
    return kept
  }

  private async flushResets(clip: any) {
    const owed = this.owedResets.get(clip?.id)
    if (!owed || !this.show) return
    this.owedResets.delete(clip.id)
    const fps = this.show.frameRate, T = this.automationFrame()
    const mutedGroups = mutedGroupIds(this.show)
    await Promise.all([...owed.values()].map(async ({ ref, id }) => {
      const info = resolveRef(clip, ref)
      if (!info || info.id === id) return   // isti parameter kot ob vrnitvi: je že na defaultu
      const lanes: AutomationSubTrack[] = []
      for (const t of this.show?.tracks ?? []) {
        if (t.type !== 'layer' || isMuted(t as LayerTrack, mutedGroups)) continue
        for (const a of (t as LayerTrack).automations) {
          if (a.enabled === false || !a.keyframes.length || !sameRef(a.ref, ref)) continue
          // Steza zdajšnjega timelinea ga že vodi: njegova vrednost je njena
          const first = frameKeyframes(a.keyframes, fps, t => smpteToFrames(t, fps))[0].frame
          if (this.followedCueAt(a, (t as LayerTrack).clips, T, fps) !== -2 && (T >= first || a.outside === 'hold')) return
          lanes.push(a)
        }
      }
      this.forgetParam(info.id)
      const ok = await this.rest.resetParam(info.id)
      this.forgetParam(info.id)
      for (const a of lanes) this.owed.add(a.id)
      if (!ok) this.oweReset(ref, 0)
    }))
  }

  // Clip drugega decka tik pred connectom: njegove steze dobijo id-je parametrov iz pravkar
  // naloženega decka (stari so mrtvi) in v clip gre vrednost na playheadu. Prej je clip, sprožen
  // sredi pesmi po koncu fade-ina, ostal na opacity, ki je bila shranjena v decku (skoraj črn).
  private async primeLanes(cue: ClipCue, clip: any) {
    if (!this.show) return
    const fps = this.show.frameRate, mutedGroups = mutedGroupIds(this.show)
    const T = Math.max(this.automationFrame(), smpteToFrames(cue.time, fps))
    const found: { auto: AutomationSubTrack; target: LaneTarget }[] = []
    const perParam = new Map<number, number>()
    for (const t of this.show.tracks) {
      if (t.type !== 'layer' || isMuted(t as LayerTrack, mutedGroups)) continue
      for (const auto of (t as LayerTrack).automations) {
        if (auto.enabled === false || !auto.keyframes.length || auto.ref?.scope !== 'clip' || auto.ref.clipId !== cue.clipId) continue
        const info = resolveRef(clip, auto.ref)
        if (!info) continue
        found.push({ auto, target: { paramId: info.id, kind: info.kind, min: info.min, max: info.max, options: info.options } })
        perParam.set(info.id, (perParam.get(info.id) ?? 0) + 1)
      }
    }
    const sent: Promise<unknown>[] = []
    for (const { auto, target } of found) {
      this.targets.set(auto.id, target)
      this.seenParam.set(auto.id, target.paramId)
      this.lastSeen.delete(auto.id)
      this.lastSent.delete(auto.id)
      this.owed.add(auto.id)
      // Več stez istega parametra: katera velja, odloči updateAllAutomation (owed)
      if (perParam.get(target.paramId)! > 1 || this.overridden.has(auto.id) || this.touchedAt.has(auto.id)) continue
      const kind = auto.kind ?? 'range'
      const kfs = frameKeyframes(auto.keyframes, fps, t => smpteToFrames(t, fps))
      if (T < kfs[0].frame && auto.outside !== 'hold') continue
      const v = sampleLane(kfs, T, kind)
      if (!v) continue
      const real = toRestValue(target.kind ?? kind, v.value, target, v.option)
      this.leapAt.set(target.paramId, { at: Date.now(), was: undefined })
      this.noteSent(target.paramId, real)
      this.lastSeen.set(auto.id, real)
      sent.push(this.rest.setParamById(target.paramId, real))
    }
    if (!found.length) return
    this.syncWsParams()
    this.indexLanes()
    await Promise.all(sent)
  }

  // Arena da parametrom clipa ob vsakem nalaganju njegovega decka nove id-je (izmerjeno 26. 12.).
  // Okno decka, ki ga engine prikaže samo za connect, ne vidi: id-ji, ki si jih je zapomnilo, so
  // mrtvi in steze clipa ne bi prišle v Areno. Clip, ki igra, svoje id-je obdrži: okno jih dobi od
  // tu takoj po connectu in še pozneje, če se je deck nalagal dolgo.
  private async announceClip(layer: number, cue: ClipCue) {
    let shown = false
    for (const wait of [20, 80, 400, 1500]) {
      await sleep(wait)
      if (this.detached) return
      const c = await this.rest.getJson(`/composition/clips/by-id/${cue.clipId}`)
      if (c?.id !== cue.clipId || !String(rv(c.connected, '')).startsWith('Connected')) continue
      this.eventCb?.('engine:clip', c)
      const first = !shown   // Connected se pokaže šele 4 do 48 ms po connectu, lahko torej po prvem čakanju
      shown = true
      // Na prikazanem decku je bil v Areni shranjen pavziran: steče in gre na playhead
      if (first && this.transport.playing && this.activeCue.get(layer) === cue.id && follows(cue) && !this.linkRunning.has(layer)
        && String(rv(c.transport?.controls?.playdirection, '')) === '||' && !this.pausedDir.has(cue.clipId)) {
        await this.unfreeze(cue, c)
        this.linkClip(layer, cue)
      }
    }
  }

  // The cue's clip: by its id, else the clip in its slot. Arena gives every clip a new id when it
  // loads the composition again; OSC connects by slot, so without this the clip went on air
  // unpaused (stopped timeline, clip looping in Arena) and nothing could position it
  private async clipJsonOf(layer: number, cue: ClipCue): Promise<any> {
    const byId = this.movedAway(layer, cue) ? null : await this.rest.getJson(`/composition/clips/by-id/${cue.clipId}`)
    // An old id can still answer as an empty slot (of another deck): not the cue's clip
    if (byId?.transport?.position && rv(byId.connected, '') !== 'Empty') return byId
    const deck = this.deckIndexOf(cue)
    if (deck && deck !== this.shownDeck) return null   // the slot shows another deck's clip
    const c = await this.slotJson(layer, cue)
    return this.isCueClip(layer, cue, c) ? c : null
  }

  // Until the slot reports the cue's clip (deck loaded), at most DECK_LOAD_MS. Returns the slot's clip
  // as last seen: the cue's, or the one that replaced it in Arena (isCueClip), or another deck's when
  // the deck is still not there
  private async waitForSlot(layer: number, cue: ClipCue, before?: number, old?: Set<number>): Promise<any> {
    const t0 = Date.now()
    let c: any = null, again = false
    while (Date.now() - t0 < DECK_LOAD_MS) {
      if (this.indexOf(layer) < 1) return null
      c = await this.slotJson(layer, cue)
      if (c?.id === cue.clipId) return c
      // Reža je dobila drug clip, kot je bil pred menjavo: deck je naložen, cuejevega clipa pa ni
      // (clip drugega znanega decka: operater je vmes kliknil drugam, spodaj izbere še enkrat)
      // Reže ni (izbrisan stolpec): deck je naložen, ko layer kaže njegove clipe ali nobenega od prejšnjih.
      // Brez tega bi vrsta čakala 2 s in zadržala cuee vseh layerjev. Cue brez decka nima česa čakati
      if (cue.deckId === undefined) { if (c?.id != null || await this.layerClips(layer)) return c }
      else if (c?.id == null) {
        const clips = await this.layerClips(layer), own = this.clipSlots.get(layer)?.get(cue.deckId)
        if (clips && (clips.some(k => own?.has(k?.id)) || (!!old?.size && !clips.some(k => old.has(k?.id))))) return c
      }
      if (c?.id != null && (this.onCueDeck(layer, cue, c) || (before !== undefined && c.id !== before && !this.onOtherDeck(layer, cue, c)))) return c
      // Operater je med nalaganjem kliknil drug deck: še enkrat izbere pravega
      if (!again && Date.now() - t0 > DECK_LOAD_MS / 3) {
        again = true
        const want = this.deckIndexOf(cue)
        if (want && (await this.rest.selectDeck(want))) this.noteDeckSwitch()
      }
      await sleep(8)
    }
    return c
  }

  // Every clip the timeline connects goes through here: the layer's clip is ours from now on
  // Returns true when the connect also brings the clip to the playhead (no linkClip needed):
  // a clip starting inside its media (mediaStart), or any following clip while stopped, is
  // paused, positioned and then connected, so Resolume never shows its first frame.
  private connectLayer(layer: number, cue: ClipCue, releaseMs: number, atMs?: number): boolean {
    this.restoreLayer(layer, cue.clipId)
    const target = this.deckIndexOf(cue)
    const shown = this.deckJobs === 0 && (!target || target === this.shownDeck || !this.decks.length)
    const prepared = shown && atMs === undefined && (mediaStartOf(cue) > 0 || (!this.transport.playing && follows(cue)))
    // The layer is this clip's before the connect job runs (it checks it)
    this.linkedSig.set(layer, linkSig(cue))
    this.activeCue.set(layer, cue.id)
    this.ownCue.set(layer, cue)
    this.connectedAt.set(layer, Date.now())
    if (prepared) {
      this.connectToken.set(layer, ++this.tokenSeq)
      this.linkPending.set(layer, { cue, delayMs: 0, check: false, connectMs: releaseMs })
      if (!this.linkRunning.has(layer)) void this.runLinks(layer)
    } else this.connectCue(layer, cue, releaseMs, atMs)
    return prepared
  }

  private clearLayer(layer: number) {
    this.restoreLayer(layer)
    const idx = this.indexOf(layer)
    if (idx >= 1) this.osc.clearLayer(idx, Math.abs(layer))
    this.activeCue.delete(layer)
    this.ownCue.delete(layer)
  }

  // Clips we paused on a layer get their play direction back when they leave it, so a clip
  // the operator triggers later by hand doesn't sit frozen
  private restoreLayer(layer: number, keepClipId?: number) {
    for (const [clipId, p] of this.pausedDir) {
      if (p.layer !== layer || clipId === keepClipId) continue
      this.pausedDir.delete(clipId)
      this.rest.setParamById(p.paramId, p.value)
    }
  }

  /** All clips we paused play on (the app quits). Resolves when Resolume has answered. */
  restoreAllClips(): Promise<unknown> {
    const sent = [...this.pausedDir.values()].map(p => this.rest.setParamById(p.paramId, p.value))
    this.pausedDir.clear()
    return Promise.all(sent)
  }

  // Bring a connected clip's media to the playhead: position = time since the clip's start
  // (Timeline transport; speed, in/out and play mode applied), paused while the transport is
  // stopped. One job per layer, the newest request wins (scrubbing sends many). Clips set to
  // run free (follow: false) are left alone.
  private linkClip(layer: number, cue: ClipCue, delayMs = 0) {
    this.linkedSig.set(layer, linkSig(cue))
    if (!follows(cue)) return
    if (this.linkPending.get(layer)?.connectMs !== undefined && this.linkPending.get(layer)!.cue.id === cue.id) return   // its connect positions it
    this.linkPending.set(layer, { cue, delayMs, check: false })
    if (!this.linkRunning.has(layer)) void this.runLinks(layer)
  }

  // Drift guard: read where a playing clip is and correct it only when it is more than
  // DRIFT_FRAMES off (a small LTC jump, a stall). A link already queued wins.
  private checkClip(layer: number, cue: ClipCue) {
    if (!follows(cue) || this.linkPending.has(layer) || this.linkRunning.has(layer)) return
    this.linkPending.set(layer, { cue, delayMs: 0, check: true })
    void this.runLinks(layer)
  }

  private async runLinks(layer: number) {
    this.linkRunning.add(layer)
    try {
      for (let job = this.linkPending.get(layer); job; job = this.linkPending.get(layer)) {
        this.linkPending.delete(layer)
        if (this.deckJobs > 0) await this.deckQueue      // cross-deck connect still running
        if (job.delayMs > 0) await sleep(job.delayMs)    // Resolume restarts a clip on connect
        // The shown deck didn't have the clip: connected from the queue, and Resolume restarts it then
        if (this.deckJobs > 0) { await this.deckQueue; if (job.delayMs > 0) await sleep(job.delayMs) }
        if (this.linkPending.has(layer)) continue
        await this.syncClip(layer, job.cue, job.check, job.connectMs)
      }
    } finally { this.linkRunning.delete(layer) }
  }

  // connectMs: connect the clip here (prepared connect, see connectLayer), release after ms
  private async syncClip(layer: number, cue: ClipCue, check = false, connectMs?: number) {
    if (!this.show || this.detached || this.activeCue.get(layer) !== cue.id) return   // another clip took the layer
    const t0 = this.transport.exactFrame()
    const c = await this.clipJsonOf(layer, cue)
    if (this.detached || this.activeCue.get(layer) !== cue.id) return   // detached, or another clip took the layer, while Resolume answered
    const pos = c?.transport?.position, dirP = c?.transport?.controls?.playdirection
    if (connectMs !== undefined && (!pos || !dirP)) { this.connectCue(layer, cue, connectMs); if (follows(cue)) this.linkClip(layer, cue, LINK_AFTER_CONNECT_MS); return }
    if (!pos || !dirP || this.activeCue.get(layer) !== cue.id) return
    const fps = this.show.frameRate
    const playing = this.transport.playing
    if (connectMs !== undefined) { await this.connectPositioned(layer, cue, c, connectMs); return }
    if (check && !playing) return
    const dir = String(dirP.value)
    const setDirection = async () => {
      if (playing) {
        const p = this.pausedDir.get(cue.clipId)
        this.pausedDir.delete(cue.clipId)
        if (p && dir === '||') await this.rest.setParamById(dirP.id, p.value)   // id iz clipa: shranjeni je po novem nalaganju decka mrtev
      } else if (dir !== '||') {   // a clip the operator paused stays theirs
        this.pausedDir.set(cue.clipId, { layer, paramId: dirP.id, value: dir })
        this.pausedFrom.set(cue.clipId, dir)
        await this.rest.setParamById(dirP.id, '||')
      }
    }
    if (!playing && !check) await setDirection()   // pause first, so the position set below holds
    if (this.detached) {
      // UNLINK while the pause was in flight: it may have landed after detach's restore
      if (!playing && !check && dir !== '||') { this.pausedDir.delete(cue.clipId); await this.rest.setParamById(dirP.id, dir) }
      return
    }
    if (check) {
      // Compare with where the media should have been when Resolume answered (the middle of
      // the request); a loop wrapping between the two counts the short way round
      const want = mediaMsAt(cue, c, (t0 + this.transport.exactFrame()) / 2, fps)
      if (want === null || dir === '||') return
      const len = Number(pos.out ?? pos.max ?? 0) - Number(pos.in ?? pos.min ?? 0)
      let off = Math.abs(Number(pos.value) - want)
      if (rv(c.transport.controls?.playmode, 'Loop') === 'Loop' && len > 0) off = Math.min(off, len - off)
      if (off <= (DRIFT_FRAMES * 1000) / fps) return
    }
    const ms = mediaMsAt(cue, c, playing ? this.transport.exactFrame() : this.transport.now(), fps)
    if (ms !== null) await this.rest.setParamById(pos.id, ms)
    if (check) return
    if (playing) await setDirection()   // resume once the media is on the playhead
  }

  // Prepared connect: positioned, then connected with the clip's "playmodeaway" set to Continue
  // for the moment, so Resolume keeps the position instead of restarting the clip (measured:
  // with Restart the reset lands on Resolume's next frame, sometimes after our position set).
  // A clip that should hold on the playhead (stopped) is paused first. The clip's own setting
  // is put back once Resolume has taken the connect.
  private async connectPositioned(layer: number, cue: ClipCue, c: any, releaseMs: number) {
    const fps = this.show!.frameRate
    const pos = c.transport.position, dirP = c.transport.controls.playdirection
    const awayP = c.transport.controls.playmodeaway
    // Pavziran že v decku: kot da bi ga ustavili mi, Play ga požene
    if (follows(cue) && String(dirP.value) === '||' && !this.pausedDir.has(cue.clipId))
      this.pausedDir.set(cue.clipId, { layer, paramId: dirP.id, value: this.pausedFrom.get(cue.clipId) ?? '>' })
    const dir = String(dirP.value)
    const away = awayP ? String(awayP.value) : null
    const hold = !this.transport.playing && follows(cue)
    // The three sets are independent (each only has to land before the connect): sent together,
    // the connect waits one round trip, not three: during playback every one of them is late
    // A free-running clip starts from its own start, a following one from the playhead
    const ms = mediaMsAt(cue, c, follows(cue) ? this.transport.exactFrame() : smpteToFrames(cue.time, fps), fps)
    await Promise.all([
      awayP && away !== 'Continue' ? this.rest.setParamById(awayP.id, 'Continue') : null,
      hold && dir !== '||' ? this.rest.setParamById(dirP.id, '||') : null,
      ms !== null ? this.rest.setParamById(pos.id, ms) : null,
    ])
    const restoreAway = () => { if (awayP && away && away !== 'Continue') setTimeout(() => this.rest.setParamById(awayP.id, away), AWAY_RESTORE_MS) }
    // Another clip took the layer meanwhile, or UNLINK came while the sets were in flight: no
    // connect, and a clip we just paused plays on (its pause landed after detach's restore)
    if (this.detached || this.activeCue.get(layer) !== cue.id) {
      if (hold && dir !== '||') this.rest.setParamById(dirP.id, dir)
      restoreAway()
      return
    }
    // Po id-ju: med pripravo je lahko cue drugega layerja zamenjal deck, po mestu bi se sprožil tuj clip
    const ok = this.movedAway(layer, cue) ? false : releaseMs > 0 ? await this.rest.connectClipById(cue.clipId) : null
    // UNLINK ali drug clip, medtem ko je Arena odgovarjala: pavza je naša, clip teče naprej
    if (this.detached || this.activeCue.get(layer) !== cue.id) {
      if (hold && dir !== '||') void this.rest.setParamById(dirP.id, dir)
      restoreAway()
      if (ok && this.unowned(layer)) this.clearLayer(layer)
      return
    }
    if (ok === null) this.oscConnect(layer, cue, releaseMs)
    else if (ok === false) {
      if (hold && dir !== '||') void this.rest.setParamById(dirP.id, dir)
      restoreAway()
      this.connectCue(layer, cue, releaseMs)
      this.linkClip(layer, cue, LINK_AFTER_CONNECT_MS)
      return
    }
    this.connectedAt.set(layer, Date.now())   // the poll's grace counts from the real connect
    restoreAway()
    if (hold) {
      if (dir !== '||') { this.pausedDir.set(cue.clipId, { layer, paramId: dirP.id, value: dir }); this.pausedFrom.set(cue.clipId, dir) }
      return
    }
    // Playing (or running free): a clip we had paused before gets its direction back
    const p = this.pausedDir.get(cue.clipId)
    this.pausedDir.delete(cue.clipId)
    if (dir === '||' && p) await this.rest.setParamById(dirP.id, p.value)
  }

  // Kar vemo o clipih v Areni, ne velja več (Play, skok, Arena znova zagnana): preveri znova
  private forgetAir() {
    this.air.clear()
    this.airTaken.clear()
    this.airWant.clear()
  }

  // Med predvajanjem: clip pod playheadom mora v Areni igrati, ne glede na to, kako se je playhead
  // znašel v njem. Prej je clip sprožil samo prehod čez njegov začetek (ali Play in skok): po unmute,
  // clipu, postavljenem pod playhead, in connectu, ki se je izgubil, ni bilo do naslednjega cuea nič.
  // Operater ima prednost: clip, ki je že igral in ga je ugasnil ali zamenjal, ostane ugasnjen do
  // skoka, Play ali naslednjega cuea.
  private superviseClips(T: number) {
    if (!this.show || !this.arenaOk) return
    const fps = this.show.frameRate, now = Date.now()
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type !== 'layer') continue
      const lt = track as LayerTrack, layer = this.keyOf(lt)
      if (!layer || this.indexOf(layer) < 1) continue
      const clip = isMuted(lt, mutedGroups) ? null : clipAt(lt, T, fps)
      if (!clip) { this.airWant.delete(layer); continue }
      if (this.airTaken.get(layer) === clip.id || !this.deckKnown(clip)) continue
      if (this.airBusy.has(layer) || this.connecting.has(layer) || this.linkRunning.has(layer) || this.linkPending.has(layer)) continue
      const a = this.air.get(layer)
      const known = a?.cueId === clip.id ? a : null
      if (known && (known.tries >= AIR_TRIES || now < known.at + Math.max(1, known.tries) * 700)) continue
      if (this.activeCue.get(layer) === clip.id) {
        if (known?.on || now < (this.connectedAt.get(layer) ?? 0) + AIR_GRACE_MS) continue
      } else {
        // Clip, ki ga roka ravno vleče čez playhead, se ne sproži sproti
        const sig = `${linkSig(clip)}|${clip.duration}`, w = this.airWant.get(layer)
        if (w?.sig !== sig) { this.airWant.set(layer, { sig, since: now }); continue }
        if (now - w.since < AIR_CHECK_MS) continue
      }
      void this.checkAir(layer, clip)
    }
  }

  // Deck cuea je v kompoziciji, ki jo ima Arena (ne ugibamo po mestu: druga kompozicija, nalaganje)
  private deckKnown(cue: ClipCue) {
    return cue.deckId === undefined || !this.decks.length || this.decks.some(d => d.id === cue.deckId || (!!cue.deckName && d.name === cue.deckName))
  }

  private async checkAir(layer: number, cue: ClipCue) {
    this.airBusy.add(layer)
    try {
      const real = this.airClip.get(layer)
      let c: any = await this.rest.clipById(real?.cueId === cue.id ? real.id : cue.clipId)
      const deck = this.deckIndexOf(cue)
      if (c === false && (!deck || deck === this.shownDeck)) {
        // Clip pod drugim id-jem v isti reži (zamenjan v Areni)
        const s = await this.slotJson(layer, cue)
        c = s === null ? null : this.isCueClip(layer, cue, s) ? s : false
      }
      // Arena ni odgovorila: to ne pove, da clip ne igra. Preveri pozneje
      if (c === null) {
        const w = this.air.get(layer)
        this.air.set(layer, { cueId: cue.id, on: false, tries: w?.cueId === cue.id ? w.tries : 0, at: Date.now() })
        return
      }
      // Medtem ko je Arena odgovarjala: ustavljeno, drug clip, operater, connect že na poti
      if (!this.show || this.detached || !this.arenaOk || !this.transport.playing || this.airTaken.get(layer) === cue.id || this.connecting.has(layer)) return
      const lt = this.show.tracks.find(t => t.type === 'layer' && this.keyOf(t as LayerTrack) === layer) as LayerTrack | undefined
      if (!lt || isMuted(lt, mutedGroupIds(this.show)) || clipAt(lt, this.transport.now(), this.show.frameRate)?.id !== cue.id) return
      const was = this.air.get(layer), tries = was?.cueId === cue.id ? was.tries : 0
      const ours = this.activeCue.get(layer) === cue.id
      if (ours && Date.now() < (this.connectedAt.get(layer) ?? 0) + AIR_GRACE_MS) return   // connect je pravkar odšel
      if (String(rv(c && c.connected, '')).startsWith('Connected')) {
        this.air.set(layer, { cueId: cue.id, on: true, tries, at: Date.now() })
        // Že igra (aplikacija znova zagnana sredi showa): prevzame ga brez novega connecta
        if (!ours) {
          this.restoreLayer(layer, cue.clipId)
          this.activeCue.set(layer, cue.id)
          this.ownCue.set(layer, cue)
          this.linkClip(layer, cue)
        }
        return
      }
      // 'Play Once & Clear', ki se je že odvrtel: Arena ga je sama ugasnila, ne sproži se znova
      const pos = c?.transport?.position
      const ms = pos && rv(c.transport.controls?.playmode, '') === 'Play Once & Clear' ? mediaMsAt(cue, c, this.transport.exactFrame(), this.show.frameRate) : null
      if (ms !== null && ms >= Number(pos.out ?? pos.max)) {
        this.air.set(layer, { cueId: cue.id, on: false, tries: AIR_TRIES, at: Date.now() })
        return
      }
      this.air.set(layer, { cueId: cue.id, on: false, tries: tries + 1, at: Date.now() })
      logEvent(`clip "${cue.clipName}" is not on air at the playhead: connecting it (${tries + 1})`)
      if (!ours) { if (!this.connectLayer(layer, cue, 50)) this.linkClip(layer, cue, LINK_AFTER_CONNECT_MS); return }
      this.connectedAt.set(layer, Date.now())
      this.connectCue(layer, cue, 50)
      this.linkClip(layer, cue, LINK_AFTER_CONNECT_MS)
    } finally { this.airBusy.delete(layer) }
  }

  // Drift guard over every following clip the playhead is in (playing only)
  private checkClips(T: number) {
    if (!this.show) return
    const fps = this.show.frameRate
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type !== 'layer') continue
      const lt = track as LayerTrack
      const layer = this.keyOf(lt)
      if (!layer || isMuted(lt, mutedGroups)) continue
      const clip = clipAt(lt, T, fps)
      if (clip && this.activeCue.get(layer) === clip.id) this.checkClip(layer, clip)
    }
  }

  // Connected clips from a composition poll (shown deck): a layer the operator cleared or
  // retriggered in Resolume is not ours any more, so the next seek connects our clip again
  // instead of only moving its position. Polls started before our last connect are ignored.
  noteClipStates(layers: { id?: number; clips?: { id: number; connected?: unknown }[] }[], polledAt: number) {
    if (this.bootPending && !this.deckBusy(polledAt)) {
      this.bootComp = layers.map(l => ({ id: l?.id, on: (l?.clips ?? []).filter(c => String(rv(c?.connected as any, '')).startsWith('Connected')).map(c => c.id) }))
      if (this.show) this.adoptBoot()
    }
    if (!this.show || this.deckBusy(polledAt)) return
    const cues = new Map<string, ClipCue>()
    for (const t of this.show.tracks) if (t.type === 'layer') for (const c of (t as LayerTrack).clips) cues.set(c.id, c)
    for (const [layer, cueId] of this.activeCue) {
      const cue = cues.get(cueId)
      if (!cue || this.polledOn(layer, cue, layers, polledAt) !== false) continue
      const a = this.air.get(layer)
      if (a?.cueId === cueId && a.on) this.airTaken.set(layer, cueId)   // že je igral: ugasnil ga je operater
      this.activeCue.delete(layer)
      this.ownCue.delete(layer)
      this.restoreLayer(layer)
    }
    // Clipi, ki so naši, pa jih zgornja zanka ne vidi (cue prejšnjega
    // timelinea): ko jih v Areni ni več, layer ni več naš. Tu se nič ne pošlje.
    for (const [layer, cue] of this.ownCue) {
      if (this.activeCue.get(layer) === cue.id && cues.has(cue.id)) continue
      if (this.polledOn(layer, cue, layers, polledAt) !== false) continue
      this.ownCue.delete(layer)
      if (this.activeCue.get(layer) === cue.id) this.activeCue.delete(layer)
    }
  }

  // Zagon sredi showa: kar je v Areni povezano in je clip naloženega timelinea na tistem layerju,
  // je naše (enkrat). Kompozicija kaže samo clipe prikazanega decka: clipe drugih deckov vprašamo
  // po id-ju (odgovori samo clip, ki je povezan).
  private adoptBoot() {
    const comp = this.bootComp
    this.bootPending = false
    this.bootComp = null
    if (!comp || !this.show) return
    const asked = new Set<number>()
    for (const t of this.show.tracks) {
      if (t.type !== 'layer') continue
      const lt = t as LayerTrack, layer = this.keyOf(lt)
      if (!layer || !lt.clips.length || this.ownCue.has(layer)) continue
      const on = (layer > 0 ? comp.find(l => l.id === layer) : comp[-layer - 1])?.on ?? []
      const cue = lt.clips.find(c => on.includes(c.clipId))
      if (cue) { this.ownCue.set(layer, cue); continue }
      if (on.length) continue   // na layerju je clip prikazanega decka, ki ni od timelinea
      for (const c of lt.clips) {
        const deck = this.deckIndexOf(c)
        if (!deck || deck === this.shownDeck || asked.has(c.clipId) || asked.size >= BOOT_ASK_MAX) continue
        asked.add(c.clipId)
        void this.rest.getJson(`/composition/clips/by-id/${c.clipId}`).then(j => {
          if (String(rv(j?.connected, '')).startsWith('Connected') && !this.ownCue.has(layer)) this.ownCue.set(layer, c)
        }).catch(() => {})
      }
    }
  }

  // Ali poizvedba kaže cuejev clip povezan na njegovem layerju. null = poizvedba tega ne pove
  // (začeta pred našim connectom, connect še na poti, clip drugega decka)
  private polledOn(layer: number, cue: ClipCue, layers: { id?: number; clips?: { id: number; connected?: unknown }[] }[], polledAt: number): boolean | null {
    if (polledAt < (this.connectedAt.get(layer) ?? 0) + 200) return null
    // A prepared connect still on its way (REST sets before the OSC connect): not disconnected
    if (this.linkPending.get(layer)?.connectMs !== undefined || this.linkRunning.has(layer)) return null
    // Layer v tej kompoziciji po id-ju (steza brez id-ja po mestu), ne po mestu iz showa
    const clips = (layer > 0 ? layers.find(l => l?.id === layer) : layers[-layer - 1])?.clips
    const deck = this.deckIndexOf(cue)
    if (deck && deck !== this.shownDeck) return null
    const clip = clips?.find(c => c.id === cue.clipId) ?? clips?.[this.slotOf(layer, cue) - 1]   // id gone: its slot (as Arena has it now)
    return String(rv(clip?.connected as any, '')).startsWith('Connected')
  }

  /** REC armed: operator changes in Resolume become keyframes instead of overrides. */
  setRecordArmed(armed: boolean) {
    this.recordArmed = armed
    if (!armed && this.freeParams.size) { this.freeParams.clear(); this.syncWsParams() }
    if (!armed && this.recordTimer) { clearTimeout(this.recordTimer); this.recordTimer = null; this.recordPending.clear() }
  }

  // Detached (the emergency switch): the timeline lets go of Arena. Nothing is sent, connected,
  // paused or cleared; clips in Arena play on as they are and parameters stay where they are.
  // The transport is stopped and LTC ignored by the engine host. Selecting a timeline (GO, a
  // card, Follow TC) or Re-attach ends it.
  private detached = false
  get isDetached() { return this.detached }

  detach() {
    if (this.detached) return
    this.detached = true
    this.epoch++                 // queued cross-deck connects are off
    this.linkPending.clear()     // queued clip moves too
    this.dropPrerolled()         // and their preroll marks (else a later Play skips the connect)
    this.restPending.clear()     // values held back for sending
    this.ws.clearPending()
    if (this.tempoTimer) { clearTimeout(this.tempoTimer); this.tempoTimer = null }   // tempo tudi
    if (this.recordTimer) { clearTimeout(this.recordTimer); this.recordTimer = null; this.recordPending.clear() }
    // Clips we hold paused on the playhead (stopped) run on: Arena is on its own now
    void this.restoreAllClips()
    // Layerji dobijo svoj čas prehoda nazaj: kar operater sproži zdaj, se meša po njegovem
    void this.restoreTransitions()
  }

  /** Back under the timeline: nothing is sent until the transport moves (Play, LTC, a locate). */
  attach() {
    if (!this.detached) return
    this.detached = false
    this.linkedPlaying = this.transport.playing   // no play / stop edge from the detached time
    this.wasPlaying = this.transport.playing
    this.lastFrame = this.transport.now()
    // What the operator did in Arena meanwhile is the new baseline, not a MANUAL takeover; every
    // lane sends again at the next move (Play on the same frame too), the timeline takes Arena back
    this.lastSeen.clear()
    this.lastSent.clear()
    this.wasInside.clear()
    this.paramWinner.clear()
    this.tempoSent = null   // tempo timelinea gre spet v Areno
    // Naš clip, ki po poizvedbah še igra (ownCue), se ne sproži znova: ponovni connect bi ga na izhodu za
    // hip vrgel na začetek. Dobi samo položaj; če ga je operater ravno zamenjal, to med predvajanjem
    // ugotovi superviseClips in clip sproži. Ostali se ob naslednjem premiku povežejo znova
    this.activeCue.clear()
    for (const t of this.show?.tracks ?? []) if (t.type === 'layer') {
      const layer = this.keyOf(t as LayerTrack), own = this.ownCue.get(layer)
      if (own && (t as LayerTrack).clips.some(c => c.id === own.id)) this.activeCue.set(layer, own.id)
    }
    this.forgetAir()
  }

  /** Tempo timelinea takoj v Areno (RELINK): timeline z BPM je spet master, tudi ustavljen in
   *  tudi, če je kdo med UNLINK tempo v Areni spremenil. */
  retakeTempo() {
    this.tempoSent = null
    this.updateTempo(this.transport.now(), true)
  }

  /** The show's state at the playhead now (clips, lanes), whether or not the frame changed. */
  recallNow() {
    const T = this.transport.now()
    this.recallStateAt(T)
    this.lastFrame = T
    this.linkTransport(T, true)
  }

  /** A parameter was reset to its default: lanes on it send again as soon as they cover the playhead. */
  forgetParam(paramId: number) {
    for (const [laneId, t] of this.targets) if (t.paramId === paramId) { this.lastSent.delete(laneId); this.wasInside.delete(laneId); this.lastSeen.delete(laneId) }
    this.resetAt.set(paramId, Date.now())
    this.sentAt = Date.now()   // z njim se premaknejo povezani parametri
  }
  // Parameters the app reset to their default: the change that follows is ours, not the operator's
  private resetAt = new Map<number, number>()

  /** Sličica za vrednosti ob urejanju: med predvajanjem točna (decimalna), kot jo pošilja tick;
   *  zaokrožena bi bila do pol sličice zadaj in vrednosti bi skakale naprej in nazaj. */
  private automationFrame() {
    return this.transport.playing ? this.transport.exactFrame() : this.transport.now()
  }

  /** Hand overridden lanes back to the timeline (all, or the given ids). */
  reenable(ids?: string[]) {
    for (const id of ids ?? [...this.overridden.keys()]) {
      this.overridden.delete(id)
      this.lastSent.delete(id)
    }
    this.emitOverrides()
    this.updateAllAutomation(this.automationFrame(), true)   // nothing while detached
  }

  /** Value set by the app itself (engine or inspector fader): not an operator change. */
  noteSent(paramId: number, value: number | string | boolean) {
    const now = Date.now()
    this.sentAt = now
    let list = this.recentSent.get(paramId)
    if (!list) this.recentSent.set(paramId, list = [])
    while (list.length && now - list[0].at >= LATE_ECHO_MS) list.shift()
    list.push({ value, at: now })
  }

  // Koliko časa šteje vrednost, ki jo Arena vrne, za naš odmev. Arena, ki med prehodom zastane, vrne naše
  // vrednosti šele, ko dohiti: steza bi šla v MANUAL in obstala sredi prehoda. Izbire in stikala imajo malo
  // vrednosti (operater, ki stikalo vrne, ni odmev): zanje dolgo samo med nalaganjem decka
  private echoMs(now: number, t: LaneTarget) {
    return (t.kind !== 'choice' && t.kind !== 'boolean') || now - this.deckChangedAt < LATE_ECHO_MS ? LATE_ECHO_MS : ECHO_MS
  }

  private isEcho(paramId: number, value: number | string | boolean, t: LaneTarget): boolean {
    const now = Date.now()
    if (now - (this.resetAt.get(paramId) ?? 0) < ECHO_MS) return true
    return (this.recentSent.get(paramId) ?? []).some(e => { const age = now - e.at
      // Pozen odmev mora biti natanko poslana vrednost, sicer bi počasen premik roke štel za našega
      return age < ECHO_MS ? sameValue(e.value, value, t) : !this.recordArmed && age < this.echoMs(now, t) && sameValue(e.value, value, t, AUTOMATION_STEP) })
  }

  private emitOverrides() { this.eventCb?.('engine:overrides', Object.fromEntries(this.overridden)) }

  // Ticks only fire when the frame changes; play/stop/locate call this so the UI
  // sees the new transport state even when the frame stays the same.
  notify() { this.tickCb?.(this.transport.now()) }

  start() {
    if (this.tickHandle) return
    this.tickHandle = setInterval(() => this.tick(), 8)
    this.watchHandle = setInterval(() => { this.watchManualChanges().catch(e => console.error('[scheduler] watch error', e)) }, 250)
    this.ws.start()
  }

  stop() {
    if (this.tickHandle) { clearInterval(this.tickHandle); this.tickHandle = null }
    if (this.watchHandle) { clearInterval(this.watchHandle); this.watchHandle = null }
    this.ws.stop()
  }

  // Automated lanes Resolume should be watched for, with their targets (muted / disabled skip)
  private *watchedLanes(): Generator<[AutomationSubTrack, LaneTarget]> {
    if (!this.show) return
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type === 'group' ? (track as GroupTrack).muted
        : track.type !== 'layer' || isMuted(track as LayerTrack, mutedGroups)) continue
      for (const auto of (track as LayerTrack | GroupTrack).automations) {
        const target = this.targets.get(auto.id)
        if (target && auto.enabled !== false) yield [auto, target]
      }
    }
  }

  // A value of an automated parameter as Resolume reports it (WebSocket push or poll).
  // Not our own echo and different from the last one seen = the operator moved it.
  private observe(auto: AutomationSubTrack, target: LaneTarget, value: number | string | boolean) {
    if (this.detached) return   // Arena is the operator's while detached
    const seen = this.lastSeen.get(auto.id)
    this.lastSeen.set(auto.id, value)
    // Arena je vrnila zadnjo poslano vrednost: starejših odmevov ne bo več, enaka vrednost je klik
    const newest = this.recentSent.get(target.paramId)?.at(-1)
    if (this.recordArmed && newest && sameValue(newest.value, value, target, AUTOMATION_STEP) && this.echoedAt.get(target.paramId) !== newest.at) {
      this.echoedAt.set(target.paramId, newest.at)
      // Šele zdaj je skok prišel v Areno (lahko pozno): povezani parametri se premaknejo z njim
      this.sentAt = Date.now()
      if (auto.ref?.path[0] === 'dashboard') this.dropFollowers(target.paramId)
    }
    // AUTO-KEY šteje vsak premik: s toleranco pol odstotka na posamezno sporočilo počasno vrtenje
    // ni zapisalo ničesar (lastSeen gre sproti za roko), Position X pa ne premika do 164 px
    if (seen === undefined || sameValue(seen, value, target, this.recordArmed ? AUTOMATION_STEP : undefined)) return
    if (this.isEcho(target.paramId, value, target)) return
    // Tik po preskoku: stara vrednost. Kar smo videli prej, ostane, da ročno premaknjen parameter ujame
    // naslednje sporočilo ali poizvedba
    const leap = this.leapAt.get(target.paramId)
    if (!this.recordArmed && leap && Date.now() - leap.at < STALE_READ_MS && (leap.was === undefined || sameValue(leap.was, value, target))) { this.lastSeen.set(auto.id, seen); return }
    if (this.recordArmed && !this.touchedAt.has(auto.id) && (this.recentSent.get(target.paramId) ?? [])
      .some(e => Date.now() - e.at < LATE_ECHO_MS && e.at >= (this.echoedAt.get(target.paramId) ?? 0) && sameValue(e.value, value, target, AUTOMATION_STEP))) return
    const v = normalize({ kind: target.kind, min: target.min, max: target.max, options: target.options }, value)
    if (this.recordArmed) {
      // REC piše samo v stezo, ki ta trenutek velja za parameter (F1): prej je dobila točko vsaka
      // kopija razrezanega clipa, tudi skrite, ki jih je engine nato pošiljal
      // Zmagovalec šteje samo, če ta steza še obstaja in ima točke (nova prazna steza sicer nikoli
      // ne zmaga in REC ne bi posnel ničesar)
      const winner = this.paramWinner.get('p' + target.paramId)
      if (winner && winner !== auto.id && (this.lanesByParam.get(target.paramId) ?? []).some(([a]) => a.id === winner && a.keyframes.length > 0)) return
      // Touch: the lane stops sending while the operator holds the parameter
      this.touchedAt.set(auto.id, Date.now())
      this.hand = { id: target.paramId, at: Date.now() }
      if (auto.ref?.path[0] === 'dashboard') this.dropFollowers(target.paramId)
      // Steza je bila v MANUAL (parameter premaknjen, preden je bil AUTO-KEY vklopljen): zapisana
      // vrednost je spet njena, sicer bi po zapisu molčala do Back to timeline
      if (this.overridden.has(auto.id) && this.keyWritable(auto)) { this.overridden.delete(auto.id); this.emitOverrides() }
      this.queueRecord(auto.id, v, target.kind === 'choice' ? String(value) : undefined)
    } else {
      if (!this.overridden.has(auto.id)) logEvent(`MANUAL: ${auto.name ?? auto.ref?.label ?? auto.id} (parameter ${target.paramId}) is ${value} in Arena, was ${seen}; last sent ${newest ? `${newest.value} ${Date.now() - newest.at} ms ago` : 'nothing'}; deck changed ${Date.now() - this.deckChangedAt} ms ago`)
      this.overridden.set(auto.id, v)
      this.emitOverrides()
    }
  }

  /** Ali okno za to stezo zdaj res zapiše točko (App, onRecord): layer ni zaklenjen in playhead je
   *  pri parametru clipa nad tem clipom. Sicer MANUAL ostane. */
  private keyWritable(auto: AutomationSubTrack): boolean {
    const t = this.show?.tracks.find(x => (x.type === 'layer' || x.type === 'group')
      && (x as LayerTrack).automations.some(a => a.id === auto.id)) as LayerTrack | GroupTrack | undefined
    if (!t || isLocked(t, this.show!.tracks)) return false
    return t.type !== 'layer' || auto.ref?.scope !== 'clip'
      || this.followedCueAt(auto, t.clips, this.transport.now(), this.show!.frameRate) !== -2
  }

  // Pushes arrive at frame rate (our own sends echo back too): look lanes up by parameter id
  private lanesByParam = new Map<number, [AutomationSubTrack, LaneTarget][]>()
  private indexLanes() {
    this.lanesByParam.clear()
    for (const [auto, target] of this.watchedLanes()) {
      const list = this.lanesByParam.get(target.paramId)
      if (list) list.push([auto, target]); else this.lanesByParam.set(target.paramId, [[auto, target]])
      // Nova steza parametra, ki ga roka drži (observeFree): prijem in zadnja vrednost gresta nanjo
      const p = this.freeParams.get(target.paramId)
      if (p?.held && p.last !== undefined && Date.now() - p.heldAt < RELEASE_MS && !this.lastSeen.has(auto.id)) {
        this.lastSeen.set(auto.id, p.last)
        this.touchedAt.set(auto.id, p.heldAt)
      }
    }
  }

  // REC: WebSocket pushes come per fader step; the renderer writes one keyframe per lane per
  // RECORD_MS (the latest value), so a recorded move doesn't rebuild the show 60 times a second
  private recordPending = new Map<string, { value: number; option?: string; paramId?: number }>()
  private recordTimer: NodeJS.Timeout | null = null
  private queueRecord(laneId: string, value: number, option?: string, paramId?: number) {
    this.recordPending.set(laneId, { value, option, paramId })
    if (this.recordTimer) return
    this.recordTimer = setTimeout(() => {
      this.recordTimer = null
      for (const [id, r] of this.recordPending) this.eventCb?.('engine:record', { laneId: id, value: r.value, option: r.option, paramId: r.paramId })
      this.recordPending.clear()
    }, RECORD_MS)
  }

  private onParamUpdate(id: number, value: number | string | boolean, initial: boolean) {
    if (id === this.arenaTempo?.id && !initial) this.onArenaTempo(Number(value))
    // Vrednost ob naročilu je posnetek stanja, kot poizvedba
    const tr = this.trByParam.get(id)
    if (tr) this.seeTransition(tr, Number(value), initial ? Date.now() : undefined)
    for (const [auto, target] of this.lanesByParam.get(id) ?? []) {
      if (initial) { if (!this.lastSeen.has(auto.id)) this.lastSeen.set(auto.id, value) }
      else this.observe(auto, target, value)
    }
    this.observeFree(id, value, initial)
  }

  /** Reconnect the WebSocket now (Resolume host changed / reconnect pressed). */
  reconnectWs() { this.ws.reconnect() }

  // Polls automated parameters (REST by id, ~0.3 ms each on localhost) that the WebSocket
  // doesn't cover yet; every 10 s all of them, in case a push was missed.
  private watching = false
  private async watchManualChanges() {
    if (this.watching || !this.show || this.detached || !this.linkAllowed()) return
    this.watching = true
    try {
      // Parametri, ki jih WebSocket javlja, samo kot varnostna mreža vsakih 10 s (F2: prej vsi
      // vsaki 2 s, eden za drugim, tudi ko je WebSocket živ)
      const full = Date.now() - this.lastFullPoll > 10000
      if (full) this.lastFullPoll = Date.now()
      for (const [auto, target] of [...this.watchedLanes()]) {
        // Arena je vmes nehala odgovarjati: krog se konča tu (prej je šel do zadnje steze, vsako
        // branje je viselo 3 s na Areni, ki se zapira)
        if (!this.linkAllowed()) break
        if (!full && this.ws.isLive(target.paramId)) continue
        const asked = Date.now()
        const p = await this.rest.getParamById(target.paramId)
        if (!p || p.value === undefined) continue
        // Odgovor na poizvedbo, med katero smo parameter že poslali (skok, preklop steze), je star:
        // ni operaterjev premik (prej je ob hitrih skokih steza sama šla v MANUAL)
        // Enako velja za vrednost, poslano tik pred poizvedbo (STALE_READ_MS): bil je lažni MANUAL
        if ((this.recentSent.get(target.paramId) ?? []).some(e => e.at >= asked - STALE_READ_MS)) continue
        // Steza je med poizvedbo dobila drug parameter (deck se je naložil znova): odgovor ni njen
        if (this.targets.get(auto.id)?.paramId !== target.paramId) continue
        this.observe(auto, target, p.value as number | string | boolean)
      }
    } finally {
      this.watching = false
    }
  }

  private wasPlaying = false
  private autoAt = 0
  /** Playing: the lanes at the exact playhead (between frames too). */
  private updateAutomationNow() {
    this.autoAt = performance.now()
    this.updateAllAutomation(this.transport.exactFrame())
  }
  // An error in one tick must not stop the show: logged (now and then), and the playhead taken
  // as reached, so the same frame doesn't throw again every 8 ms
  private tickErrors = 0
  private tick() {
    try { this.tickFrame() } catch (e) {
      if (this.tickErrors++ % 500 === 0) console.error('[scheduler] tick error', e)
      this.lastFrame = this.transport.now()
    }
  }
  private tickFrame() {
    if (this.detached) return
    this.expireTransitions()
    const T = this.transport.now()
    if (this.transport.playing !== this.linkedPlaying) {
      this.linkedPlaying = this.transport.playing
      // Stopped: queued cross-deck connects are off, and their preroll marks with them
      if (!this.transport.playing) { this.epoch++; this.dropPrerolled(); this.dropArmedTransitions() }
      this.forgetAir()
      this.linkTransport(T)
    }
    if (this.transport.playing && Date.now() - this.airAt >= AIR_CHECK_MS) { this.airAt = Date.now(); this.superviseClips(T) }
    // Stopped = the next frame change starts playback (the first frames after Play may not move)
    if (T === this.lastFrame) {
      if (!this.transport.playing) { this.wasPlaying = false; return }
      // Between frames: the lanes move on at the exact (fractional) position, at most every
      // AUTOMATION_MS: a fade or a move reaches Resolume as smoothly as it draws, not in
      // 25 steps a second
      if (performance.now() - this.autoAt >= AUTOMATION_MS) this.updateAutomationNow()
      return
    }
    const starting = !this.wasPlaying
    this.wasPlaying = this.transport.playing
    if (starting) this.resyncedSinceStart = false   // Play: the next bar line resyncs Arena's beat
    const delta = T - this.lastFrame
    if (Math.abs(delta) >= SEEK_THRESHOLD || delta < 0) {
      this.recallStateAt(T)
    } else {
      this.fireBetween(this.lastFrame, T)
      // Starting playback exactly on a bar line (Play at bar 1) counts as crossing it
      this.resyncAtBars(starting ? this.lastFrame - 0.5 : this.lastFrame, T)
      // Small steps while stopped (scrubbing, nudging) move the paused clips along
      if (!this.transport.playing) this.linkTransport(T, true)
      // Playing: check the clips now and then, and at once after a jump too small to count
      // as a seek (LTC skipping a few frames, a stalled tick)
      else if (delta > 2 || Date.now() - this.driftCheckedAt > DRIFT_CHECK_MS) {
        this.driftCheckedAt = Date.now()
        this.checkClips(T)
      }
    }
    if (this.transport.playing) this.updateAutomationNow(); else this.updateAllAutomation(T)
    this.lastFrame = T
    this.tickCb?.(T)
  }

  // Play / stop (internal clock or LTC): clips at the playhead pause on its frame or resume
  // from it. Play and moves while stopped also connect a clip the playhead stands in that
  // isn't showing yet (a clip starting on the frame Play starts from is never crossed);
  // Stop leaves a layer the operator cleared alone.
  private linkTransport(T: number, connect = this.transport.playing) {
    if (!this.show) return
    const fps = this.show.frameRate
    const playing = this.transport.playing
    const mutedGroups = mutedGroupIds(this.show)
    const linked = new Set<number>()
    for (const track of this.show.tracks) {
      if (track.type !== 'layer') continue
      const lt = track as LayerTrack
      const layer = this.keyOf(lt)
      if (!layer || isMuted(lt, mutedGroups)) continue
      const clip = clipAt(lt, T, fps)
      if (!clip) continue
      if (this.activeCue.get(layer) === clip.id) this.linkClip(layer, clip)
      else if (connect) { if (!this.connectLayer(layer, clip, 50)) this.linkClip(layer, clip, LINK_AFTER_CONNECT_MS) }
      else continue
      if (follows(clip)) linked.add(clip.clipId)
    }
    if (!playing) return
    for (const [clipId, p] of this.pausedDir) {
      if (linked.has(clipId)) continue
      this.pausedDir.delete(clipId)
      this.rest.setParamById(p.paramId, p.value)
    }
  }

  private fireBetween(lo: number, hi: number) {
    if (!this.show) return
    const fps = this.show.frameRate
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type === 'trigger') {
        const t = track as TriggerTrack
        for (const evt of t.events) {
          const f = timeF(evt, fps)
          if (f > lo && f <= hi) this.fireCue(evt, t.resolumeLayer)
        }
      } else if (track.type === 'layer') {
        const lt = track as LayerTrack
        const layer = this.keyOf(lt)
        if (!layer || isMuted(lt, mutedGroups)) continue  // gone from Resolume, or muted
        // Ends before starts, so a clip ending on the frame the next one starts
        // does not clear the new clip. A clip followed by another one on the layer (from its
        // end up to TAKEOVER_FRAMES later) isn't cleared at all: the next one replaces it,
        // so Resolume's layer transition blends A into B instead of A into an empty layer.
        for (const clip of lt.clips) {
          const durF = durF_(clip, fps)
          if (durF <= 0) continue
          const endF = timeF(clip, fps) + durF
          if (!(endF > lo && endF <= hi && this.activeCue.get(layer) === clip.id)) continue
          const next = lt.clips.some(c => { const f = timeF(c, fps); return c !== clip && f > lo && f <= endF + TAKEOVER_FRAMES })
          if (!next) this.clearLayer(layer)
        }
        // Lastni prehod reza (samo med predvajanjem, samo layer, ki ima kak tak rez): najbližji
        // rez, ki je zdaj ali do XFADE_LEAD_MS naprej, dobi v Areni svoj čas pred connectom
        const tr = this.transport.playing && hasXfade(lt.clips) ? this.cutTransition(lt) : null
        if (tr) {
          const lead = Math.max(1, Math.ceil((XFADE_LEAD_MS / 1000) * fps))
          let cut: ClipCue | null = null, cutF = Infinity
          for (const clip of lt.clips) {
            const sf = timeF(clip, fps)
            if (sf > lo && sf <= hi + lead && sf < cutF) { cut = clip; cutF = sf }
          }
          if (cut) this.armCut(tr, lt, cut, fps, cutF > hi ? ((cutF - hi) / fps) * 1000 : 0)
        }
        // Cross-deck cues start their deck switch PREROLL_MS early so they fire on time
        const pre = Math.ceil((PREROLL_MS / 1000) * fps)
        for (const clip of lt.clips) {
          const sf = timeF(clip, fps)
          const target = this.deckIndexOf(clip)
          const crossDeck = target !== 0 && target !== this.homeDeck && this.decks.length > 0
          // Razrezan clip, ki teče naprej, se ne pripravlja (connect bi ga zagnal znova)
          const act = lt.clips.find(c => c.id === this.activeCue.get(layer))
          const goesOn = !!act && act !== clip && continuesFrom(act, clip, t => smpteToFrames(t, fps))
          if (crossDeck && !goesOn && sf - pre > lo && sf - pre <= hi && !this.prerolled.has(clip.id)) {
            // Layer postane naš šele ob connectu (connectCue), ne že zdaj
            this.prerolled.set(clip.id, this.connectCue(layer, clip, clip.release ? 40 : 0, Date.now() + ((sf - hi) / fps) * 1000))
          }
          if (sf > lo && sf <= hi) {
            let prepared = false
            const prev = lt.clips.find(c => c.id === this.activeCue.get(layer))
            if (prev && continuesFrom(prev, clip, t => smpteToFrames(t, fps)) && this.transport.playing) {
              // The same clip carrying on (an editor split): it keeps playing, no retrigger
              const a = this.air.get(layer)
              if (a?.cueId === prev.id) this.air.set(layer, { ...a, cueId: clip.id })
              this.activeCue.set(layer, clip.id)
              this.ownCue.set(layer, clip)
              continue
            }
            const preToken = this.prerolled.get(clip.id)
            if (preToken !== undefined) {
              this.prerolled.delete(clip.id)
              this.connectToken.set(layer, preToken)
              this.restoreLayer(layer, clip.clipId)
              this.activeCue.set(layer, clip.id)
              this.ownCue.set(layer, clip)
              this.connectedAt.set(layer, Date.now())
            } else prepared = this.connectLayer(layer, clip, clip.release ? 40 : 0)
            // A small step while stopped, a clip we paused before, or one starting inside its
            // media that couldn't be prepared (other deck): bring it to the playhead
            if (!prepared && (!this.transport.playing || this.pausedDir.has(clip.clipId) || mediaStartOf(clip) > 0))
              this.linkClip(layer, clip, LINK_AFTER_CONNECT_MS)
          }
        }
      }
    }
  }

  private updateAllAutomation(T: number, force = false) {
    this.arbCands.clear()
    this.arbAll.length = 0
    if (!this.show || this.detached) return
    this.updateTempo(T, force)
    const fps = this.show.frameRate
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type === 'automation') {
        const at = track as AutomationTrack
        const sample = sampleLane(frameKeyframes(at.keyframes, fps, t => smpteToFrames(t, fps)), T)
        if (sample && (force || this.lastSent.get(at.id) !== sample.value)) {
          this.osc.setParam(at.target, sample.value)
          this.lastSent.set(at.id, sample.value)
        }
      } else if (track.type === 'layer' || track.type === 'group') {
        if (track.type === 'group' ? (track as GroupTrack).muted : isMuted(track as LayerTrack, mutedGroups)) continue
        const clips = track.type === 'layer' ? (track as LayerTrack).clips : null
        for (const auto of (track as LayerTrack | GroupTrack).automations) this.considerLane(auto, track as LayerTrack | GroupTrack, clips, T, fps)
      }
    }
    // Pošlje samo zmagovalna steza vsakega parametra. Ko zmagovalec zamenja, pošlje takoj
    // (njena zadnja vrednost ne velja več, ker je vmes pošiljala druga steza)
    const winners = new Set<string>()
    for (const [key, c] of this.arbCands) {
      winners.add(c.auto.id)
      if (this.paramWinner.get(key) !== c.auto.id) {
        this.paramWinner.set(key, c.auto.id)
        this.lastSent.delete(c.auto.id)
      }
      this.updateLane(c.auto, c.track, T, fps, force)
    }
    // Poražene steze: samo sledenje, ali je playhead v njihovih točkah (za pošiljanje konca fade)
    for (const a of this.arbAll) {
      if (winners.has(a.auto.id)) continue
      if (a.inside) this.wasInside.add(a.auto.id); else this.wasInside.delete(a.auto.id)
    }
    this.arbCands.clear()
    this.arbAll.length = 0
  }

  /** Izbira ene steze na parameter Arene po času, nikoli po vrstnem redu v seznamu (F1).
   *  Prej je ob skoku zmagala zadnja steza v seznamu (clip je lahko ostal črn), med predvajanjem
   *  pa tista, ki se je spreminjala. Prednost: 3 = steza clipa, ki je pod playheadom;
   *  2 = steza, katere točke obsegajo playhead; 1 = steza, ki je že končala (zadnja končana
   *  zmaga, kot ob skoku čez fade); 0 = steza, ki se še ni začela (najbližja zmaga). */
  private considerLane(auto: AutomationSubTrack, track: LayerTrack | GroupTrack, clips: ClipCue[] | null, T: number, fps: number) {
    if (auto.enabled === false || !auto.keyframes.length) return
    const target = this.targets.get(auto.id)
    const key = target ? 'p' + target.paramId : auto.ref ? null : 'o' + auto.target
    if (key === null) return   // cilj v Areni manjka: ta steza ne pošilja nič
    const kfs = frameKeyframes(auto.keyframes, fps, t => smpteToFrames(t, fps))
    const first = kfs[0].frame, last = kfs[kfs.length - 1].frame
    let prio: number, rank: number
    const cue = auto.clipId && clips ? clips.find(c => c.id === auto.clipId) : undefined
    const cs = cue ? timeF(cue, fps) : 0, cd = cue ? durF_(cue, fps) : 0
    // F3a: steza, ki sledi clipom (ena za vse kose), je "steza clipa pod playheadom", ko je pod
    // njim clip, ki mu sledi; med kosi šteje kot končana (prej je tam steza kosa že končala)
    const fol = !cue && clips ? this.followedCueAt(auto, clips, T, fps) : -1
    if (cue && cd > 0 && T >= cs && T < cs + cd) { prio = 3; rank = cs }
    else if (fol >= 0) { prio = 3; rank = fol }
    else if (T >= first && T <= last && fol === -2) { prio = 1; rank = kfs[lowerBound(kfs, Math.floor(T) + 1) - 1].frame }
    else if (T >= first && T <= last) { prio = 2; rank = first }
    else if (T > last) { prio = 1; rank = last }
    else { prio = 0; rank = -first }
    // Steza, ki jo operater drži (MANUAL, REC), tekmuje enako: če zmaga, ne pošlje nihče
    this.arbAll.push({ auto, inside: T >= first && T <= last })
    const cur = this.arbCands.get(key)
    // Popolno izenačenje (dve stezi istega parametra): starejša, ne glede na vrstni red na zaslonu
    if (!cur || prio > cur.prio || (prio === cur.prio && (rank > cur.rank || (rank === cur.rank && byLaneAge(auto, cur.auto) < 0)))) this.arbCands.set(key, { auto, track, prio, rank })
  }

  /** Začetek clipa pod T, ki mu steza sledi (parameter clipa: kos njegovega clipa, parameter
   *  layerja s followsClips: katerikoli clip); -2 = steza sledi clipom, a pod T ni nobenega;
   *  -1 = steza ne sledi clipom. Brez alokacij (teče vsak tick). */
  private followedCueAt(auto: AutomationSubTrack, clips: ClipCue[], T: number, fps: number): number {
    if (auto.layerBound) return -1
    const clipScope = auto.ref?.scope === 'clip'
    if (!clipScope && !auto.followsClips) return -1
    const rid = clipScope ? auto.ref!.clipId : undefined
    let best = -1
    for (const c of clips) {
      if (rid != null && c.clipId !== rid) continue
      const s = timeF(c, fps), d = durF_(c, fps)
      if (d > 0 && T >= s && T < s + d && s > best) best = s
    }
    return best >= 0 ? best : -2
  }

  private updateLane(auto: AutomationSubTrack, track: LayerTrack | GroupTrack, T: number, fps: number, force: boolean) {
    if (auto.enabled === false || !auto.keyframes.length || this.overridden.has(auto.id)) return
    // Parameter še nima naše vrednosti (nov id): pošlje jo kot ob skoku, ko je clip pod playheadom
    if (!force && this.owed.has(auto.id) && (track.type !== 'layer' || this.followedCueAt(auto, (track as LayerTrack).clips, T, fps) !== -2)) force = true
    // REC touch: released after RELEASE_MS without a new operator change
    const touched = this.touchedAt.get(auto.id)
    if (touched !== undefined) {
      if (Date.now() - touched < RELEASE_MS) return
      this.touchedAt.delete(auto.id)
      this.lastSent.delete(auto.id)
    }
    const kind = auto.kind ?? 'range'
    const kfs = frameKeyframes(auto.keyframes, fps, t => smpteToFrames(t, fps))
    const inside = T >= kfs[0].frame && T <= kfs[kfs.length - 1].frame
    const hold = auto.outside === 'hold'
    const afterEnd = T > kfs[kfs.length - 1].frame
    // Outside its keyframe span a lane leaves the parameter to the operator. Exceptions:
    // crossing the last keyframe sends the exact end value once (fades land where they
    // should), and after a seek a lane whose span has already ended chases to its end
    // value, so jumping past a fade-out shows the faded state.
    const crossedEnd = afterEnd && this.wasInside.has(auto.id)
    if (inside) this.wasInside.add(auto.id); else this.wasInside.delete(auto.id)
    if (!inside && !hold && !crossedEnd && !(force && afterEnd)) return
    const sample = sampleLane(kfs, T, kind)
    if (!sample) return
    const key = kind === 'choice' ? (sample.option ?? sample.value) : sample.value
    const last = this.lastSent.get(auto.id)
    // Unchanged values aren't sent again. The step is tiny: 0.1 % of the range (what it was) is
    // 33 px on Position X, so a slow move went out in visible jumps a few times a second
    if (!force && last !== undefined && (typeof key === 'string' || typeof last === 'string'
      ? key === last : Math.abs(key - last) <= AUTOMATION_STEP)) return
    this.lastSent.set(auto.id, key)
    this.owed.delete(auto.id)
    this.dispatchLane(auto, track, kind, sample.value, sample.option)
  }

  // Lanes resolved to a Resolume parameter id are sent over REST by id (real values;
  // works for every effect and duplicate instances). OSC is only used for old lanes
  // without a stable target, and a lane whose target is missing sends nothing.
  private dispatchLane(auto: AutomationSubTrack, track: LayerTrack | GroupTrack, kind: LaneKind, v: number, option?: string) {
    const target = this.targets.get(auto.id)
    if (target) {
      const real = toRestValue(target.kind ?? kind, v, target, option)
      const seen = this.lastSeen.get(auto.id)
      if (seen === undefined || (typeof seen === 'number' && typeof real === 'number' ? Math.abs(seen - real) > 0.02 * Math.abs((target.max ?? 1) - (target.min ?? 0)) : seen !== real))
        this.leapAt.set(target.paramId, { at: Date.now(), was: seen })
      this.noteSent(target.paramId, real)
      this.lastSeen.set(auto.id, real)
      if (!this.ws.set(target.paramId, real)) this.restSend(target.paramId, real)
      return
    }
    if (auto.ref) return
    const addr = this.oscTarget(auto, track)
    if (addr !== null) this.osc.setParam(addr, v)
  }

  private restSend(id: number, value: number | string | boolean) {
    if (this.restInFlight.has(id)) { this.restPending.set(id, value); return }
    this.restInFlight.add(id)
    this.rest.setParamById(id, value)
      .then(ok => { if (!ok) console.warn('[REST] set failed', id, value) })
      .finally(() => {
        this.restInFlight.delete(id)
        if (this.restPending.has(id)) {
          const next = this.restPending.get(id)!
          this.restPending.delete(id)
          this.restSend(id, next)
        }
      })
  }

  // Preroll, ki ga je preklic (Stop, skok, UNLINK) ustavil. Lastništva layerja se ne dotika: preroll
  // ga ne nastavi več (connectCue ga nastavi ob connectu), zato ostane, kar je bilo (review 22. 12.)
  private dropPrerolled() {
    this.prerolled.clear()
  }

  private recallStateAt(T: number) {
    if (!this.show) return
    this.epoch++   // a jump: what was queued for the old position is not wanted any more
    this.forgetAir()
    this.resyncedSinceStart = false   // a jump: the next bar line resyncs Arena's beat
    this.dropPrerolled()
    void this.restoreTransitions()   // skok ni rez: clipi se povežejo s časom prehoda layerja
    const fps = this.show.frameRate
    const mutedGroups = mutedGroupIds(this.show)
    for (const track of this.show.tracks) {
      if (track.type === 'trigger') {
        const t = track as TriggerTrack
        const cue = t.events
          .filter(e => smpteToFrames(e.time, fps) <= T)
          .sort((a, b) => smpteToFrames(b.time, fps) - smpteToFrames(a.time, fps))[0]
        if (cue) this.fireCue(cue, t.resolumeLayer)
        else if (t.events.length) this.osc.clearLayer(t.resolumeLayer)   // prazna steza layerja ne čisti
      } else if (track.type === 'layer') {
        const lt = track as LayerTrack
        const layer = this.keyOf(lt)
        if (!layer || isMuted(lt, mutedGroups)) continue  // gone from Resolume, or muted
        const clip = clipAt(lt, T, fps)
        if (!clip) {
          // Na T ni clipa (ali se je že iztekel): layer se počisti samo, če je na njem clip, ki ga
          // je tja dal engine. Kar je sprožil operater z roko, ostane, na kateremkoli layerju
          if (this.ownCue.has(layer)) this.clearLayer(layer)
          else this.restoreLayer(layer)   // clip, ki smo ga kdaj ustavili mi, dobi svojo smer nazaj
        }
        else if (this.activeCue.get(layer) === clip.id) this.linkClip(layer, clip)   // already showing: move it
        else {
          // Trigger it (short release so the button doesn't get stuck), then bring it to T
          if (!this.connectLayer(layer, clip, 50)) this.linkClip(layer, clip, LINK_AFTER_CONNECT_MS)
        }
      }
    }
    // Re-send automation at the new position (lanes whose span contains it, or 'hold' lanes)
    this.lastSent.clear()
    this.wasInside.clear()
    for (const p of this.freeParams.values()) p.held = false
    this.sentAt = Date.now()
    this.recordPending.clear()   // vrednost s prejšnjega mesta ne sodi na novo
    this.touchedAt.clear()   // drugo mesto: prijem s prejšnjega ne zadrži vrednosti na novem
    this.updateAllAutomation(T, true)
  }

  fireCue(cue: CueEvent, layer: number) {
    switch (cue.action) {
      case 'connectClip':
        if (cue.clip != null) this.osc.connectClip(layer, cue.clip, cue.release ? 40 : 0)
        break
      case 'connectColumn':
        if (cue.column != null) this.osc.connectColumn(cue.column)
        break
      case 'clearLayer':
        this.osc.clearLayer(layer)
        break
    }
  }


  /** The inspector's Fire: the clip from its own deck (not whatever sits in that slot of the
   *  deck Resolume shows). The timeline's state is left alone. */
  fireClip(cue: ClipCue, layer: number) {
    if (!(layer >= 1)) return
    // `layer` je mesto, kot ga vidi okno. Cue timelinea gre na svoj layer, kjerkoli je ta zdaj
    for (const t of this.show?.tracks ?? []) {
      if (t.type !== 'layer' || !(t as LayerTrack).clips.some(c => c.id === cue.id)) continue
      const key = this.keyOf(t as LayerTrack)
      if (key) this.connectCue(key, cue, 40, undefined, { fire: true })
      return
    }
    this.connectCue(-layer, cue, 40, undefined, { fire: true })
  }
}
