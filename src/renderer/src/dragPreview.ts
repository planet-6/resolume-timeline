// Clipi layerja na platnu med vlečenjem (premik, Alt-kopija, rob) in predogled prepisa: čiste
// funkcije, ki jih uporabljata TimelineCanvas in test (reports/qa-2026-12-21/overwrite/preview.ts),
// da test preveri isto kodo, ki riše. Pravila so iz material.ts (takenCues, overwritePreview), zato
// je to, kar se vidi med vlečenjem, to, kar ostane po spustu.
import type { LayerTrack, ClipCue } from '../../shared/show'
import { smpteToFrames } from './components/timeUtils'
import { takenCues, extractCues, deleteCues, pasteMaterial, resizeCue, type EditCtx } from './material'

// Start/length of each clip on a layer, plus how much of it is actually shown: a layer
// plays one clip at a time, so a clip stops showing where the next one starts.
export interface ClipSpan { sf: number; durF: number; shownF: number }
export interface GhostDur { cueIdx: number; durF: number; sf?: number }
export interface GhostClips { copy: boolean; items: { trackIdx: number; cueIdx: number; frame: number }[] }

// Without a drag in progress the spans only change with the clips (never changed in place)
const spanCache = new WeakMap<ClipCue[], { fps: number; spans: ClipSpan[] }>()

/** Razponi clipov layerja, kot jih kaže vlečenje.
 *  - ghostMove (indeks cuea -> nov začetek): premikani clipi so spredaj; drugi jih ne odrežejo in oni
 *    ne drugih (ob spustu jih deleteCues vzame z layerja, nato prepišejo, kar je pod njimi).
 *  - ghostDur: clip, ki mu vlečemo rob (sf: nov začetek levega roba). Ostane na layerju, zato še
 *    vedno odreže clip pred sabo (resizeCue); naslednji ga ne odreže samo, ko mu konec prej ni bil
 *    skrit (resizeCue prepiše desno samo takrat).
 *  - ghostLen: dolžine premikanih clipov, kot jih vzame spust (takenCues). */
export function clipSpans(
  lt: LayerTrack, fps: number,
  ghostMove: ReadonlyMap<number, number> | null,
  ghostDur: GhostDur | null,
  ghostLen: ReadonlyMap<number, number> | null = null,
): ClipSpan[] {
  const cacheable = !ghostMove?.size && !ghostDur && !ghostLen?.size
  const hit = cacheable ? spanCache.get(lt.clips) : undefined
  if (hit && hit.fps === fps) return hit.spans
  const spans = lt.clips.map((c, i) => {
    const sf = ghostDur?.cueIdx === i && ghostDur.sf != null ? ghostDur.sf : ghostMove?.get(i) ?? smpteToFrames(c.time, fps)
    const durF = ghostDur?.cueIdx === i ? ghostDur.durF : ghostLen?.get(i) ?? smpteToFrames(c.duration, fps)
    return { sf, durF, shownF: durF }
  })
  const front = new Set<number>(ghostMove ? [...ghostMove.keys()].filter(i => i < spans.length) : [])
  let uncut = -1
  if (ghostDur && ghostDur.cueIdx < spans.length) {
    const o = clipSpans(lt, fps, null, null)[ghostDur.cueIdx]
    if (o && o.shownF >= o.durF) uncut = ghostDur.cueIdx
  }
  const cutByNext = (order: number[], skip = -1) => {
    for (let k = 0; k < order.length - 1; k++) {
      if (order[k] === skip) continue
      const cur = spans[order[k]], next = spans[order[k + 1]]
      if (cur.durF > 0 && next.sf < cur.sf + cur.durF) cur.shownF = Math.max(0, next.sf - cur.sf)
    }
  }
  const byStart = (a: number, b: number) => spans[a].sf - spans[b].sf || a - b
  cutByNext(spans.map((_, i) => i).filter(i => !front.has(i)).sort(byStart), uncut)
  // Premikani med sabo: po spustu so spet na layerju skupaj, prejšnjega odreže naslednji
  cutByNext([...front].sort(byStart))
  if (cacheable) spanCache.set(lt.clips, { fps, spans })
  return spans
}

/** Dolžine vlečenih clipov, kot jih vzame spust (material.ts takenCues: stari prekriti clip samo do
 *  tam, kjer se kaže); indeks cuea -> sličice. Manjka = ne gre zraven (dvojnik na isti sličici, ki
 *  ga skriva tudi izbran clip): se ne riše. */
export function ghostLens(lt: LayerTrack, idx: readonly number[], fps: number): Map<number, number> {
  if (!idx.length) return new Map()
  const taken = takenCues(lt, idx.map(i => lt.clips[i]?.id).filter((id): id is string => !!id), fps)
  return new Map(idx.flatMap(i => { const d = taken.get(lt.clips[i]?.id ?? ''); return d === undefined ? [] : [[i, d] as [number, number]] }))
}

/** Vidne dolžine kopij (Alt-vlečenje) med sabo: kot po spustu, kopijo odreže naslednja kopija. */
export function copySpans(items: readonly { cueIdx: number; frame: number }[], lens: ReadonlyMap<number, number>): Map<number, number> {
  const list = items.filter(g => lens.has(g.cueIdx)).map(g => ({ i: g.cueIdx, sf: g.frame, d: lens.get(g.cueIdx)! }))
    .sort((a, b) => a.sf - b.sf || a.i - b.i)
  const out = new Map<number, number>()
  list.forEach((g, k) => {
    const next = list[k + 1]
    out.set(g.i, g.d > 0 && next && next.sf < g.sf + g.d ? Math.max(0, next.sf - g.sf) : g.d)
  })
  return out
}

// Nad tem (vlečeni clipi × clipi layerja) predogled izpade in platno riše duhove kot prej (brez
// šrafure): velik izbor bi med vlečenjem zatikal platno (pregled 22. 12.: 500 × 100 ≈ 40 ms na
// risanje). Spust je enak.
export const PREVIEW_MAX_WORK = 20000

export interface DragResult {
  clips: ClipCue[]          // clipi layerja po spustu (brez stez)
  front: Set<string>        // vlečeni clipi v rezultatu (premaknjeni, kopije, clip z vlečenim robom)
  cut: [number, number][]   // sličice, kjer je bil drug clip viden in ga po spustu ne bo več
  gone: string[]            // clipi brez dolžine (samo sproži), ki jih spust odstrani
}
// Isti položaj vlečenja se ne računa znova (risanje teče ob vsakem premiku miške)
const memo = new WeakMap<ClipCue[], { key: string; out: DragResult | null }>()

/** Rezultat spusta za ta layer, izračunan med vlečenjem z ISTIMI funkcijami, kot jih kliče spust
 *  (TimelineCanvas: premik pasteMaterial(deleteCues(...), keepIds, moveFrom), Alt-kopija
 *  pasteMaterial, rob resizeCue), samo brez stez. Platno nariše natanko to, zato je to, kar se vidi
 *  med vlečenjem, to, kar ostane. null: na tem layerju se nič ne vleče ali je izbor prevelik. */
export function dragResult(lt: LayerTrack, trackIdx: number, gc: GhostClips | null,
  gd: (GhostDur & { trackIdx: number }) | null, fps: number): DragResult | null {
  const mine = gc ? gc.items.filter(g => g.trackIdx === trackIdx && lt.clips[g.cueIdx]) : []
  const cue = !mine.length && gd && gd.trackIdx === trackIdx ? lt.clips[gd.cueIdx] : undefined
  if (!mine.length && !cue) return null
  if ((mine.length || 2) * lt.clips.length > PREVIEW_MAX_WORK) return null
  // Nazaj na isto mesto (premik za 0, rob na staro mesto): spusta ni, platno riše layer, kot je
  if (mine.length && !gc!.copy && mine.every(g => g.frame === smpteToFrames(lt.clips[g.cueIdx].time, fps))) return null
  if (cue && (gd!.sf ?? smpteToFrames(cue.time, fps)) === smpteToFrames(cue.time, fps) && gd!.durF === smpteToFrames(cue.duration, fps)) return null
  const key = JSON.stringify(mine.length ? [fps, gc!.copy, mine.map(g => [g.cueIdx, g.frame])] : [fps, gd!.cueIdx, gd!.sf, gd!.durF])
  const hit = memo.get(lt.clips)
  if (hit && hit.key === key) return hit.out
  let n = 0
  const ctx: EditCtx = { fps, lockEnvelopes: true, newId: p => `${p}~drag${n++}` }
  const bare: LayerTrack = { ...lt, automations: [] }
  let after: LayerTrack, front: Set<string>, dragged: Set<string>
  if (mine.length) {
    const ids = mine.map(g => lt.clips[g.cueIdx].id)
    const f0 = Math.min(...mine.map(g => smpteToFrames(lt.clips[g.cueIdx].time, fps)))
    const at = f0 + (mine[0].frame - smpteToFrames(lt.clips[mine[0].cueIdx].time, fps))
    const mat = extractCues([bare], ids, ctx)
    const r = gc!.copy
      ? pasteMaterial([bare], mat, at, ctx)
      : pasteMaterial(deleteCues([bare], ids, ctx, { keepLanes: true }), mat, at, ctx, { keepIds: true, moveFrom: f0 })
    after = r.tracks[0] as LayerTrack
    front = new Set(r.ids)
    dragged = gc!.copy ? new Set() : new Set(ids)
  } else {
    const o = clipSpans(lt, fps, null, null)[gd!.cueIdx]
    after = resizeCue([bare], cue!.id, gd!.sf ?? o.sf, gd!.durF, ctx)[0] as LayerTrack
    front = new Set([cue!.id])
    dragged = front
  }
  // Odpade: kar je bilo od drugih clipov vidno in po spustu ni več vidno od drugih clipov
  const cover = (x: LayerTrack, skip: ReadonlySet<string>): [number, number][] => {
    const sp = clipSpans(x, fps, null, null)
    const out: [number, number][] = []
    x.clips.forEach((c, i) => { if (!skip.has(c.id) && sp[i].shownF > 0) out.push([sp[i].sf, sp[i].sf + sp[i].shownF]) })
    out.sort((a, b) => a[0] - b[0])
    const m: [number, number][] = []
    for (const [a, b] of out) { const l = m[m.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else m.push([a, b]) }
    return m
  }
  const was = cover(lt, dragged), stays = cover(after, front)
  const cut: [number, number][] = []
  for (const [a, b] of was) {
    let from = a
    for (const [c, d] of stays) { if (d <= from || c >= b) continue; if (c > from) cut.push([from, c]); from = Math.max(from, d) }
    if (from < b) cut.push([from, b])
  }
  const left = new Set(after.clips.map(c => c.id))
  const gone = lt.clips.filter(c => !dragged.has(c.id) && smpteToFrames(c.duration, fps) === 0 && !left.has(c.id)).map(c => c.id)
  const out: DragResult = { clips: after.clips, front, cut, gone }
  memo.set(lt.clips, { key, out })
  return out
}
