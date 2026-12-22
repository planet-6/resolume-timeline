// Keyframe interpolation shared by the engine (what is sent) and the UI (what is drawn).
import type { Keyframe, LaneKind } from './show'

// Basic curves first; then Resolume's envelope families (quad, sine, circ, expo, elastic,
// back, bounce × In/Out/InOut) so programmers find the vocabulary they know from Arena.
const FAMILIES = ['quad', 'sine', 'circ', 'expo', 'elastic', 'back', 'bounce'] as const
const DIRS = ['In', 'Out', 'InOut'] as const
export const BASIC_CURVES = ['linear', 'hold', 'easeIn', 'easeOut', 'easeInOut'] as const
export const FAMILY_CURVES = FAMILIES.flatMap(f => DIRS.map(d => `${f}${d}` as const))
export const CURVES = [...BASIC_CURVES, ...FAMILY_CURVES] as const
export type CurveName = typeof BASIC_CURVES[number] | typeof FAMILY_CURVES[number]

// Older shows stored the cubic names
const LEGACY: Record<string, CurveName> = { easeInCubic: 'easeIn', easeOutCubic: 'easeOut', easeInOutCubic: 'easeInOut' }

export function curveOf(ease: string | undefined): CurveName {
  if (!ease) return 'linear'
  if ((CURVES as readonly string[]).includes(ease)) return ease as CurveName
  return LEGACY[ease] ?? 'linear'
}

// Standard easing equations (easings.net); "In" shapes, Out/InOut derived from them
const IN: Record<typeof FAMILIES[number], (t: number) => number> = {
  quad: t => t * t,
  sine: t => 1 - Math.cos((t * Math.PI) / 2),
  circ: t => 1 - Math.sqrt(1 - t * t),
  expo: t => t === 0 ? 0 : Math.pow(2, 10 * t - 10),
  elastic: t => t === 0 || t === 1 ? t : -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * (2 * Math.PI) / 3),
  back: t => 2.70158 * t * t * t - 1.70158 * t * t,
  bounce: t => 1 - bounceOut(1 - t),
}
function bounceOut(t: number): number {
  const n = 7.5625, d = 2.75
  if (t < 1 / d) return n * t * t
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375
  return n * (t -= 2.625 / d) * t + 0.984375
}
const out = (f: (t: number) => number) => (t: number) => 1 - f(1 - t)
const inOut = (f: (t: number) => number) => (t: number) => t < 0.5 ? f(2 * t) / 2 : 1 - f(2 - 2 * t) / 2

const SHAPE: Record<CurveName, (t: number) => number> = {
  linear: t => t,
  hold: () => 0,
  easeIn: t => t * t * t,
  easeOut: t => 1 - Math.pow(1 - t, 3),
  easeInOut: t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2,
  ...Object.fromEntries(FAMILIES.flatMap(f => [
    [`${f}In`, IN[f]], [`${f}Out`, out(IN[f])], [`${f}InOut`, inOut(IN[f])],
  ])) as Record<typeof FAMILY_CURVES[number], (t: number) => number>,
}

/** Human label for a curve name: "sineInOut" → "Sine In-Out". */
export function curveLabel(c: CurveName): string {
  const base: Record<string, string> = { linear: 'Linear', hold: 'Hold', easeIn: 'Ease In', easeOut: 'Ease Out', easeInOut: 'Ease In-Out' }
  if (base[c]) return base[c]
  const m = /^([a-z]+)(InOut|In|Out)$/.exec(c)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2] === 'InOut' ? 'In-Out' : m[2]}` : c
}

export interface FrameKeyframe { frame: number; value: number; curve: CurveName; option?: string; bend?: number; seg?: KeySeg }

/** Shape of a bent segment (Keyframe.bend): t^p, p from 1/8 to 8. Positive bends start slow. */
export const bendShape = (bend: number) => (t: number) => Math.pow(t, Math.pow(2, bend * 3))

/** Okno odseka (F3a, Keyframe.seg): odsek od te točke do naslednje je del prvotnega odseka,
 *  od normaliziranega časa s0 do s1, z amplitudo a (vrednost konca minus začetka prvotnega). */
export interface KeySeg { s0: number; s1: number; a: number }
const okSeg = (s: unknown): s is KeySeg => !!s && typeof s === 'object' &&
  Number.isFinite((s as KeySeg).s0) && Number.isFinite((s as KeySeg).s1) && Number.isFinite((s as KeySeg).a)

export function toFrameKeyframes(kfs: Keyframe[], toFrames: (smpte: string) => number): FrameKeyframe[] {
  return kfs
    .map(k => ({ frame: toFrames(k.time), value: k.value, curve: curveOf(k.ease), option: k.option,
      ...(k.bend ? { bend: k.bend } : {}), ...(okSeg(k.seg) ? { seg: k.seg } : {}) }))
    .sort((a, b) => a.frame - b.frame)
}

/** Oblika odseka: upogib (bend) ali imenovana krivulja. */
const shapeOf = (k: { curve: CurveName; bend?: number }) => k.bend ? bendShape(k.bend) : SHAPE[k.curve]

/** Vrednost odseka k0 -> k1 pri normaliziranem času t (0..1). Z oknom seg je odsek del
 *  prvotnega odseka, zato rez ohrani obliko (sine, ease, bend, tudi preskok). Linearni
 *  popravek poskrbi, da odsek vedno konča na vrednosti k1, tudi ko je bila ta pozneje
 *  spremenjena (brez skoka). */
export function segmentValue(k0: Pick<FrameKeyframe, 'value' | 'curve' | 'bend' | 'seg'>, v1: number, t: number): number {
  const S = shapeOf(k0)
  if (!k0.seg) return k0.value + (v1 - k0.value) * S(t)
  const { s0, s1, a } = k0.seg
  const base = S(s0)
  return k0.value + a * (S(s0 + (s1 - s0) * t) - base) + (v1 - k0.value - a * (S(s1) - base)) * t
}

/** Točka s sličico (material.ts, clipLanes.ts). */
export interface FKey { f: number; kf: Keyframe }

/** Točka na sličici f, vstavljena brez spremembe krivulje (F3a): prejšnja točka dobi okno do f,
 *  nova nadaljuje isti odsek (isti ease, bend in preostanek okna). keys: urejene po f. Vrne isti
 *  seznam, ko je na f že točka ali je f zunaj točk (tam ni odseka, ki bi ga prerezali). */
export function cutSegmentAt(keys: FKey[], f: number, kind: LaneKind = 'range', mark?: (kf: Keyframe) => Keyframe): FKey[] {
  let j = keys.findIndex(k => k.f >= f)
  if (j < 0) j = keys.length
  if (j === 0 || j >= keys.length || keys[j].f === f) return keys
  const k0 = keys[j - 1], k1 = keys[j]
  const c0 = curveOf(k0.kf.ease)
  const t = (f - k0.f) / (k1.f - k0.f)
  let left = k0.kf, kf: Keyframe
  if (kind !== 'range' || c0 === 'hold') {
    // Stopnica: nova točka ima isto vrednost (in možnost) kot prejšnja
    kf = { time: '', value: k0.kf.value, ease: k0.kf.ease, ...(k0.kf.option !== undefined ? { option: k0.kf.option } : {}) }
  } else {
    const fk0 = { value: k0.kf.value, curve: c0, ...(k0.kf.bend ? { bend: k0.kf.bend } : {}), ...(okSeg(k0.kf.seg) ? { seg: k0.kf.seg } : {}) }
    const value = parseFloat(segmentValue(fk0, k1.kf.value, t).toFixed(6))
    kf = { time: '', value, ease: k0.kf.ease, ...(k0.kf.bend ? { bend: k0.kf.bend } : {}) }
    if (c0 !== 'linear' || k0.kf.bend || fk0.seg) {
      const w = fk0.seg ?? { s0: 0, s1: 1, a: k1.kf.value - k0.kf.value }
      const sm = w.s0 + (w.s1 - w.s0) * t
      left = { ...k0.kf, seg: { s0: w.s0, s1: sm, a: w.a } }
      kf.seg = { s0: sm, s1: w.s1, a: w.a }
    }
  }
  const out = keys.slice()
  out.splice(j - 1, 1, { f: k0.f, kf: left }, { f, kf: mark ? mark(kf) : kf })
  return out
}

/** Dve sosednji okni istega prvotnega odseka, ki ju je razdelila točka k (rez, ki ga je premik
 *  nazaj razveljavil): okno p razširjeno čez k, ali null, ko k ni samo rez (vrednost, krivulja
 *  ali čas se ne ujemajo). Brez okna, ko je spet cel odsek. */
export function joinedSeg(p: FKey, k: FKey, n: FKey): Keyframe | null {
  const ps = p.kf.seg, ks = k.kf.seg
  if (!okSeg(ps) || !okSeg(ks) || p.kf.ease !== k.kf.ease || (p.kf.bend ?? 0) !== (k.kf.bend ?? 0)) return null
  if (Math.abs(ps.s1 - ks.s0) > 1e-9 || Math.abs(ps.a - ks.a) > 1e-9 || n.f <= p.f) return null
  // Čas točke k mora ustrezati njenemu mestu v oknu, vrednost pa krivulji združenega odseka
  const t = (k.f - p.f) / (n.f - p.f)
  if (Math.abs(ps.s0 + (ks.s1 - ps.s0) * t - ks.s0) > 1e-6) return null
  const seg = { s0: ps.s0, s1: ks.s1, a: ps.a }
  const fk = { value: p.kf.value, curve: curveOf(p.kf.ease), ...(p.kf.bend ? { bend: p.kf.bend } : {}), seg }
  if (Math.abs(segmentValue(fk, n.kf.value, t) - k.kf.value) > 1e-5) return null
  const whole = Math.abs(seg.s0) < 1e-9 && Math.abs(seg.s1 - 1) < 1e-9 && Math.abs(seg.a - (n.kf.value - p.kf.value)) < 1e-6
  if (whole) { const { seg: _s, ...rest } = p.kf; return rest }
  return { ...p.kf, seg }
}

// Parsed keyframes per lane: the engine and the UI sample every lane at frame rate, and parsing
// the "hh:mm:ss:ff" times each time costs more than the rest of a frame. Keyframe arrays are
// never changed in place (every edit makes a new array), so the array itself is the key.
const parsed = new WeakMap<readonly Keyframe[], { fps: number; kfs: FrameKeyframe[] }>()

/** toFrameKeyframes, cached until the lane's keyframes change. Don't modify the result. */
export function frameKeyframes(kfs: Keyframe[], fps: number, toFrames: (smpte: string) => number): FrameKeyframe[] {
  const hit = parsed.get(kfs)
  if (hit && hit.fps === fps) return hit.kfs
  const out = toFrameKeyframes(kfs, toFrames)
  parsed.set(kfs, { fps, kfs: out })
  return out
}

/** First index whose frame is >= frame (kfs.length if none). */
export function lowerBound(kfs: readonly { frame: number }[], frame: number): number {
  let lo = 0, hi = kfs.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (kfs[mid].frame < frame) lo = mid + 1; else hi = mid
  }
  return lo
}

/** Value at a frame. The curve of a segment is the curve of its first keyframe; discrete
 *  lanes (choice / boolean) always step. Before the first / after the last keyframe the
 *  edge value holds. Returns the keyframe that owns the value for discrete lanes.
 *  Par (dve točki na isti sličici F, kot v Ableton Live) je skok: pred F krivulja teče proti
 *  prvi točki, na F in naprej velja druga (zadnja na tej sličici). Vrstni red v seznamu je
 *  vrstni red v času. Steze brez para dajo do bita iste vrednosti kot prej. */
export function sampleLane(
  kfs: FrameKeyframe[], frame: number, kind: LaneKind = 'range',
): { value: number; option?: string } | null {
  if (!kfs.length) return null
  const last = kfs[kfs.length - 1]
  if (frame >= last.frame) return { value: last.value, option: last.option }
  // Tu je frame < last.frame, zato kfs[j + 1] spodaj vedno obstaja.
  // The segment is the first one that ends at or after the frame (it starts before it)
  let j = frame <= kfs[0].frame ? 0 : lowerBound(kfs, frame)
  if (kfs[j].frame === frame && kfs[j + 1].frame === frame) {
    do j++; while (kfs[j + 1].frame === frame)
    return { value: kfs[j].value, option: kfs[j].option }
  }
  if (j === 0) return { value: kfs[0].value, option: kfs[0].option }
  const k0 = kfs[j - 1], k1 = kfs[j]
  if (kind !== 'range' || k0.curve === 'hold' || k1.frame === k0.frame)
    return frame >= k1.frame ? { value: k1.value, option: k1.option } : { value: k0.value, option: k0.option }
  const t = (frame - k0.frame) / (k1.frame - k0.frame)
  return { value: segmentValue(k0, k1.value, t) }
}
