// Kaj naredi dekodirana sličica LTC (F5c): kateremu timelineu pripada (Follow TC), ali poganja
// izbrani timeline ali je "outside", kdaj REC ARENA pošlje ukaz za snemanje in kdaj je signal
// izgubljen. Isto pravilo uporabljata engine (vhod kartice "native:", sličice uporabi sam, s časom
// zajema) in okno (vhod okna, AudioWorklet), zato se obnašanje ne more razhajati.
import type { RundownEntry } from './concert'
import type { Show } from './show'

export type LtcInput = 'a' | 'b'

/** Arena začne pisati ~38 ms po ukazu za snemanje (izmerjeno, 7.24). */
export const ARENA_REC_LATENCY_MS = 40
/** Rezerva za izgubo signala, ko zvok sploh ne teče več (naprava izklopljena): toliko po lostAfterMs. */
export const LTC_LOST_FALLBACK_MS = 1500
/** Follow TC ponovi zahtevo za isti timeline šele po tem času (izbira v oknu pride render kasneje). */
const FOLLOW_RETRY_MS = 1000

export const isLtcSource = (src: string | undefined) => src === 'ltc' || src === 'ltc-a' || src === 'ltc-b'

/** Vhod LTC, ki ga posluša vir ure ('ltc' = stari A). */
export const ltcInputOf = (src: string | undefined): LtcInput | null =>
  src === 'ltc-b' ? 'b' : src === 'ltc-a' || src === 'ltc' ? 'a' : null

// Kot smpteToFrames (main/transport.ts, renderer timeUtils.ts); ta modul ne sme uvažati ne enega ne drugega
const tcFrames = (tc: string, fps: number) => {
  const [hh, mm, ss, ff] = tc.split(':').map(Number)
  return Math.round(((hh * 3600 + mm * 60 + ss) * fps) + ff)
}

/** Začetni TC timelinea v sekundah (timelinei imajo lahko različen fps). */
export const startTcSeconds = (show: Show) => tcFrames(show.clock.offset || '00:00:00:00', show.frameRate) / show.frameRate

/** Timeline, ki mu pripada vhodni čas LTC (sekunde), med timelinei na tem vhodu: vsak ima območje od
 *  svojega začetnega TC do naslednjega večjega (kot timecode showi na lučni mizi). Enak začetni TC:
 *  zmaga izbrani. */
export function ltcOwner(rundown: RundownEntry[], tcSec: number, input: LtcInput, activeId: string): string | null {
  let best: string | null = null, bestStart = -1
  for (const e of rundown) {
    if (e.type !== 'show' || ltcInputOf(e.show.clock.source) !== input) continue
    const start = startTcSeconds(e.show)
    if (start > tcSec + 1e-6) continue
    if (start > bestStart + 1e-6 || (Math.abs(start - bestStart) <= 1e-6 && e.id === activeId)) { best = e.id; bestStart = start }
  }
  return best
}

/** Sličica projekta za dekodirano sličico LTC. Dekodirana je, ko se konča njena sinhronizacijska
 *  beseda, torej ko se začne naslednja (+1); projekti 50/60 fps dobijo LTC 25/30 fps (ena sličica LTC = 2). */
export function ltcToFrames(hh: number, mm: number, ss: number, ff: number, fps: number) {
  const per = fps > 30 ? 2 : 1
  return (hh * 3600 + mm * 60 + ss) * fps + (ff + 1) * per
}

/** Čas sličice LTC v sekundah (za ltcOwner). */
export function ltcSeconds(hh: number, mm: number, ss: number, ff: number, fps: number) {
  const ltcFps = fps > 30 ? fps / 2 : fps
  return hh * 3600 + mm * 60 + ss + ff / ltcFps
}

/** Dekodira se en vhod: vhod izbranega timelinea, sicer prvega timelinea z LTC. */
export function decodedLtcInput(rundown: RundownEntry[], activeSource: string | undefined): LtcInput {
  const own = ltcInputOf(activeSource)
  if (own) return own
  for (const e of rundown) if (e.type === 'show') { const i = ltcInputOf(e.show.clock.source); if (i) return i }
  return 'a'
}

/** Po koliko ms brez sličice je signal izgubljen: freewheel + 3 sličice, najmanj 400 ms. */
export const ltcLostAfterMs = (freewheelFrames: number, fps: number) => Math.max(400, (freewheelFrames + 3) / fps * 1000)

export const ltcTcText = (hh: number, mm: number, ss: number, ff: number) =>
  [hh, mm, ss, ff].map(n => String(n).padStart(2, '0')).join(':')

export interface LtcFrameContext {
  rundown: RundownEntry[]
  activeId: string
  /** Timeline, ki teče (izbrani); njegov začetni TC velja za REC ARENA. */
  activeShow: Show | null
  input: LtcInput
  fps: number               // fps izbranega timelinea
  freewheelFrames: number
  followTc: boolean
  detached: boolean         // UNLINK: Follow TC ne preklaplja, REC ARENA ne začne
  recArmedIdle: boolean     // REC ARENA je pripravljen in še ne snema
  now: number               // ms, ista ura za vse klice
}

export interface LtcFrameDecision {
  tc: string
  owner: string | null
  /** Ni TC izbranega timelinea: ta ne teče ("LTC · not here"). */
  outside: boolean
  /** Follow TC: izberi ta timeline. */
  follow: string | null
  /** Transport naj teče na tej sličici (absolutna sličica projekta; engine odšteje začetni TC). */
  frame: number | null
  /** Ustavi transport (ni TC tega timelinea; enkrat na izbrani timeline). */
  stop: boolean
  /** REC ARENA: ukaz za snemanje čez toliko ms (tik pred začetnim TC). */
  recInMs: number | null
  lostAfterMs: number
}

/** Odločitve za zaporedje sličic enega zagona dekoderja (spomin: Follow TC enkrat na timeline,
 *  ustavitev "outside" enkrat na izbrani timeline). */
export class LtcFollower {
  private outsideFor: string | null = null      // izbrani timeline, ki smo ga že ustavili kot "outside"
  private followedTo: string | null = null
  private followedAt = 0

  reset() { this.outsideFor = null; this.followedTo = null; this.followedAt = 0 }

  frame(hh: number, mm: number, ss: number, ff: number, c: LtcFrameContext): LtcFrameDecision {
    const tcSec = ltcSeconds(hh, mm, ss, ff, c.fps)
    const active = c.activeId
    const owner = ltcOwner(c.rundown, tcSec, c.input, active)
    // Arena snema, ko je REC ARENA pripravljen na timelineu z LTC: ukaz tik pred začetnim TC
    // (Arena potrebuje ~40 ms), da se posnetek začne na prvi sličici timelinea. Šteje se od trenutka,
    // ko je sličica dekodirana (konec njene sinhronizacijske besede = začetek naslednje sličice, F5c;
    // prej od njenega začetka, zato je ukaz šel eno sličico prepozno)
    let recInMs: number | null = null
    const sh = c.activeShow
    if (c.recArmedIdle && sh && isLtcSource(sh.clock.source) && !c.detached) {
      const dt = startTcSeconds(sh) - (tcSec + 1 / (c.fps > 30 ? c.fps / 2 : c.fps))
      if (dt > 0 && dt <= 1) recInMs = Math.max(0, dt * 1000 - ARENA_REC_LATENCY_MS)
    }
    // Ena zahteva za preklop na lastnika, dokler izbira ne dohiti; po tem znova (operater je
    // morda izbral drug timeline). Ne med UNLINK: timecode, ki je šel narobe, ne izbira timelinea (GO ga)
    let follow: string | null = null
    if (owner && owner !== active && c.followTc && !c.detached && (owner !== this.followedTo || c.now - this.followedAt > FOLLOW_RETRY_MS)) {
      this.followedTo = owner; this.followedAt = c.now
      follow = owner
    }
    // Naloženi timeline se mora ujemati: TC pred njegovim začetkom ga ne poganja
    const runs = owner !== null && owner === active && (!sh || startTcSeconds(sh) <= tcSec + 1e-6)
    let frame: number | null = null, stop = false
    if (runs) {
      this.outsideFor = null
      frame = ltcToFrames(hh, mm, ss, ff, c.fps)
    } else if (this.outsideFor !== active) {
      this.outsideFor = active
      stop = true
    }
    return { tc: ltcTcText(hh, mm, ss, ff), owner, outside: !runs, follow, frame, stop, recInMs, lostAfterMs: ltcLostAfterMs(c.freewheelFrames, c.fps) }
  }
}
