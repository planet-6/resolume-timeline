// Tempo map: spremembe BPM znotraj timelinea (koraki in linearni prehodi). Čista matematika, enaka
// v enginu (tempo v Areno, beat resync) in v UI (ravnilo, mreža, snap, BAR x.y, odštevanja).
//
// Dobe se štejejo od sličice 0 ("absolutne dobe"); mreža jih šteje od downbeata tako, da odšteje
// absolutne dobe downbeata. Timeline brez mape je en konstanten odsek, zato ima vsak klicatelj
// eno samo pot.
import type { Show, TempoPoint } from './show'

export const TEMPO_BPM_MIN = 20
export const TEMPO_BPM_MAX = 300
export const TEMPO_MAP_MAX = 5000   // točk: več je pokvarjena datoteka, ne pesem

/** En odsek mape: od sličice f0 je tempo bpm0 + k·(f - f0) (k = 0 pri koraku). */
export interface TempoSeg {
  f0: number      // začetna sličica
  bpm0: number    // BPM pri f0
  k: number       // BPM na sličico (prehod), 0 = konstanten
  beats0: number  // absolutne dobe pri f0
}

export interface TempoMap {
  segs: TempoSeg[]   // urejeni po f0, segs[0].f0 = 0
  fps: number
  maxBpm: number     // najhitrejši tempo kjerkoli (najgostejše črte mreže)
  minBpm: number
}

const clampBpm = (b: number) => Math.min(TEMPO_BPM_MAX, Math.max(TEMPO_BPM_MIN, b))

/** Dobe v `d` sličicah odseka. */
const segBeats = (s: TempoSeg, d: number, fps: number) => (d * (s.bpm0 + (s.k * d) / 2)) / (60 * fps)

/** Sličice, ki jih odsek potrebuje za `b` dob (obratno od segBeats; d ≥ 0). */
function segFrames(s: TempoSeg, b: number, fps: number): number {
  const c = 60 * fps * b
  if (Math.abs(s.k) < 1e-9) return c / s.bpm0
  // k/2·d² + bpm0·d - c = 0 → pozitivni koren, zapisan tako, da ostane natančen pri majhnem k
  const disc = s.bpm0 * s.bpm0 + 2 * s.k * c
  return disc <= 0 ? -s.bpm0 / s.k : (2 * c) / (s.bpm0 + Math.sqrt(disc))
}

/** Točke (sličice, urejene ali ne) prevede v odseke. Brez točk: en konstanten odsek.
 *  Prva točka velja za sličico 0 (mapa se vedno začne na začetku timelinea). */
export function compileTempoMap(points: { frame: number; bpm: number; ramp?: boolean }[], fps: number, fallbackBpm: number): TempoMap {
  const pts = points.filter(p => Number.isFinite(p.frame) && Number.isFinite(p.bpm))
    .map(p => ({ frame: Math.max(0, p.frame), bpm: clampBpm(p.bpm), ramp: !!p.ramp }))
    .sort((a, b) => a.frame - b.frame)
  if (!pts.length) pts.push({ frame: 0, bpm: clampBpm(fallbackBpm), ramp: false })
  pts[0] = { ...pts[0], frame: 0 }
  const segs: TempoSeg[] = []
  let beats = 0, maxBpm = 0, minBpm = Infinity
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], next = pts[i + 1]
    if (next && next.frame <= p.frame) continue   // dve na isti sličici: velja kasnejša
    const k = p.ramp && next ? (next.bpm - p.bpm) / (next.frame - p.frame) : 0
    const seg = { f0: p.frame, bpm0: p.bpm, k, beats0: beats }
    segs.push(seg)
    maxBpm = Math.max(maxBpm, p.bpm); minBpm = Math.min(minBpm, p.bpm)
    if (next) beats += segBeats(seg, next.frame - p.frame, fps)
  }
  return { segs, fps, maxBpm, minBpm }
}

/** Indeks odseka s sličico f (binarno iskanje; sličice pred 0 dobijo prvega). */
function segAtFrame(m: TempoMap, f: number): number {
  let lo = 0, hi = m.segs.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (m.segs[mid].f0 <= f) lo = mid; else hi = mid - 1
  }
  return lo
}

function segAtBeats(m: TempoMap, b: number): number {
  let lo = 0, hi = m.segs.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (m.segs[mid].beats0 <= b) lo = mid; else hi = mid - 1
  }
  return lo
}

/** BPM na sličici f. */
export function tempoAt(m: TempoMap, f: number): number {
  const s = m.segs[segAtFrame(m, f)]
  return s.bpm0 + s.k * Math.max(0, f - s.f0)
}

/** Absolutne dobe na sličici f (pred 0 negativne, s prvim tempom). */
export function beatsAtFrame(m: TempoMap, f: number): number {
  if (f <= 0) return (f * m.segs[0].bpm0) / (60 * m.fps)
  const s = m.segs[segAtFrame(m, f)]
  return s.beats0 + segBeats(s, f - s.f0, m.fps)
}

/** Sličica (decimalna) pri absolutnih dobah b. */
export function frameAtBeats(m: TempoMap, b: number): number {
  if (b <= 0) return (b * 60 * m.fps) / m.segs[0].bpm0
  const s = m.segs[segAtBeats(m, b)]
  return s.f0 + segFrames(s, b - s.beats0, m.fps)
}

/** Sličice, kjer se tempo spremeni (korak, začetek ali konec prehoda), za resync ob spremembah in risanje. */
export const tempoChangeFrames = (m: TempoMap) => m.segs.slice(1).map(s => s.f0)

// ── Mapa timelinea (predpomnjena po arrayu: urejanje vedno naredi nov array) ───

const cache = new WeakMap<object, { key: string; map: TempoMap }>()

/** Tempo mapa timelinea ali null, če nima uporabnega BPM. `toFrames` je klicateljev SMPTE parser
 *  (engine in renderer imata vsak svojega). */
export function tempoMapOf(show: Pick<Show, 'bpm' | 'tempoMap' | 'frameRate'>, toFrames: (smpte: string) => number): TempoMap | null {
  const fps = show.frameRate
  const bpm = show.bpm
  if (bpm == null || !Number.isFinite(bpm) || bpm < TEMPO_BPM_MIN || bpm > TEMPO_BPM_MAX || !(fps > 0)) return null
  const pts = show.tempoMap
  const holder: object = pts ?? show
  const key = `${fps}|${bpm}`
  const hit = cache.get(holder)
  if (hit && hit.key === key) return hit.map
  const map = compileTempoMap(pts && pts.length
    ? pts.map(p => ({ frame: toFrames(p.time), bpm: p.bpm, ramp: p.ramp }))
    : [], fps, bpm)
  cache.set(holder, { key, map })
  return map
}

/** Veljavna shranjena mapa (isValidShow): BPM izven meja se ob prevajanju omeji, ne zavrne. */
export function isTempoMap(v: unknown, isTime: (t: unknown) => boolean): boolean {
  return Array.isArray(v) && v.length <= TEMPO_MAP_MAX
    && v.every((p: any) => p && isTime(p.time) && typeof p.bpm === 'number' && Number.isFinite(p.bpm)
      && (p.ramp === undefined || typeof p.ramp === 'boolean'))
}

/** Normalizirana mapa za shranjevanje: urejena, ena točka na sličico, prva na 0, BPM omejen in
 *  zaokrožen na dve decimalki. Ostane ena točka = brez mape (samo `bpm` timelinea). Vrne polji za
 *  nastavitev: `bpm` je vedno enak prvi točki, zato koda in starejše verzije appa, ki berejo samo
 *  `bpm`, dobijo začetni tempo. */
export function normalizeTempoMap(points: TempoPoint[], toFrames: (smpte: string) => number, zero: string):
  { bpm: number; tempoMap: TempoPoint[] | undefined } | null {
  const byFrame = new Map<number, TempoPoint>()
  for (const p of points) {
    const f = Math.max(0, Math.round(toFrames(p.time)))
    if (!Number.isFinite(f) || !Number.isFinite(p.bpm)) continue
    byFrame.set(f, { time: f === 0 ? zero : p.time, bpm: Math.round(clampBpm(p.bpm) * 100) / 100, ...(p.ramp ? { ramp: true } : {}) })
  }
  const sorted = [...byFrame.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1])
  if (!sorted.length) return null
  if (toFrames(sorted[0].time) !== 0) sorted.unshift({ time: zero, bpm: sorted[0].bpm })
  // Prehod zadnje točke ne vodi nikamor
  const last = sorted[sorted.length - 1]
  if (last.ramp) sorted[sorted.length - 1] = { time: last.time, bpm: last.bpm }
  return { bpm: sorted[0].bpm, tempoMap: sorted.length > 1 ? sorted : undefined }
}

// ── Kopiranje sprememb tempa s časovno izbiro (⌘C / ⌘D / ⌘V, ko je steza tempa odprta) ───────

/** Spremembe tempa v izbiri [a, b): tempo na začetku (df 0) in točke znotraj. null = v izbiri ni
 *  nobene spremembe (konstanten tempo se ne kopira, prilepljen bi samo dodal točke). */
export interface TempoClip { len: number; pts: { df: number; bpm: number; ramp?: true }[]; endBpm?: number }   // endBpm: izbira se konča s prehodom: njegov tempo na zadnji sličici

export function copyTempo(m: TempoMap, a: number, b: number): TempoClip | null {
  if (!(b > a)) return null
  const inside = m.segs.filter(s => s.f0 > a && s.f0 < b)
  if (!inside.length) return null
  const s0 = m.segs[segAtFrame(m, a)]
  const round = (v: number) => Math.round(v * 100) / 100
  return {
    len: b - a,
    ...(inside[inside.length - 1].k !== 0 ? { endBpm: round(tempoAt(m, b - 1)) } : {}),
    pts: [{ df: 0, bpm: round(tempoAt(m, a)), ...(s0.k !== 0 ? { ramp: true as const } : {}) },
      ...inside.map(s => ({ df: s.f0 - a, bpm: round(s.bpm0), ...(s.k !== 0 ? { ramp: true as const } : {}) }))],
  }
}

/** Točke mape po lepljenju na `at`: obstoječe v [at, at + len] gredo ven, vstavijo se kopirane, na
 *  koncu pa točka s tempom, ki je bil tam prej (tempo za prilepljenim ostane, kot je bil). Vrne
 *  točke v sličicah; klicatelj jih pretvori v čas in normalizira (normalizeTempoMap). */
export function pasteTempo(points: { frame: number; bpm: number; ramp?: boolean }[], m: TempoMap, clip: TempoClip, at: number):
  { frame: number; bpm: number; ramp?: true }[] {
  const end = at + clip.len
  const round = (v: number) => Math.round(v * 100) / 100
  const sEnd = m.segs[segAtFrame(m, end)]
  const endPt = { frame: end, bpm: round(tempoAt(m, end)), ...(sEnd.k !== 0 ? { ramp: true as const } : {}) }
  const keep = points.filter(p => p.frame < at || p.frame > end)
    .map(p => ({ frame: p.frame, bpm: p.bpm, ...(p.ramp ? { ramp: true as const } : {}) }))
  const pasted: { frame: number; bpm: number; ramp?: true }[] = clip.pts.map(p => ({ frame: at + p.df, bpm: p.bpm, ...(p.ramp ? { ramp: true as const } : {}) }))
  // Prehod, ki teče čez mesto lepljenja, se konča tik pred njim s svojim tempom: sicer bi cel odsek
  // pred lepljenjem dobil drug naklon (in taktnice pred njim drugo mesto)
  const before = keep.filter(p => p.frame < at).sort((x, y) => x.frame - y.frame).pop()
  if (before?.ramp) {
    if (before.frame === at - 1) delete before.ramp
    else keep.push({ frame: at - 1, bpm: round(tempoAt(m, at - 1)) })
  }
  // Enako na koncu: kopiran prehod, ki ga je konec izbire prerezal, doseže tempo, ki ga je imel tam
  const lastPt = pasted[pasted.length - 1]
  if (clip.endBpm !== undefined && lastPt.ramp && end - 1 > lastPt.frame) pasted.push({ frame: end - 1, bpm: clip.endBpm })
  const hasEnd = points.some(p => p.frame === end) ? [points.find(p => p.frame === end)!] : []
  return [...keep, ...pasted, ...(hasEnd.length ? hasEnd.map(p => ({ frame: p.frame, bpm: p.bpm, ...(p.ramp ? { ramp: true as const } : {}) })) : [endPt])]
    .sort((x, y) => x.frame - y.frame)
}
