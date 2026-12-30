// Ableton Live style editing: what a selection holds ("material") and the edits on it: cut,
// copy, paste, duplicate, delete, move, split. Pure functions on the show's tracks; App
// applies each edit as one (undoable) change.
//
// Two kinds of selection, as in Live's Arrangement View:
// - a time selection: a span of time over some rows (a layer's clip row, automation lanes).
//   Edits take everything in the span: clips are split at its edges, lanes get breakpoints at
//   its edges so the curve outside keeps its shape.
// - selected clips (clicked): edits take the whole clips.
// Lock Envelopes off (Live's default): a clip-row selection or a selected clip also takes the
// layer's automation under it.
// F3a: steze, ki sledijo clipom (parameter clipa, parameter layerja s followsClips), so ena steza
// na parameter; točke pod clipom gredo s clipom ne glede na LOCK, po isti poti kot steze layerja
// (razponi clipov, cutKeys, keepJumps). Rez clipa steze ne spremeni. Robne točke so natančne
// (cutSegmentAt: okno odseka, Keyframe.seg), zato rez ukrivljenega odseka ohrani obliko.
// Prepis (kot DaVinci Resolve): clip, ki pristane na drugem clipu istega layerja (premik,
// lepljenje, ⌘D, spust iz brskalnika, vlečenje roba), ga tam odreže, razdeli ali odstrani
// (overwriteSpan); pod njim nič ne ostane skrito. Stari prekriti clipi ostanejo, dokler jih
// urejanje ne zadene; material vzame, kar clip kaže (hiddenCues jih našteje).
import type { Track, LayerTrack, GroupTrack, ClipCue, AutomationSubTrack, Keyframe, LaneKind } from '../../shared/show'
import { curveOf, frameKeyframes, sampleLane, cutSegmentAt, joinedSeg, type FKey } from '../../shared/automation'
import { followsClips, followsCue } from '../../shared/clipLanes'
import { smpteToFrames, framesToSmpte } from './components/timeUtils'
import type { Repeat } from './grid'

// Clips in 'edit' trim mode keep their picture where it is: a part that now starts later in
// the clip starts that much later in its media. 'loop' clips start at their media start anyway.
// Kos, ki se začne pozneje kot clip (desni kos po ⌘E, po brisanju ali prepisu; clip z odrezanim
// začetkom), se začne z novim rezom: lastni prehod reza (xfade) je veljal za prvotni začetek
// clipa in ostane samo kosu, ki ta začetek obdrži.
const shiftMedia = (cue: ClipCue, df: number): ClipCue => {
  if (!(df > 0)) return cue
  const { xfade: _x, ...rest } = cue
  return cue.trim === 'edit' ? { ...rest, mediaStart: (cue.mediaStart ?? 0) + df } : cue.xfade !== undefined ? rest : cue
}

/** A timeline row: a layer's clip row (no laneId; a group's own row) or one automation lane. */
export interface Row { trackId: string; laneId?: string }
/** Live's time selection: frames [a, b] over rows (top to bottom). */
export interface TimeSel { a: number; b: number; rows: Row[] }

export interface EditCtx {
  fps: number
  lockEnvelopes: boolean
  newId: (prefix: string) => string
}

interface CueMat {
  cue: ClipCue                 // id is the source cue's (new ids are made on paste)
  f: number; dur: number       // start (relative) and length in frames
}
interface LaneMat {
  trackId: string; laneId: string; kind: LaneKind
  keys: FKey[]
  spans: [number, number][]    // relative spans this lane material covers (overwritten on paste)
  lane?: AutomationSubTrack    // stanje steze ob kopiranju: lepljenje jo naredi znova, ko je ni več
}
export interface Material {
  kind: 'time' | 'cues'        // from a time selection, or whole clips
  rows: Row[]                  // the rows it came from (time selection)
  len: number
  clips: { trackId: string; cues: CueMat[] }[]
  lanes: LaneMat[]
}

const NONE: Material = { kind: 'cues', rows: [], len: 0, clips: [], lanes: [] }
export const isEmptyMaterial = (m: Material) => !m.clips.some(c => c.cues.length) && !m.lanes.some(l => l.keys.length)

// ── Small helpers ─────────────────────────────────────────────────────────────

const kindOf = (a: AutomationSubTrack): LaneKind => a.kind ?? 'range'
const isLayer = (t: Track): t is LayerTrack => t.type === 'layer'
const hasLanes = (t: Track): t is LayerTrack | GroupTrack => t.type === 'layer' || t.type === 'group'
/** Gre steza s tem cueom (premik, kopija, brisanje)? Steza, ki sledi clipom, vedno s svojimi
 *  clipi; ostale steze layerja (Live-ova avtomatizacija steze, tudi fiksne) samo brez LOCK. */
export const movesWith = (a: AutomationSubTrack, cue: ClipCue, lock: boolean) =>
  followsClips(a) ? followsCue(a, cue) : !lock

function framesOf(lane: AutomationSubTrack, fps: number): FKey[] {
  return lane.keyframes.map(kf => ({ f: smpteToFrames(kf.time, fps), kf }))
    .sort((x, y) => x.f - y.f)
}
function toKeyframes(keys: FKey[], fps: number): Keyframe[] {
  return [...keys].sort((x, y) => x.f - y.f).map(({ f, kf }) => ({ ...kf, time: framesToSmpte(Math.max(0, f), fps) }))
}
// Marks the breakpoints an edit adds at its edges (not saved: JSON drops symbol keys)
const EDGE = Symbol('edge')
const markEdge = (kf: Keyframe) => ({ ...kf, [EDGE]: true }) as Keyframe

/** The lane's value at a frame, as a keyframe whose segment keeps `ease`. */
function keyAt(lane: AutomationSubTrack, f: number, fps: number, ease: string): Keyframe | null {
  const s = sampleLane(frameKeyframes(lane.keyframes, fps, t => smpteToFrames(t, fps)), f, kindOf(lane))
  if (!s) return null
  return { time: framesToSmpte(f, fps), value: parseFloat(s.value.toFixed(6)), ease, ...(s.option !== undefined ? { option: s.option } : {}), [EDGE]: true } as Keyframe
}
/** Ease of the segment a frame falls in (the last keyframe before it). */
const easeAt = (keys: FKey[], f: number) => [...keys].reverse().find(k => k.f < f)?.kf.ease ?? 'linear'
/** Does the curve run through [lo, hi] (keys at or after lo and at or before hi)? Before the
 *  first / after the last key the edge value holds, so that counts too. */
const touches = (keys: FKey[], lo: number, hi: number) => keys.some(k => k.f >= lo) && keys.some(k => k.f <= hi)
/** Točka brez krivulje proti naslednji (ravna črta oz. stopnica), brez okna in upogiba. */
function plain(kf: Keyframe, ease: string): Keyframe {
  const { bend: _b, seg: _s, ...rest } = kf
  return { ...rest, ease } as Keyframe
}

/** Natančna točka na sličici f (cutSegmentAt); pred prvo / za zadnjo točko zadržana vrednost. */
function withKeyAt(lane: AutomationSubTrack, keys: FKey[], f: number, fps: number, ease: string): FKey[] {
  if (!keys.length || keys.some(k => k.f === f)) return keys
  const cut = cutSegmentAt(keys, f, kindOf(lane), markEdge)
  if (cut !== keys) return cut
  const k = keyAt(lane, f, fps, ease)
  if (!k) return keys
  return [...(f > keys[keys.length - 1].f ? flatEnd(keys) : keys), { f, kf: k }].sort((x, y) => x.f - y.f)
}
/** Zadnja točka brez okna odseka (Keyframe.seg). Okno zadnje točke je ostanek odseka, ki ga ni
 *  več (naslednja točka je bila izbrisana): dokler je točka zadnja, nima učinka, s točko za njo pa
 *  bi spet veljalo in ukrivilo zadržano (ravno) vrednost. Vrne isti seznam, ko okna ni. */
function flatEnd(keys: FKey[]): FKey[] {
  const last = keys[keys.length - 1]
  if (!last?.kf.seg) return keys
  const { seg: _s, ...rest } = last.kf
  return [...keys.slice(0, -1), { f: last.f, kf: rest as Keyframe }]
}

/** The keys of [lo, hi], with breakpoints at lo / hi carrying the curve's value there. */
function sliceKeys(lane: AutomationSubTrack, lo: number, hi: number, fps: number): FKey[] {
  let keys = framesOf(lane, fps)
  // Razpon v celoti pred prvo / za zadnjo točko: steza 'release' tam nima ničesar (ne pošilja),
  // pri stezi 'hold' je zadržana vrednost del krivulje in gre s kosom (robni točki)
  if (!touches(keys, lo, hi) && !(lane.outside === 'hold' && keys.length)) return keys.filter(k => k.f >= lo && k.f <= hi)
  keys = withKeyAt(lane, keys, lo, fps, 'linear')
  keys = withKeyAt(lane, keys, hi, fps, 'linear')
  const out = keys.filter(k => k.f >= lo && k.f <= hi)
  // Par na lo (skok): prva točka konča odsek pred razponom in ni del njega, na lo velja druga.
  // Par na hi gre cel (prva konča odsek v razponu, druga je vrednost na hi)
  let n = 0
  while (n + 1 < out.length && out[n + 1].f === lo) n++
  return n ? out.slice(n) : out
}

/** The lane without its keys in [lo, hi]; breakpoints at the edges keep the curve outside
 *  (also the value held before the first / after the last key). Točka na hi ohrani odsek
 *  naprej (natančno okno), čez izpraznjen razpon pa gre ravna črta. */
function cutKeys(lane: AutomationSubTrack, lo: number, hi: number, fps: number): AutomationSubTrack {
  let keys = framesOf(lane, fps)
  if (!touches(keys, lo, hi)) return lane
  const discrete = kindOf(lane) !== 'range'
  const userAtLo = keys.some(k => k.f === lo)   // uporabnikova točka na lo ni robna (prune je ne sme izbrisati)
  keys = withKeyAt(lane, keys, lo, fps, discrete ? easeAt(keys, lo) : 'linear')
  keys = withKeyAt(lane, keys, hi, fps, easeAt(keys, hi))
  // Par na lo ali hi (skok) ostane cel; ravno črto čez razpon začne zadnja točka na lo (prva
  // konča odsek pred razponom in ostane, kot je)
  const out = keys.filter(k => k.f < lo || k.f > hi || k.f === lo || k.f === hi).map((k, i, all) =>
    k.f === lo && hi !== lo && !discrete && all[i + 1]?.f !== lo
      ? { f: k.f, kf: userAtLo ? plain(k.kf, 'linear') : markEdge(plain(k.kf, 'linear')) } : k)
  return { ...lane, keyframes: toKeyframes(out, fps) }
}

const shiftKeys = (keys: FKey[], d: number): FKey[] => keys.map(k => ({ f: k.f + d, kf: k.kf }))

/** Start, length and shown length (cut by the next clip on the layer) of each cue. */
function cueSpans(lt: LayerTrack, fps: number): Map<string, { sf: number; dur: number; shown: number }> {
  const spans = lt.clips.map(c => ({ id: c.id, sf: smpteToFrames(c.time, fps), dur: smpteToFrames(c.duration, fps) }))
  const order = [...spans].sort((x, y) => x.sf - y.sf)
  const out = new Map<string, { sf: number; dur: number; shown: number }>()
  order.forEach((s, i) => {
    const next = order[i + 1]
    const shown = s.dur > 0 && next && next.sf < s.sf + s.dur ? Math.max(0, next.sf - s.sf) : s.dur
    out.set(s.id, { sf: s.sf, dur: s.dur, shown })
  })
  return out
}

/** Razpon točk steze, ki gredo s cueom: [začetek, viden konec]. Točka na koncu pripada clipu,
 *  ki se tam začne (sosednji kos istega clipa; za steze layerja katerikoli clip), zato se
 *  razpon takrat konča sličico prej. null = cue nima vidne dolžine. */
function laneSpan(lt: LayerTrack, spans: Map<string, { sf: number; shown: number }>, cue: ClipCue, lane: AutomationSubTrack, fps: number): [number, number] | null {
  const s = spans.get(cue.id)
  if (!s || s.shown <= 0) return null
  let hi = s.sf + s.shown
  const ownClip = followsClips(lane) && lane.ref?.scope === 'clip'
  if (lt.clips.some(c => c.id !== cue.id && smpteToFrames(c.time, fps) === hi && (!ownClip || c.clipId === cue.clipId))) hi -= 1
  return [s.sf, Math.max(s.sf, hi)]
}
/** Razponi, ki se stikajo, združeni (rez med sosednjima kosoma ostane natančen). */
function joinSpans(spans: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [lo, hi] of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1]
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi); else out.push([lo, hi])
  }
  return out
}

const sortCues = (clips: ClipCue[], fps: number) =>
  [...clips].sort((x, y) => smpteToFrames(x.time, fps) - smpteToFrames(y.time, fps))

function rowsByTrack(rows: Row[]): Map<string, { clipRow: boolean; lanes: Set<string> }> {
  const m = new Map<string, { clipRow: boolean; lanes: Set<string> }>()
  for (const r of rows) {
    const e = m.get(r.trackId) ?? { clipRow: false, lanes: new Set<string>() }
    if (r.laneId) e.lanes.add(r.laneId); else e.clipRow = true
    m.set(r.trackId, e)
  }
  return m
}

/** Lanes a selection of the track covers: its lane rows; with the clip row also its track
 *  automation (envelopes not locked) and the lanes that follow a clip in [a, b]. */
function lanesCovered(t: LayerTrack | GroupTrack, sel: { clipRow: boolean; lanes: Set<string> }, ctx: EditCtx, a: number, b: number): AutomationSubTrack[] {
  const clips = isLayer(t) ? t.clips : []
  const inSel = (c: ClipCue) => {
    const sf = smpteToFrames(c.time, ctx.fps), d = smpteToFrames(c.duration, ctx.fps)
    return d === 0 ? sf >= a && sf < b : sf < b && sf + d > a
  }
  return t.automations.filter(l => sel.lanes.has(l.id) || (sel.clipRow && (followsClips(l)
    ? clips.some(c => followsCue(l, c) && inSel(c))
    : !ctx.lockEnvelopes)))
}

/** Steze parametrov clipov, katerih clip je bil na layerju pred urejanjem in ga po njem ni več
 *  (izbrisan zadnji kos): brez clipa ne morejo igrati, zato odpadejo. */
function dropOrphanLanes(before: Track[], after: Track[]): Track[] {
  return after.map(t => {
    if (!isLayer(t)) return t
    const was = before.find(x => x.id === t.id)
    if (!was || !isLayer(was) || was.clips === t.clips) return t
    const had = new Set(was.clips.map(c => c.clipId)), has = new Set(t.clips.map(c => c.clipId))
    const gone = (a: AutomationSubTrack) => followsClips(a) && a.ref?.scope === 'clip' && a.ref.clipId != null &&
      had.has(a.ref.clipId) && !has.has(a.ref.clipId)
    return t.automations.some(gone) ? { ...t, automations: t.automations.filter(a => !gone(a)) } : t
  })
}

// ── Prepis (overwrite) ────────────────────────────────────────────────────────

/** Clipi layerja, ko razpon [a, b) odpade (brisanje časovnega izbora; prepis, ko tja pride drug
 *  clip): clip čez rob je tam odrezan, clip okoli razpona razdeljen (desni kos je nov cue istega
 *  clipa v Areni, kot ⌘E; 'edit' začne toliko dlje v mediju), clip v razponu odpade. Clip, ki se
 *  razpona samo dotika (konec == a, začetek == b), ostane.
 *  Šteje, kar clip kaže: konec, ki ga že skriva naslednji clip (stari prekriti clipi), ne dobi
 *  desnega kosa, ker bi ta začel igrati, kjer prej ni igralo nič.
 *  keep: cuei, ki ostanejo celi (clip, ki se mu vleče rob). open: razpon clipa brez dolžine (samo
 *  sproži), ki traja do naslednjega clipa, zato za njim ni desnega kosa.
 *  Vrne isti seznam, ko ni sprememb. */
function carveClips(t: LayerTrack, a: number, b: number, ctx: EditCtx, keep?: ReadonlySet<string>, open = false): ClipCue[] {
  const { fps } = ctx
  const spans = cueSpans(t, fps)
  const out: ClipCue[] = []
  let changed = false
  for (const cue of t.clips) {
    const { sf, dur, shown } = spans.get(cue.id)!
    const ef = sf + dur
    if (keep?.has(cue.id) || (dur === 0 ? sf < a || sf >= b : ef <= a || sf >= b)) { out.push(cue); continue }
    changed = true
    if (dur === 0) continue
    if (sf < a) out.push({ ...cue, duration: framesToSmpte(a - sf, fps) })
    if (!open && sf + shown > b) out.push({
      ...shiftMedia(cue, b - sf), ...(sf < a ? { id: ctx.newId('c') } : {}),
      time: framesToSmpte(b, fps), duration: framesToSmpte(ef - b, fps),
    })
  }
  return changed ? sortCues(out, fps) : t.clips
}

/** Prepis kot v DaVinci Resolve: razpon [lo, hi) layerja naredi prostor clipu, ki tja pride
 *  (premik, lepljenje, ⌘D, spust iz brskalnika, vlečenje roba), da pod njim nič ne ostane skrito.
 *  Clipi: carveClips. Točke stez, ki gredo s prepisanim delom clipa (movesWith: steze, ki sledijo
 *  clipom, in brez LOCK steze layerja), odpadejo z natančnima robnima točkama, po isti poti kot
 *  pri brisanju clipa (laneSpan, cutKeys), zato krivulja zunaj ostane enaka. Steze "on timeline"
 *  z LOCK ostanejo. Točke pod koncem, ki ga je že prej skrival drug clip, niso njegove. */
function overwriteSpan(t: LayerTrack, lo: number, hi: number, ctx: EditCtx, keep?: ReadonlySet<string>, open = false): LayerTrack {
  const clips = carveClips(t, lo, hi, ctx, keep, open)
  if (clips === t.clips) return t
  const { fps } = ctx
  const spans = cueSpans(t, fps)
  const top = open ? Infinity : hi
  const cut = new Map<AutomationSubTrack, [number, number][]>()
  for (const cue of t.clips) {
    // Samo clipi, ki jih razpon zadene (isti pogoj kot v carveClips)
    const s = spans.get(cue.id)!
    if (keep?.has(cue.id) || s.dur === 0 || s.sf + s.dur <= lo || s.sf >= hi) continue
    for (const lane of t.automations) {
      if (!movesWith(lane, cue, ctx.lockEnvelopes)) continue
      const sp = laneSpan(t, spans, cue, lane, fps)
      if (!sp) continue
      const c0 = Math.max(sp[0], lo), c1 = Math.min(sp[1], top)
      if (c1 > c0) cut.set(lane, [...(cut.get(lane) ?? []), [c0, c1]])
    }
  }
  const automations = cut.size ? t.automations.map(l => {
    let lane = l
    for (const [c0, c1] of joinSpans(cut.get(l) ?? [])) lane = cutKeys(lane, c0, c1, fps)
    return lane
  }) : t.automations
  return { ...t, clips, automations }
}

/** Cuei layerja, ki kažejo manj, kot je njihova shranjena dolžina, ker se poznejši clip začne,
 *  preden se končajo (shown = vidna dolžina v sličicah; 0 = skrit v celoti, tudi natančen
 *  dvojnik na isti sličici). Nastali so, preden je urejanje prepisovalo; engine jih igra samo do
 *  reza. Za ukaz "Remove hidden clips": shown > 0 skrajšaj na shown, shown == 0 odstrani. */
export function hiddenCues(t: LayerTrack, fps: number): { cue: ClipCue; shown: number }[] {
  const spans = cueSpans(t, fps)
  return t.clips.flatMap((cue, i) => {
    const { sf, dur, shown } = spans.get(cue.id)!
    // Clip brez dolžine je skrit, ko se na isti sličici začne še en clip za njim v seznamu
    const hid = dur > 0 ? shown < dur : t.clips.some((c, j) => j > i && spans.get(c.id)!.sf === sf)
    return hid ? [{ cue, shown }] : []
  })
}

// ── Time selection ────────────────────────────────────────────────────────────

/** What a time selection holds, relative to its start. */
export function extractTime(tracks: Track[], sel: TimeSel, ctx: EditCtx): Material {
  const { a, b } = sel
  if (b <= a) return NONE
  const mat: Material = { kind: 'time', rows: sel.rows, len: b - a, clips: [], lanes: [] }
  for (const [trackId, rs] of rowsByTrack(sel.rows)) {
    const t = tracks.find(x => x.id === trackId)
    if (!t || !hasLanes(t)) continue
    if (rs.clipRow && isLayer(t)) {
      const spans = cueSpans(t, ctx.fps)
      const cues: CueMat[] = []
      for (const cue of t.clips) {
        // Kar clip kaže: del, ki ga skriva naslednji clip (stari prekriti clipi), ne gre zraven
        const { sf, dur, shown } = spans.get(cue.id)!
        const ef = sf + shown
        if (dur === 0 ? sf < a || sf >= b : shown === 0 || ef <= a || sf >= b) continue
        const lo = Math.max(sf, a), hi = dur === 0 ? lo : Math.min(ef, b)
        cues.push({ cue: shiftMedia(cue, lo - sf), f: lo - a, dur: dur === 0 ? 0 : hi - lo })
      }
      if (cues.length) mat.clips.push({ trackId, cues })
    }
    for (const lane of lanesCovered(t, rs, ctx, a, b)) {
      const keys = shiftKeys(sliceKeys(lane, a, b, ctx.fps), -a)
      mat.lanes.push({ trackId, laneId: lane.id, kind: kindOf(lane), keys, spans: [[0, b - a]], lane })
    }
  }
  return mat
}

/** Everything in a time selection removed: clips split at its edges, lanes cleared.
 *  keepLanes: premik (steze clipov ostanejo, tudi ko je bil to zadnji kos clipa). */
export function deleteTime(tracks: Track[], sel: TimeSel, ctx: EditCtx, opts: { keepLanes?: boolean } = {}): Track[] {
  const { a, b } = sel
  const { fps } = ctx
  const byTrack = rowsByTrack(sel.rows)
  const next = tracks.map(t => {
    const rs = byTrack.get(t.id)
    if (!rs || !hasLanes(t)) return t
    let clips = isLayer(t) ? t.clips : []
    const cover = new Set(lanesCovered(t, rs, ctx, a, b).map(l => l.id))
    // Clipi čez rob so tam odrezani, clip okoli izbora razdeljen (desni kos je nov cue)
    if (rs.clipRow && isLayer(t)) clips = carveClips(t, a, b, ctx)
    const automations = cover.size ? t.automations.map(l => cover.has(l.id) ? cutKeys(l, a, b, fps) : l) : t.automations
    return isLayer(t) ? { ...t, clips, automations } : { ...t, automations }
  })
  return opts.keepLanes ? next : dropOrphanLanes(tracks, next)
}

/** Clips split at a frame on the given layers (Live's Split, ⌘E). Returns the new cue ids.
 *  Steze ostanejo nespremenjene (F3a): kosi si delijo stezo, krivulja ostane točna. */
export function splitAt(tracks: Track[], trackIds: string[], f: number, ctx: EditCtx): { tracks: Track[]; ids: string[] } {
  const ids: string[] = []
  const next = tracks.map(t => {
    if (!isLayer(t) || !trackIds.includes(t.id)) return t
    const spans = cueSpans(t, ctx.fps)
    let hit = false
    const clips = t.clips.flatMap(cue => {
      // Šteje, kar clip kaže: rez v koncu, ki ga skriva naslednji clip (stari prekriti clipi), bi
      // naredil kos, ki začne igrati, kjer prej ni igralo nič
      const { sf, dur, shown } = spans.get(cue.id)!
      if (dur === 0 || f <= sf || f >= sf + shown) return [cue]
      hit = true
      const right: ClipCue = { ...shiftMedia(cue, f - sf), id: ctx.newId('c'), time: framesToSmpte(f, ctx.fps), duration: framesToSmpte(sf + dur - f, ctx.fps) }
      ids.push(right.id)
      return [{ ...cue, duration: framesToSmpte(f - sf, ctx.fps) }, right]
    })
    return hit ? { ...t, clips: sortCues(clips, ctx.fps) } : t
  })
  return { tracks: next, ids }
}

// ── Selected clips ────────────────────────────────────────────────────────────

/** Razponi stez, ki gredo z izbranimi cuei layerja (po stezi, sosednji združeni). */
function cueLaneSpans(t: LayerTrack, cueIds: Set<string>, ctx: EditCtx): Map<AutomationSubTrack, [number, number][]> {
  const spans = cueSpans(t, ctx.fps)
  const out = new Map<AutomationSubTrack, [number, number][]>()
  for (const cue of t.clips) {
    if (!cueIds.has(cue.id)) continue
    for (const lane of t.automations) {
      if (!movesWith(lane, cue, ctx.lockEnvelopes)) continue
      const sp = laneSpan(t, spans, cue, lane, ctx.fps)
      if (sp) out.set(lane, [...(out.get(lane) ?? []), sp])
    }
  }
  for (const [lane, sp] of out) out.set(lane, joinSpans(sp))
  return out
}

/** Kot v DaVinci Resolve: urejanje (brisanje, premik, odrezan začetek) ne razkrije skritega konca
 *  drugega clipa (stari prekriti clipi). Clip, ki se po urejanju kaže dlje kot prej, se skrajša na
 *  dolžino, ki jo je kazal; odrezani del vrne vlečenje roba (pregled in odločitev 22. 12.). Clip,
 *  skrit v celoti (dvojnik na isti sličici), ostane, kot je: dolžina 0 bi ga naredila za clip, ki se
 *  samo sproži. before: layer pred urejanjem; except: clip, ki ga urejanje samo spremeni. */
function keepHidden(before: LayerTrack, clips: ClipCue[], fps: number, except?: string): ClipCue[] {
  const was = cueSpans(before, fps)
  const now = cueSpans({ ...before, clips }, fps)
  let changed = false
  const out = clips.map(c => {
    const b = was.get(c.id), a = now.get(c.id)!
    if (c.id === except || !b || b.shown <= 0 || a.shown <= b.shown) return c
    changed = true
    return { ...c, duration: framesToSmpte(b.shown, fps) }
  })
  return changed ? out : clips
}

/** Kateri izbrani cuei layerja gredo v material in s katero dolžino (extractCues; platno za
 *  predogled vlečenja, da kaže isto kot spust). Kar clip kaže: konec, ki ga skriva naslednji clip
 *  (stari prekriti clipi), ne gre zraven, sicer bi na novem mestu prepisal sosede. Clip, skrit v
 *  celoti, gre cel, razen ko je izbran tudi clip, ki ga skriva (dvojnik na isti sličici): takrat
 *  gre samo ta. Vrne cue id -> dolžina v sličicah (manjkajoči ne gredo zraven). */
export function takenCues(t: LayerTrack, cueIds: readonly string[], fps: number): Map<string, number> {
  const spans = cueSpans(t, fps)
  const found = t.clips.filter(c => cueIds.includes(c.id)).map(cue => ({ cue, ...spans.get(cue.id)! }))
  const out = new Map<string, number>()
  found.forEach((x, i) => {
    if (x.dur > 0 && x.shown === 0) { if (!found.some((o, j) => j > i && o.sf === x.sf)) out.set(x.cue.id, x.dur) }
    else out.set(x.cue.id, x.shown)
  })
  return out
}

/** Whole clips with the lanes that go with them (those that follow them and, envelopes not
 *  locked, the layer automation under them), relative to the earliest start. */
export function extractCues(tracks: Track[], cueIds: string[], ctx: EditCtx): Material {
  const found: { t: LayerTrack; cue: ClipCue; sf: number; dur: number; shown: number }[] = []
  const takenDur = new Map<string, number>()
  for (const t of tracks) {
    if (!isLayer(t)) continue
    const spans = cueSpans(t, ctx.fps)
    for (const cue of t.clips) if (cueIds.includes(cue.id)) found.push({ t, cue, ...spans.get(cue.id)! })
    if (t.clips.some(c => cueIds.includes(c.id))) for (const [id, d] of takenCues(t, cueIds, ctx.fps)) takenDur.set(id, d)
  }
  // Kar gre zraven in s katero dolžino: takenCues
  const taken = found.flatMap(x => takenDur.has(x.cue.id) ? [{ ...x, dur: takenDur.get(x.cue.id)! }] : [])
  if (!taken.length) return NONE
  const f0 = Math.min(...taken.map(x => x.sf))
  const end = Math.max(...taken.map(x => x.sf + Math.max(1, x.dur)))
  const mat: Material = { kind: 'cues', rows: [], len: end - f0, clips: [], lanes: [] }
  const ids = new Set(cueIds)
  for (const { t, cue, sf, dur } of taken) {
    let entry = mat.clips.find(c => c.trackId === t.id)
    if (!entry) { entry = { trackId: t.id, cues: [] }; mat.clips.push(entry) }
    entry.cues.push({ cue, f: sf - f0, dur })
  }
  for (const t of new Set(found.map(x => x.t))) {
    for (const [lane, spans] of cueLaneSpans(t, ids, ctx)) {
      const keys = spans.flatMap(([lo, hi]) => shiftKeys(sliceKeys(lane, lo, hi, ctx.fps), -f0))
      mat.lanes.push({ trackId: t.id, laneId: lane.id, kind: kindOf(lane), keys, spans: spans.map(([lo, hi]) => [lo - f0, hi - f0]), lane })
    }
  }
  return mat
}

/** Selected clips removed with the automation that goes with them (cut out of the lanes).
 *  keepLanes: premik (steza clipa ostane, tudi ko je bil to zadnji kos clipa). */
export function deleteCues(tracks: Track[], cueIds: string[], ctx: EditCtx, opts: { keepLanes?: boolean } = {}): Track[] {
  const gone = new Set(cueIds)
  const next = tracks.map(t => {
    if (!isLayer(t) || !t.clips.some(c => gone.has(c.id))) return t
    const cut = cueLaneSpans(t, gone, ctx)
    const automations = cut.size ? t.automations.map(l => {
      const sp = cut.get(l)
      if (!sp) return l
      let lane = l
      for (const [lo, hi] of sp) lane = cutKeys(lane, lo, hi, ctx.fps)
      return lane
    }) : t.automations
    return { ...t, automations, clips: keepHidden(t, t.clips.filter(c => !gone.has(c.id)), ctx.fps) }
  })
  return opts.keepLanes ? next : dropOrphanLanes(tracks, next)
}

/** Točke steze, ki jih rabi App (kopija avtomatizacije clipa): steze, ki sledijo cueu, z
 *  natančnimi točkami v njegovem razponu. */
export function cueLaneKeys(lt: LayerTrack, cue: ClipCue, fps: number): { lane: AutomationSubTrack; keys: FKey[] }[] {
  const spans = cueSpans(lt, fps)
  return lt.automations.flatMap(lane => {
    if (!followsCue(lane, cue)) return []
    const sp = laneSpan(lt, spans, cue, lane, fps)
    const keys = sp ? sliceKeys(lane, sp[0], sp[1], fps) : []
    return keys.length ? [{ lane, keys }] : []
  })
}

// ── Paste ─────────────────────────────────────────────────────────────────────

export interface PasteOpts {
  keepIds?: boolean          // a move: the cues keep their ids
  moveFrom?: number          // a move: where the material was (its old place is not kept as a jump)
  // One lane of material onto another lane (any parameter): values converted to its kind
  laneTarget?: { trackId: string; laneId: string; kind: LaneKind; options: string[] }
}

/** Material placed at a frame, replacing what is there. Returns the ids of the pasted cues. */
export function pasteMaterial(tracks: Track[], mat: Material, at: number, ctx: EditCtx, opts: PasteOpts = {}): { tracks: Track[]; ids: string[] } {
  const { fps } = ctx
  const ids: string[] = []
  const input = tracks
  const singleLane = opts.laneTarget && !mat.clips.length && mat.lanes.length === 1
  const lanes = singleLane
    ? [{ ...mat.lanes[0], trackId: opts.laneTarget!.trackId, laneId: opts.laneTarget!.laneId, lane: undefined }]
    : mat.lanes
  // A time selection pasted replaces the span it lands on (clips there are split, as in Live)
  if (mat.kind === 'time') {
    const rows: Row[] = [...mat.clips.map(c => ({ trackId: c.trackId })), ...lanes.map(l => ({ trackId: l.trackId, laneId: l.laneId }))]
    tracks = deleteTime(tracks, { a: at, b: at + mat.len, rows }, { ...ctx, lockEnvelopes: true }, { keepLanes: true })
  }
  const next = tracks.map(t => {
    if (!hasLanes(t)) return t
    let clips = isLayer(t) ? t.clips : []
    let automations = t.automations
    const cm = mat.clips.find(c => c.trackId === t.id)
    if (cm && isLayer(t)) {
      // Prepis kot v DaVinci Resolve: clipi, kjer pristanejo prilepljeni, so tam odrezani,
      // razdeljeni ali odstranjeni, s točkami stez, ki so šle z njimi (layer igra en clip naenkrat)
      const keep = opts.keepIds ? new Set(cm.cues.map(c => c.cue.id)) : undefined
      let lt: LayerTrack = { ...t, clips, automations }
      for (const c of cm.cues) lt = overwriteSpan(lt, at + c.f, at + c.f + Math.max(1, c.dur), ctx, keep, c.dur === 0)
      clips = lt.clips; automations = lt.automations
      for (const c of cm.cues) {
        const id = opts.keepIds ? c.cue.id : ctx.newId('c')
        ids.push(id)
        const cue: ClipCue = { ...c.cue, id, time: framesToSmpte(Math.max(0, at + c.f), fps), duration: framesToSmpte(c.dur, fps) }
        clips = [...clips.filter(x => x.id !== id), cue]
      }
      clips = sortCues(clips, fps)
    }
    const pasted = new Set(ids)
    const mine = lanes.filter(l => l.trackId === t.id).map(lm => {
      const lane = automations.find(l => l.id === lm.laneId) ?? lm.lane
      return mat.kind === 'cues' && isLayer(t) && lane ? trimAtCues(lm, lane, clips, pasted, at, fps) : lm
    })
    // Steza, ki je ni več (izrezan zadnji kos clipa, izbrisana steza): narejena znova
    for (const lm of mine) {
      if (lm.lane && lm.keys.length && !automations.some(l => l.id === lm.laneId)) automations = [...automations, { ...lm.lane, keyframes: [] }]
    }
    for (const lm of mine) {
      automations = automations.map(l => {
        if (l.id !== lm.laneId) return l
        const keys = singleLane ? convertKeys(lm.keys, lm.kind, opts.laneTarget!.kind, opts.laneTarget!.options) : lm.keys
        const vacated = opts.moveFrom != null ? lm.spans.map(([lo, hi]) => [opts.moveFrom! + lo, opts.moveFrom! + hi] as [number, number]) : []
        return putKeys(l, keys, lm.spans, at, fps, vacated)
      })
    }
    return isLayer(t) ? { ...t, clips, automations } : { ...t, automations }
  })
  return { tracks: dropOrphanLanes(input, next), ids }
}

// ── Ponovitev (⌘D) ────────────────────────────────────────────────────────────

/** Material, prestavljen na dolžino naslednje ponovitve (takt traja enkrat 71, drugič 72 sličic):
 *  brez tega bi med clipi ostala luknja ene sličice (črn utrip). g: relativna sličica -> relativna
 *  sličica, nepadajoča. */
function retimeMaterial(mat: Material, g: (f: number) => number): Material {
  return {
    ...mat,
    len: g(mat.len),
    clips: mat.clips.map(c => ({
      ...c,
      cues: c.cues.map(q => { const f = g(q.f); return { ...q, f, dur: q.dur === 0 ? 0 : Math.max(1, g(q.f + q.dur) - f) } }),
    })),
    lanes: mat.lanes.map(l => {
      const keys: FKey[] = []
      for (const k of l.keys) {
        const f = g(k.f), last = keys[keys.length - 1]
        // Dve sličici, stisnjeni v eno: skok (par) na stezi s številkami, sicer velja zadnja točka
        if (last?.f === f && (l.kind !== 'range' || last.kf.value === k.kf.value)) keys.pop()
        keys.push({ f, kf: k.kf })
      }
      return { ...l, keys: capPairs(keys), spans: l.spans.map(([lo, hi]): [number, number] => [g(lo), g(hi)]) }
    }),
  }
}

type RepeatOf = (a: number, b: number) => Repeat | null

/** Material, ponovljen takoj za seboj. repeatOf: naslednja ponovitev na mreži (grid.ts repeatSpan)
 *  ali null (za dolžino materiala v sličicah). */
function repeatMaterial(tracks: Track[], a: number, mat: Material, ctx: EditCtx, repeatOf: RepeatOf) {
  const at = a + mat.len
  const rep = mat.len > 0 ? repeatOf(a, at) : null
  const out = rep ? retimeMaterial(mat, f => rep.map(a + f) - rep.at) : mat
  return { ...pasteMaterial(tracks, out, at, ctx), at, end: at + out.len }
}

/** ⌘D časovne izbire. Layer, ki ima v izbrani vrstici clipov clip, vzame s seboj vso svojo
 *  avtomatizacijo pod izbiro, tudi z vklopljenim LOCK (odločitev 23. 12. 2026): LOCK drži točke pri
 *  premikanju, ⌘D ponovi cel kos. Vrstica brez clipa v izbiri upošteva LOCK (da naključno zajeta
 *  prazna vrstica ne prepiše avtomatizacije). Izbrane samo steze: samo te steze. */
export function duplicateTime(tracks: Track[], sel: TimeSel, ctx: EditCtx, repeatOf: RepeatOf) {
  const extra = !ctx.lockEnvelopes ? [] : [...rowsByTrack(sel.rows)].flatMap(([trackId, rs]): Row[] => {
    const t = tracks.find(x => x.id === trackId)
    if (!rs.clipRow || !t || !isLayer(t)) return []
    const spans = [...cueSpans(t, ctx.fps).values()]
    if (!spans.some(s => s.sf < sel.b && s.sf + Math.max(1, s.shown) > sel.a)) return []
    return t.automations.filter(l => !followsClips(l) && !rs.lanes.has(l.id)).map(l => ({ trackId, laneId: l.id }))
  })
  return repeatMaterial(tracks, sel.a, extractTime(tracks, { ...sel, rows: [...sel.rows, ...extra] }, ctx), ctx, repeatOf)
}

/** ⌘D izbranih clipov, z vso avtomatizacijo pod njimi (LOCK: glej duplicateTime). Kopija se začne,
 *  kjer se zadnji izbrani konča. */
export function duplicateCues(tracks: Track[], cueIds: string[], ctx: EditCtx, repeatOf: RepeatOf) {
  const all = { ...ctx, lockEnvelopes: false }
  const starts = tracks.flatMap(t => isLayer(t) ? t.clips.filter(c => cueIds.includes(c.id)).map(c => smpteToFrames(c.time, ctx.fps)) : [])
  return repeatMaterial(tracks, starts.length ? Math.min(...starts) : 0, extractCues(tracks, cueIds, all), ctx, repeatOf)
}

/** Novi clipi (spust iz brskalnika) na layer: kar je tam, kjer pristanejo, odstopi prostor
 *  (prepis kot pri lepljenju; ista pot, brez stez). Cuei obdržijo svoje id-je. */
export function insertCues(tracks: Track[], trackId: string, cues: ClipCue[], ctx: EditCtx): Track[] {
  if (!cues.length) return tracks
  const fs = cues.map(c => smpteToFrames(c.time, ctx.fps))
  const f0 = Math.min(...fs)
  const mat: Material = {
    kind: 'cues', rows: [], len: 0, lanes: [],
    clips: [{ trackId, cues: cues.map((cue, i) => ({ cue, f: fs[i] - f0, dur: smpteToFrames(cue.duration, ctx.fps) })) }],
  }
  return pasteMaterial(tracks, mat, f0, ctx, { keepIds: true }).tracks
}

/** Rob clipa premaknjen (vlečenje levega / desnega roba, dolžina v Inspectorju): nov začetek in
 *  dolžina. Sosedje, čez katere se clip raztegne, odstopijo prostor (prepis, overwriteSpan);
 *  krajšanje ne spremeni nič drugega. Clip, ki mu konec že skriva naslednji clip (stari prekriti
 *  clipi), na koncu ne prepiše nič: tisti del se ne kaže. Nov začetek: trimStart ('edit'
 *  premakne začetek medija). Steze clipa ostanejo, kjer so. */
export function resizeCue(tracks: Track[], cueId: string, sf: number, dur: number, ctx: EditCtx): Track[] {
  const { fps } = ctx
  const next = tracks.map(t => {
    const cue = isLayer(t) ? t.clips.find(c => c.id === cueId) : undefined
    if (!cue || !isLayer(t)) return t
    const s = cueSpans(t, fps).get(cueId)!
    const e0 = s.sf + s.dur, e1 = sf + dur
    // Stari clip, ki mu konec skriva naslednji: nov kasnejši začetek samo do tam, kjer se še kaže
    // (platno to omeji že med vlečenjem). Čez clip, ki ga skriva, bi pokazal skriti rep, na njegovem
    // začetku pa bi nastal par na isti sličici, kjer platno in engine izbereta različna clipa
    // (tretji pregled 22. 12.). Konec ostane, kjer je.
    if (sf > s.sf && s.shown < s.dur) { sf = Math.min(sf, s.shown > 0 ? s.sf + s.shown - 1 : s.sf); dur = Math.max(0, e1 - sf) }
    // Clip 'edit' se ne more začeti pred začetkom medija (platno to omeji že med vlečenjem)
    const start = sf !== s.sf ? trimStart(cue, sf, fps) : { sf, cue }
    if (start.sf !== sf) { sf = start.sf; dur = Math.max(0, e1 - sf) }
    const keep = new Set([cueId])
    let lt = t
    if (sf < s.sf) lt = overwriteSpan(lt, sf, Math.min(s.sf, Math.max(e1, sf + 1)), ctx, keep, dur === 0)
    if (e1 > e0 && s.shown >= s.dur) lt = overwriteSpan(lt, Math.max(e0, sf), e1, ctx, keep)
    const clips = lt.clips.map(c => c.id === cueId ? { ...start.cue, time: framesToSmpte(sf, fps), duration: framesToSmpte(dur, fps) } : c)
    // Odrezan začetek clipa, ki skriva konec prejšnjega, tega konca ne razkrije (keepHidden)
    return { ...lt, clips: keepHidden(t, sortCues(clips, fps), fps, cueId) }
  })
  return dropOrphanLanes(tracks, next)
}

/** Clip, prilepljen tik pred drug clip, ki mu steza sledi: sličica, kjer se ta začne, je
 *  njegova (njegova začetna točka ostane), zato se razpon kopije konča sličico prej, z natančno
 *  točko tam. Brez tega bi zadnja točka kopije zamenjala prvo točko sosednjega kosa. */
function trimAtCues(lm: LaneMat, lane: AutomationSubTrack, clips: ClipCue[], pasted: Set<string>, at: number, fps: number): LaneMat {
  const ownClip = followsClips(lane) && lane.ref?.scope === 'clip'
  let keys = lm.keys, changed = false
  const spans = lm.spans.map(([lo, hi]): [number, number] => {
    const hit = hi > lo && clips.some(c => !pasted.has(c.id) && smpteToFrames(c.time, fps) === at + hi && (!ownClip || c.clipId === lane.ref!.clipId))
    if (!hit) return [lo, hi]
    changed = true
    keys = cutSegmentAt(keys, hi - 1, lm.kind, markEdge).filter(k => k.f !== hi)
    return [lo, hi - 1]
  })
  return changed ? { ...lm, keys, spans } : lm
}

/** Točke (relativno na `at`) zapisane v stezo čez razpone, kot lepljenje (Live): kar je bilo v
 *  razponih, odpade (natančni robovi). Pravilo: steza se spremeni SAMO v razponih. Zunaj njih
 *  vsaka sličica, kjer je steza prej imela vrednost, obdrži isto vrednost (tudi zadržana vrednost
 *  za zadnjo točko in, pri stezi 'hold', pred prvo), stopničaste steze (choice, on / off) enako.
 *  Zato sosednja sličica dobi natančno točko s staro vrednostjo (LO - 1, HI + 1), a samo, ko se
 *  prilepljena vrednost na robu razlikuje od stare NA ISTI sličici (takrat bi se odsek do roba
 *  oziroma od njega spremenil); nič več točk, kot je treba. Zadnja točka razpona nadaljuje stari
 *  odsek naprej (ease, upogib, okno).
 *  Steza 'release' pred svojo prvo točko ne pošilja nič: razpon, ki pristane tam, ne dobi sosednje
 *  točke, njegova zadnja točka pa zadrži vrednost ('hold') do stare prve točke, tako da med
 *  predvajanjem tam steza ne pošlje nič novega (kot kosi pri selitvi, mergeLayer).
 *  openEnd: predloge in lepljenje točk na clip (App: fade, preliv, avtomatizacija clipa), kjer
 *  razpon ni cel kos, ampak samo točke: ko prilepljene točke postanejo zadnje na stezi 'release',
 *  njihova vrednost velja naprej (fade-in ostane na 1), brez vrnitve na staro zadržano vrednost. */
export function putKeys(lane: AutomationSubTrack, keys: FKey[], spans: [number, number][], at: number, fps: number,
  vacated: [number, number][] = [], openEnd = false): AutomationSubTrack {
  let cur = lane
  for (const [lo, hi] of spans) cur = cutKeys(cur, at + lo, at + hi, fps)
  let ks = framesOf(cur, fps)
  // Prva sličica zunaj urejanja od f v smeri dir: čez razpone lepljenja in zapuščene razpone
  // (premik), ki se držijo. Tam se steza sme spremeniti, zunaj ne
  const edited: [number, number][] = [...spans.map(([lo, hi]): [number, number] => [at + lo, at + hi]), ...vacated]
  const outsideFrom = (f: number, dir: 1 | -1) => {
    for (let g = f; ;) {
      const v = edited.find(([lo, hi]) => g >= lo && g <= hi)
      if (!v) return g
      g = dir > 0 ? v[1] + 1 : v[0] - 1
    }
  }
  // Točka (stara ali prilepljena) na [a, b] že drži krivuljo zunaj urejanja: sosednja ni potrebna.
  // Zapuščen razpon ima robni točki (cutKeys), razen ko leži za zadnjo / pred prvo točko steze:
  // tam bi prilepljena vrednost brez sosednje točke veljala čezenj in naprej
  const keyedIn = (a: number, b: number) => ks.some(k => k.f >= a && k.f <= b) || keys.some(k => at + k.f >= a && at + k.f <= b)
  // Steza 'hold' pošilja tudi pred prvo točko: zadržana vrednost je del krivulje. Za zadnjo
  // točko vrednost velja pri obeh vrstah (engine jo po skoku pošlje tudi pri 'release')
  const holds = lane.outside === 'hold'
  const discrete = kindOf(lane) !== 'range'
  const differs = (x: Keyframe, y: Keyframe) =>
    Math.abs(x.value - y.value) > 1e-6 || (discrete && (x.option ?? '') !== (y.option ?? ''))
  // Razpon pred prvo točko steze 'release': tam prej ni bilo vrednosti
  const gapBefore = (HI: number) => !holds && ks.length > 0 && ks[0].f > HI
  if (ks.length && keys.length) {
    // Točke pridejo za zadnjo točko: njeno okno odseka ne sme oživeti
    if (spans.some(([, hi]) => at + hi > ks[ks.length - 1].f)) ks = flatEnd(ks)
    for (const [lo, hi] of spans) {
      const LO = at + lo, HI = at + hi
      // Par na hi: na hi velja zadnja točka. Par cilja na LO (skok) že drži staro krivuljo do LO
      // (njegova prva točka ostane, glej spodaj), zato tam ni sosednje točke
      const first = keys.find(k => k.f === lo), last = lastAt(keys, hi)
      // Pred razponom: odsek do LO se spremeni, ko prilepljena vrednost na LO ni stara vrednost na
      // LO. Stopnica pred LO (stopničasta steza, odsek 'hold') drži prejšnjo točko in se ne
      // spremeni; brez točke pred LO (stare ali prilepljene v drugem razponu) velja prva (samo
      // steza 'hold')
      const step = discrete || (ks[0].f < LO && curveOf(easeAt(ks, LO)) === 'hold')
      const before = step ? holds && ks[0].f >= LO && !keys.some(k => at + k.f < LO) : ks[0].f < LO - 1 || holds
      if (first && LO > 0 && before && !keyedIn(outsideFrom(LO - 1, -1), LO - 1) && countAt(ks, LO) < 2) {
        const was = keyAt(cur, LO, fps, 'linear')
        if (was && differs(was, first.kf)) ks = withKeyAt(cur, ks, LO - 1, fps, discrete ? 'hold' : easeAt(ks, LO - 1))
      }
      // Za razponom: enako z vrednostjo na HI (pri paru druga točka). Predloga (openEnd), ki
      // postane konec steze 'release', ostane v veljavi
      const open = openEnd && !holds && ks[ks.length - 1].f <= HI + 1
      if (last && !gapBefore(HI) && !open && !keyedIn(HI + 1, outsideFrom(HI + 1, 1))) {
        const was = keyAt(cur, HI, fps, 'linear')
        if (was && differs(was, last.kf)) ks = withKeyAt(cur, ks, HI + 1, fps, easeAt(ks, HI + 1))
      }
    }
  }
  if (!keys.length) return cur   // brez točk ni skokov
  // Zadnja točka razpona nadaljuje odsek, ki je bil tam (njen lastni odsek je šel do točke,
  // ki je ni v kopiji); brez točke tam ravna črta / stopnica, pred prvo točko steze 'release'
  // zadržana vrednost do nje
  const ends = new Set(spans.map(([, hi]) => at + hi))
  // Tam se začne drug razpon (polovici predloge fade in-out se stikata): za točko pride material
  const joins = (f: number) => spans.some(([lo, hi]) => at + lo === f && hi > lo)
  const add = keys.map(k => ({ f: at + k.f, kf: k.kf })).filter(k => k.f >= 0).map(k => {
    if (!ends.has(k.f)) return k
    const old = lastAt(ks, k.f)?.kf   // par cilja: odsek naprej začne njegova zadnja točka
    const { bend: _b, seg: _s, ...rest } = k.kf
    const kf: Keyframe = old
      ? { ...rest, ease: old.ease, ...(old.bend ? { bend: old.bend } : {}), ...(old.seg ? { seg: old.seg } : {}) }
      // Za zadnjo točko 'hold' steza drži: dva razpona tam ne smeta dobiti rampe med seboj
      : { ...rest, ease: discrete ? k.kf.ease : (gapBefore(k.f) && !joins(k.f)) || (ks.some(x => x.f < k.f) && curveOf(easeAt(ks, k.f)) === 'hold') ? 'hold' : 'linear' }
    return { f: k.f, kf }
  })
  const taken = new Set(add.map(k => k.f))
  // Par cilja na začetku razpona (skok): njegova prva točka konča krivuljo pred razponom in
  // ostane, prilepljena točka zamenja drugo. Ne, ko se tam konča drug razpon ali je vrednost
  // enaka prilepljeni (par brez skoka bi bil samo skrita dvojna točka)
  const starts = new Set(spans.map(([lo]) => at + lo).filter(LO => !spans.some(([lo, hi]) => LO > at + lo && LO <= at + hi)))
  const keepFirst = (k: FKey, i: number) => {
    if (!starts.has(k.f) || ks[i - 1]?.f === k.f || ks[i + 1]?.f !== k.f) return false
    const p = add.find(x => x.f === k.f)!.kf
    return Math.abs(p.value - k.kf.value) > 1e-6 || (p.option ?? '') !== (k.kf.option ?? '')
  }
  return { ...cur, keyframes: toKeyframes(capPairs([...ks.filter((k, i) => !taken.has(k.f) || keepFirst(k, i)), ...add]), fps) }
}

/** Zadnja točka na sličici f (pri paru druga: ta velja na f in začne odsek naprej). */
function lastAt(keys: FKey[], f: number): FKey | undefined {
  for (let i = keys.length - 1; i >= 0; i--) if (keys[i].f === f) return keys[i]
  return undefined
}
const countAt = (keys: FKey[], f: number) => keys.reduce((n, k) => n + (k.f === f ? 1 : 0), 0)

/** Na eni sličici največ dve točki (par = skok, nikoli tri): ostaneta prva in zadnja v vrstnem
 *  redu seznama. Vrne isti seznam, ko ni kaj odstraniti. */
function capPairs(keys: FKey[]): FKey[] {
  const n = new Map<number, number>()
  for (const k of keys) n.set(k.f, (n.get(k.f) ?? 0) + 1)
  if (![...n.values()].some(c => c > 2)) return keys
  const seen = new Map<number, number>()
  return keys.filter(k => {
    const i = (seen.get(k.f) ?? 0) + 1
    seen.set(k.f, i)
    return i === 1 || i === n.get(k.f)
  })
}

/** Edge breakpoints edits added (this one or earlier ones in the session) that change nothing
 *  (on the straight line between their neighbours, the same step value, or a cut of a curved
 *  segment that is whole again) are removed, so repeated edits don't pile them up. The user's
 *  own breakpoints are never removed. */
export function pruneAddedKeys(after: Track[], fps: number): Track[] {
  return after.map(t => {
    if (!hasLanes(t)) return t
    let changed = false
    const automations = t.automations.map(l => {
      if (!l.keyframes.some(k => (k as any)[EDGE])) return l
      let keys = framesOf(l, fps)
      const step = kindOf(l) !== 'range'
      let any = false
      // Rez ukrivljenega odseka, ki je spet cel (premik in nazaj): okni se združita
      if (!step) {
        for (let i = 1; i < keys.length - 1; i++) {
          if (!(keys[i].kf as any)[EDGE]) continue
          const j = joinedSeg(keys[i - 1], keys[i], keys[i + 1])
          if (!j) continue
          keys = [...keys.slice(0, i - 1), { f: keys[i - 1].f, kf: j }, ...keys.slice(i + 1)]
          any = true; i--
        }
      }
      // Leva soseda je zadnja obdržana točka in premica mora ustrezati na korak engina (1e-5,
      // AUTOMATION_STEP): prej (soseda iz prvotnega seznama, 1e-3) je več odstranjenih točk
      // zapored premaknilo skoraj ravno krivuljo (0.992 -> 1) tudi zunaj urejenega razpona
      // Tudi točke, odstranjene od zadnje obdržane (dropped), morajo ostati na premici: vsaka zase
      // je bila na korak, dve zapored pa sta krivuljo premaknili za več (1.3e-5)
      const keep: FKey[] = []
      let dropped: FKey[] = []
      keys.forEach((k, i) => {
        if (!(k.kf as any)[EDGE] || i === 0 || i === keys.length - 1) { keep.push(k); dropped = []; return }
        const p = keep[keep.length - 1], n = keys[i + 1]
        // Na korak engina (1e-5), kot premica spodaj: z 1e-4 je odstranjena točka za stopnico
        // premaknila zadržano vrednost do naslednje točke za do 1e-4
        const same = (x: Keyframe, y: Keyframe) => Math.abs(x.value - y.value) <= 1e-5 && (x.option ?? '') === (y.option ?? '')
        let stays = true
        if (step || curveOf(p.kf.ease) === 'hold') stays = !(same(p.kf, k.kf) && (step || curveOf(k.kf.ease) === 'hold'))
        else {
          const straight = (kf: Keyframe) => curveOf(kf.ease) === 'linear' && !kf.bend && !kf.seg
          if (straight(p.kf) && straight(k.kf)) {
            const line = (x: FKey) => p.kf.value + (n.kf.value - p.kf.value) * (x.f - p.f) / Math.max(1, n.f - p.f)
            stays = [...dropped, k].some(x => Math.abs(line(x) - x.kf.value) > 1e-5)
          }
        }
        if (stays) { keep.push(k); dropped = [] } else dropped.push(k)
      })
      if (keep.length === keys.length && !any) return l
      changed = true
      return { ...l, keyframes: toKeyframes(keep, fps) }
    })
    return changed ? { ...t, automations } : t
  })
}

// ── Values between lane kinds ─────────────────────────────────────────────────

/** A keyframe as copied: offset from the copy's first key, value 0..1, curve, choice option. */
export interface KeyframePasteItem { offsetFrames: number; value: number; ease: string; option?: string; bend?: number; seg?: Keyframe['seg'] }

/** Normalized value of a choice / boolean lane snapped to a step. */
export function snapValue(kind: LaneKind, v: number, nOpts: number): number {
  if (kind === 'boolean') return v >= 0.5 ? 1 : 0
  if (kind === 'choice' && nOpts > 1) return Math.round(Math.max(0, Math.min(1, v)) * (nOpts - 1)) / (nOpts - 1)
  if (kind === 'choice' && nOpts === 1) return 0
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
}
export const optionAt = (v: number, opts: string[]): string | undefined =>
  opts.length ? opts[Math.round(Math.max(0, Math.min(1, v)) * (opts.length - 1))] : undefined

/** Keyframes copied from a lane of one kind, for a lane of another: values snap to its steps
 *  (choice: the same option when it exists there), curves become holds on stepped lanes. */
export function convertItems(items: KeyframePasteItem[], from: LaneKind, to: LaneKind, opts: string[]): KeyframePasteItem[] {
  if (from === to && to !== 'choice') return items
  return items.map(i => {
    const value = snapValue(to, i.value, opts.length)
    const option = to === 'choice' ? (from === 'choice' && i.option && opts.includes(i.option) ? i.option : optionAt(value, opts)) : undefined
    return {
      offsetFrames: i.offsetFrames, value, ease: to === 'range' ? i.ease : 'hold',
      ...(to === 'range' && i.bend ? { bend: i.bend } : {}), ...(from === 'range' && to === 'range' && i.seg ? { seg: i.seg } : {}), ...(option !== undefined ? { option } : {}),
    }
  })
}

function convertKeys(keys: FKey[], from: LaneKind, to: LaneKind, opts: string[]): FKey[] {
  const items = convertItems(keys.map(k => ({ offsetFrames: k.f, value: k.kf.value, ease: k.kf.ease, option: k.kf.option, bend: k.kf.bend })), from, to, opts)
  // Krivulja na krivuljo: okno odseka (rez na robu izbora) gre zraven, sicer bi prilepljeni
  // robni odsek dobil celo krivuljo namesto svojega dela
  const windows = from === 'range' && to === 'range'
  return items.map((i, n) => {
    const { offsetFrames, ...rest } = i
    const seg = windows ? keys[n].kf.seg : undefined
    const kf: Keyframe = { time: '', value: rest.value, ease: rest.ease, ...(rest.option !== undefined ? { option: rest.option } : {}), ...(rest.bend ? { bend: rest.bend } : {}), ...(seg ? { seg } : {}) }
    return { f: offsetFrames, kf }
  })
}

// ── Breakpoint drags ──────────────────────────────────────────────────────────

export interface KeyMove { trackId: string; laneId: string; kfIdx: number; f: number; value?: number; option?: string }

/** Breakpoints moved (time and / or value). As in Live, a breakpoint dragged over a neighbour
 *  removes it: keys between a moved key's old and new time on its lane are dropped.
 *  Točka, ki pristane na sličici druge točke, z njo naredi par (skok, kot v Live): premaknjena
 *  obdrži svojo vrednost in svojo stran (z leve je prva, z desne druga), druga točka ostane. Na
 *  sličici nikoli tri: ob paru premaknjena zamenja bližnjo od obeh. Stopničaste steze (choice,
 *  boolean) ostanejo pri eni točki na sličico (par tam nima pomena). */
export function moveKeys(tracks: Track[], moves: KeyMove[], fps: number): Track[] {
  const byLane = new Map<string, KeyMove[]>()
  for (const m of moves) byLane.set(m.laneId, [...(byLane.get(m.laneId) ?? []), m])
  return tracks.map(t => {
    if (!hasLanes(t) || !t.automations.some(l => byLane.has(l.id))) return t
    return {
      ...t,
      automations: t.automations.map(l => {
        const ms = byLane.get(l.id)
        if (!ms) return l
        const moved = new Set(ms.map(m => m.kfIdx))
        const old = l.keyframes.map(kf => smpteToFrames(kf.time, fps))
        // The moved keys share one time offset; what they pass over on the way is removed
        const df = ms[0].f - old[ms[0].kfIdx]
        const olds = ms.map(m => old[m.kfIdx]), news = ms.map(m => m.f)
        // Sličica, kjer premaknjena točka pristane, ni "čez": tam nastane par
        const crossed = (i: number) => !moved.has(i) && (
          df > 0 ? old[i] > Math.max(...olds) && old[i] < Math.max(...news)
          : df < 0 ? old[i] > Math.min(...news) && old[i] < Math.min(...olds) : false)
        const newF = new Set(news)
        const dir = Math.sign(df), pairs = kindOf(l) === 'range'
        const es: { f: number; kf: Keyframe; i: number; m: boolean }[] = []
        l.keyframes.forEach((kf, i) => {
          const m = ms.find(x => x.kfIdx === i)
          if (m) es.push({ f: m.f, i, m: true, kf: { ...kf, ...(m.value !== undefined ? { value: m.value } : {}), ...(m.option !== undefined ? { option: m.option } : {}) } })
          else if (!crossed(i) && !(dir && !pairs && newF.has(old[i]))) es.push({ f: old[i], kf, i, m: false })
        })
        // Vrstni red na isti sličici = vrstni red v času: premaknjena z leve je pred točko, ki je
        // tam že bila, z desne za njo; sicer kot v seznamu
        es.sort((a, b) => a.f - b.f || (a.m === b.m ? 0 : a.m ? -dir : dir) || a.i - b.i)
        const keys: FKey[] = []
        for (let a = 0; a < es.length;) {
          let b = a + 1
          while (b < es.length && es[b].f === es[a].f) b++
          let g = es.slice(a, b)
          const M = g.filter(e => e.m)
          if (dir && M.length && g.length > 2) {
            // Nikoli tri: premaknjene imajo prednost, od točk, ki so tam bile, ostane dlja
            const S = g.filter(e => !e.m)
            g = M.length >= 2 ? [M[0], M[M.length - 1]] : dir > 0 ? [M[0], S[S.length - 1]] : [S[0], M[0]]
          }
          for (const e of g) keys.push({ f: e.f, kf: e.kf })
          a = b
        }
        return { ...l, keyframes: toKeyframes(keys, fps) }
      }),
    }
  })
}

/** The keyframe indices of a lane inside [a, b] (Live: the selected breakpoints). */
export function keysIn(lane: AutomationSubTrack, a: number, b: number, fps: number): number[] {
  return lane.keyframes.flatMap((kf, i) => { const f = smpteToFrames(kf.time, fps); return f >= a && f <= b ? [i] : [] })
}

// ── Crossfade ─────────────────────────────────────────────────────────────────

interface Placed { track: LayerTrack; cue: ClipCue; sf: number; ef: number }

function placeCue(tracks: Track[], cueId: string, fps: number): Placed | null {
  for (const t of tracks) {
    if (!isLayer(t)) continue
    const cue = t.clips.find(c => c.id === cueId)
    if (cue) { const sf = smpteToFrames(cue.time, fps); return { track: t, cue, sf, ef: sf + smpteToFrames(cue.duration, fps) } }
  }
  return null
}

// Why two clips can't crossfade, or the plan: the top clip (higher Resolume layer, drawn
// over the other) fades over the overlap, in when it starts later, out when it ends first.
// The lower clip stays at full opacity: with Alpha blending that is a true dissolve.
// Rarely needed: clips one after another on a layer blend with Resolume's layer transition.
function crossfadePlan(tracks: Track[], idA: string, idB: string, fps: number):
  { error: string } | { top: Placed; edge: 'fadeIn' | 'fadeOut'; len: number } {
  const a = placeCue(tracks, idA, fps), b = placeCue(tracks, idB, fps)
  if (!a || !b) return { error: 'Select two clips' }
  if (a.track.id === b.track.id) return { error: 'The clips are on the same layer: put one on another layer' }
  if (a.ef <= a.sf || b.ef <= b.sf) return { error: 'Trigger-only clips have no length to fade' }
  if (a.track.resolumeLayerIndex < 1 || b.track.resolumeLayerIndex < 1) return { error: 'A layer is no longer in Resolume' }
  const lo = Math.max(a.sf, b.sf), hi = Math.min(a.ef, b.ef)
  if (hi <= lo) return { error: 'The clips don\'t overlap: drag one so they overlap where the blend should be' }
  if ((a.sf <= b.sf && a.ef >= b.ef) || (b.sf <= a.sf && b.ef >= a.ef))
    return { error: 'One clip lies inside the other: a crossfade needs one to start while the other ends' }
  const top = a.track.resolumeLayerIndex > b.track.resolumeLayerIndex ? a : b
  const low = top === a ? b : a
  return { top, edge: top.sf > low.sf ? 'fadeIn' : 'fadeOut', len: hi - lo }
}

/** Why the two clips can't crossfade (menu tooltip), or null when they can. */
export function crossfadeProblem(tracks: Track[], idA: string, idB: string, fps: number): string | null {
  const p = crossfadePlan(tracks, idA, idB, fps)
  return 'error' in p ? p.error : null
}

/** Clips on other layers a cue can crossfade with (right-click menu). */
export function crossfadePartners(tracks: Track[], cueId: string, fps: number): { cue: ClipCue; layerName: string }[] {
  const out: { cue: ClipCue; layerName: string }[] = []
  for (const t of tracks) {
    if (!isLayer(t)) continue
    for (const c of t.clips) if (c.id !== cueId && !crossfadeProblem(tracks, cueId, c.id, fps)) out.push({ cue: c, layerName: t.name })
  }
  return out
}

/** The fade a crossfade puts on the top clip (an opacity lane, made by App's clip fade). */
export function crossfadeFade(tracks: Track[], idA: string, idB: string, fps: number): { cueId: string; mode: 'in' | 'out'; frames: number } | null {
  const p = crossfadePlan(tracks, idA, idB, fps)
  return 'error' in p ? null : { cueId: p.top.cue.id, mode: p.edge === 'fadeIn' ? 'in' : 'out', frames: p.len }
}

/** A clip's start moved by a left-edge trim: 'edit' clips move their media start with it (the
 *  picture stays put; never before the media's start), 'loop' clips keep theirs. */
export function trimStart(cue: ClipCue, newSf: number, fps: number): { sf: number; cue: ClipCue } {
  const sf0 = smpteToFrames(cue.time, fps)
  if (cue.trim !== 'edit') return { sf: newSf, cue }
  const sf = Math.max(newSf, sf0 - (cue.mediaStart ?? 0))
  const ms = (cue.mediaStart ?? 0) + (sf - sf0)
  const next = { ...cue }
  if (ms > 0) next.mediaStart = ms; else delete next.mediaStart
  return { sf, cue: next }
}
