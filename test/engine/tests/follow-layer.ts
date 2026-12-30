// Clip, v Areni prestavljen na drug layer: cuei in steze gredo za njim (renderer/src/followLayer.ts).
// 1. cista funkcija na nakljucnih timelineih (in na pravi seji, ce je podana: FOLLOW_SESSION=session.json), vrednosti po slicicah;
// 2. cel engine na lazni Areni: premik clipa, premik cuejev, predvajanje.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec, smpte, FPS } from '../fixtures'
import { followMoved, movedClips } from '@tree/renderer/src/followLayer'
import { sampleLane, frameKeyframes } from '@tree/shared/automation'
import { followsClips } from '@tree/shared/clipLanes'
import { sameRef } from '@tree/shared/paramTree'
import { smpteToFrames } from '@tree/main/transport'
import fs from 'fs'

let seed = 1
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const int = (n: number) => Math.floor(rnd() * n)
const clone = (x: any) => JSON.parse(JSON.stringify(x))
let uid = 0
const newId = (p: string) => `${p}-t${uid++}`

// Kompozicija za show: vsak clip v svoji rezi; `move`: clipId -> layer (0-based), na katerem je zdaj
function compFor(show: any, move: Map<number, number>) {
  const layers = show.tracks.filter((t: any) => t.type === 'layer')
  const slots: any[][] = layers.map(() => [])
  const seen = new Set<number>()
  layers.forEach((t: any, li: number) => { for (const id of new Set<number>(t.clips.map((c: any) => c.clipId))) {
    if (seen.has(id)) continue
    seen.add(id)
    slots[move.get(id) ?? li].push({ id, name: { value: `clip ${id}` }, connected: { value: 'Disconnected' }, video: { sourceparams: { Amount: { id: 5000 + id, valuetype: 'ParamRange', min: 0, max: 1, value: CUR } } } })
  } })
  return { decks: [{ id: 1, name: { value: 'A' }, selected: { value: true } }], layers: layers.map((t: any, i: number) => ({ id: t.resolumeLayerId, name: { value: t.name }, clips: slots[i], video: { opacity: { id: 1, valuetype: 'ParamRange', min: 0, max: 1, value: CUR } }, master: { id: 2, valuetype: 'ParamRange', min: 0, max: 1, value: CUR } })) }
}
const layersOf = (s: any) => s.tracks.filter((t: any) => t.type === 'layer')
// Isti casi se berejo na vsaki slicici: brez predpomnilnika je slo za razclenjevanje pol casa testa
const framesOf = new Map<number, Map<string, number>>()
const F = (t: string, fps: number) => {
  let m = framesOf.get(fps); if (!m) framesOf.set(fps, m = new Map())
  let f = m.get(t); if (f === undefined) m.set(t, f = smpteToFrames(t, fps))
  return f
}
// Clip, ki ga layer igra na slicici f (zadnji zaceti cue, ki se ni koncan)
function playing(t: any, f: number, fps: number) {
  let best: any = null, bs = -1
  for (const c of t.clips) { const s = F(c.time, fps), d = F(c.duration, fps); if (s <= f && s > bs) { best = c; bs = s; if (d > 0 && f >= s + d) best = null } }
  return best
}
// Kaj engine poslje parametru na slicici f (considerLane + updateLane): zmagovalna vklopljena steza; undefined = nic,
// parameter ostane, kot je. Za zadnjo tocko velja njena vrednost, pred prvo samo pri 'hold'.
function sent(t: any, ref: any, f: number, fps: number): { v?: number; lane?: any } {
  let best: any = null, bp = -1, br = -Infinity
  for (const a of t.automations) {
    if (a.enabled === false || !a.keyframes.length || !sameRef(a.ref, ref)) continue
    const k = frameKeyframes(a.keyframes, fps, (x: string) => F(x, fps)), first = k[0].frame, last = k[k.length - 1].frame
    const fol = !followsClips(a) ? -1 : Math.max(-2, ...t.clips.filter((c: any) => (a.ref.scope !== 'clip' || c.clipId === a.ref.clipId)).map((c: any) => { const s = F(c.time, fps), d = F(c.duration, fps); return d > 0 && f >= s && f < s + d ? s : -2 }))
    const inside = f >= first && f <= last
    const [p, r] = fol >= 0 ? [3, fol] : inside ? (fol === -2 ? [1, f] : [2, first]) : f > last ? [1, last] : [0, -first]
    if (p > bp || (p === bp && r > br)) { best = { a, k, first }; bp = p; br = r }
  }
  if (!best) return {}
  if (f < best.first && best.a.outside !== 'hold') return { lane: best.a }
  return { v: sampleLane(best.k, f, best.a.kind ?? 'range')?.value, lane: best.a }
}
// Rez krivulje zaokrozi vrednost robne tocke (do 1e-6). Kjer prej ni bilo poslano nic, sme priti samo vrednost, ki jo ima Arena (cur)
const differ = (a: number | undefined, b: number | undefined, cur?: number) => a === undefined ? b !== undefined && cur !== undefined && Math.abs(b - cur) > 1e-4 : b === undefined || Math.abs(a - b) > 1e-4
const CUR = 0.77   // vrednost parametrov v Areni (compFor)

function check(show: any, comp: any): string | null {
  const before = clone(show), moved = movedClips(show, comp as any)
  const r = followMoved(show, comp as any, newId), fps = show.frameRate
  if (JSON.stringify(show) !== JSON.stringify(before)) return 'vhod je spremenjen'
  if (!moved.length) return r.show === show ? null : 'brez premikov, show pa je nov'
  if (movedClips(r.show, comp as any).length) return 'po premiku so clipi se vedno na napacnem layerju'
  if (followMoved(r.show, comp as any, newId).show !== r.show) return 'drugic ni isti show'
  const all = r.show.tracks.flatMap((t: any) => t.automations ?? [])
  if (new Set(all.map((a: any) => a.id)).size !== all.length) return 'podvojen id steze'
  const A = layersOf(show), B = layersOf(r.show)
  // Nobena steza parametra prestavljenega clipa ne izgine (steze clipa, ki je v celoti prepisan, odpadejo, okno ga nasteje): ostane (isti id) ali pa je njena vsebina v stezi, ki je tam ze bila
  for (const t of A) for (const a of t.automations) if (a.ref?.scope === 'clip' && moved.some(m => m.trackId === t.id && m.clipId === a.ref.clipId && m.cueIds.some(id => B.some((x: any) => x.clips.some((c: any) => c.id === id)))) && a.keyframes.length && !all.some((x: any) => x.id === a.id)
    && !all.some((x: any) => sameRef(x.ref, a.ref) && (x.enabled !== false) === (a.enabled !== false) && x.keyframes.length)) return `steza ${a.id} je izginila`
  // Avtomatizacija layerjev je na vseh layerjih do tocke enaka (gre samo avtomatizacija clipa)
  const layerLanes = (ts: any[]) => JSON.stringify(ts.map((t: any) => t.automations.filter((a: any) => a.ref?.scope !== 'clip')))
  if (layerLanes(A) !== layerLanes(B)) return 'avtomatizacija layerja je spremenjena'
  const movedCue = new Map<string, number>(); for (const m of moved) for (const c of m.cueIds) movedCue.set(c, m.place.layerIndex - 1)
  const end = Math.max(...A.flatMap((t: any) => t.clips.map((c: any) => F(c.time, fps) + F(c.duration, fps)))) + 5
  const refsOf = (li: number) => { const o: any[] = []; for (const a of [...A[li].automations, ...B[li].automations]) if (a.ref && !o.some(x => sameRef(x, a.ref))) o.push(a.ref); return o }
  const refs = A.map((_: any, li: number) => refsOf(li))
  // Clip je na novem layerju ze imel cue (okno take steze nasteje): zlita steza mora ohraniti vse poslane vrednosti; kjer sta po
  // premiku dve stezi (ni ju varno zliti) ali prej ni bilo poslano nic, vrednosti ne primerjamo
  const unsure = (ref: any, v0: any) => r.twice.length > 0 && ref.scope === 'clip' && (v0 === undefined || B.some((t: any) => t.automations.filter((x: any) => sameRef(x.ref, ref) && x.enabled !== false && x.keyframes.length).length > 1)
    || A.some((t: any) => t.automations.some((x: any) => sameRef(x.ref, ref) && (x.layerBound || !x.keyframes.length))) && r.twice.length > 0)
  // Clip brez dolzine, ki pride na layer, konca clip pod sabo, tudi ce ga potem prekrije drug prestavljen clip (okno nasteje oba)
  const trigger = new Set(A.flatMap((t: any) => t.clips.filter((c: any) => movedCue.has(c.id) && F(c.duration, fps) === 0).map((c: any) => movedCue.get(c.id))))
  for (let f = 0; f < end; f++) {
    const arrivals = new Map<number, any[]>()
    A.forEach((t: any) => { const c = playing(t, f, fps); if (c && movedCue.has(c.id)) arrivals.set(movedCue.get(c.id)!, [...(arrivals.get(movedCue.get(c.id)!) ?? []), { c, t }]) })
    for (let li = 0; li < A.length; li++) {
      const was = playing(A[li], f, fps), now = playing(B[li], f, fps), arr = arrivals.get(li) ?? []
      if (now && F(now.duration, fps) === 1) continue   // drobec ene slicice med dvema kosoma (enako pri vsakem prepisu, material.ts)
      // Clip brez dolzine traja do naslednjega clipa na svojem layerju: na novem layerju je ta drug
      if (trigger.has(li) || (now && F(now.duration, fps) === 0) || arr.some(x => F(x.c.duration, fps) === 0) || (was && F(was.duration, fps) === 0)) continue
      if (arr.length) {
        // Prisel je clip z drugega layerja: igra (eden od) prihajajocih, z istimi vrednostmi
        const hit = arr.find(x => x.c.clipId === now?.clipId)   // po clipu: odrezan desni kos ima nov id, od dvojnikov ostane eden
        if (!hit) return `f${f} L${li + 1}: igra ${now?.clipName ?? 'nic'}, moral bi ${arr[0].c.clipName}`
        if (arr.length > 1) continue
        for (const a of hit.t.automations) {
          if (a.enabled === false || a.ref?.scope !== 'clip' || a.ref.clipId !== hit.c.clipId) continue   // avtomatizacija layerja ostane na layerju
          const s0 = sent(hit.t, a.ref, f, fps), s1 = sent(B[li], a.ref, f, fps)
          if (unsure(a.ref, s0.v)) continue
          if (differ(s0.v, s1.v, CUR)) return `f${f} L${li + 1} ${hit.c.clipName} › ${a.name} (${a.id}): prej ${s0.v}, zdaj ${s1.v}`
        }
      } else if (was && !movedCue.has(was.id)) {
        if (now?.clipId !== was.clipId) return `f${f} L${li + 1}: ostal bi ${was.clipName}, igra ${now?.clipName ?? 'nic'}`
        for (const ref of refs[li]) {
          if ((ref.scope === 'clip' && ref.clipId !== was.clipId)) continue
          const v0 = sent(A[li], ref, f, fps).v, v1 = sent(B[li], ref, f, fps).v
          if (unsure(ref, v0)) continue
          if (differ(v0, v1, CUR)) return `f${f} L${li + 1} ostali ${was.clipName} › ${ref.label}: prej ${v0}, zdaj ${v1}`
        }
      } else if (now && !was) return `f${f} L${li + 1}: igra ${now.clipName}, prej nic`
    }
  }
  return null
}

function randomShow(): any {
  const nL = 2 + int(2), tracks: any[] = []
  for (let l = 0; l < nL; l++) {
    const clips: any[] = [], own = [1, 2, 3].map(k => 1000 * (l + 1) + k)
    let t = int(20)
    for (let k = 0; k < 2 + int(6); k++) {
      const id = rnd() < .15 ? 1000 * (int(nL) + 1) + 1 + int(3) : own[int(3)], d = rnd() < .05 ? 0 : 5 + int(40); if (rnd() < .4) t += int(30)
      clips.push({ id: `c${l}-${k}`, time: smpte(t / FPS), duration: smpte(d / FPS), clipIndex: 1, clipId: id, clipName: `clip ${id}`, release: true, deckId: 1, deckIndex: 1, deckName: 'A', ...(rnd() < .3 ? { trim: 'edit', mediaStart: int(9) } : {}) })
      t += Math.max(d, 5)
    }
    const end = t + 10
    const keys = (kind: string) => Array.from(new Set(Array.from({ length: 2 + int(7) }, () => int(end)))).sort((a, b) => a - b).map(f => ({ time: smpte(f / FPS), value: kind === 'range' ? Math.round(rnd() * 100) / 100 : int(2), ease: kind === 'range' ? ['linear', 'hold', 'easeIn'][int(3)] : 'hold' }))
    const automations: any[] = []
    for (const id of new Set<number>([...own, ...clips.map(c => c.clipId)])) if (rnd() < .7) { const kind = rnd() < .8 ? 'range' : 'boolean'; automations.push({ id: `a${l}-${id}`, name: 'Amount', kind, target: '', ref: { scope: 'clip', clipId: id, path: ['video', 'sourceparams', 'Amount'], label: 'Amount' }, ...(rnd() < .5 ? { outside: 'hold' } : {}), ...(rnd() < .1 ? { enabled: false } : {}), ...(rnd() < .1 ? { layerBound: true } : {}), keyframes: keys(kind) }) }
    if (rnd() < .5) automations.push({ id: `f${l}`, name: 'Opacity', followsClips: true, ...(rnd() < .5 ? { outside: 'hold' } : {}), ...(rnd() < .15 ? { enabled: false } : {}), target: '', ref: { scope: 'layer', path: ['video', 'opacity'], label: 'Opacity' }, keyframes: keys('range') })
    if (rnd() < .3) automations.push({ id: `o${l}`, name: 'Opacity', layerBound: true, ...(rnd() < .5 ? { outside: 'hold' } : {}), target: '', ref: { scope: 'layer', path: ['video', 'opacity'], label: 'Opacity' }, keyframes: keys('range') })
    if (rnd() < .3) automations.push({ id: `t${l}`, name: 'Master', layerBound: true, target: '', ref: { scope: 'layer', path: ['master'], label: 'Master' }, keyframes: keys('range') })
    tracks.push({ id: `L${l}`, name: `Layer ${l + 1}`, type: 'layer', resolumeLayerId: 70 + l, resolumeLayerIndex: l + 1, expanded: false, clips, automations })
  }
  return { version: 1, name: 'r', frameRate: FPS, duration: smpte(600), clock: { source: 'internal' }, markers: [], tracks }
}

async function main() {
  const N = Number(process.env.FOLLOW_N ?? 3000)
  await scenario(`follow-layer/nakljucni timelinei (${N})`, async () => {
    let withMoves = 0
    for (let i = 1; i <= N; i++) {
      seed = i * 7919
      const show = randomShow(), move = new Map<number, number>(), layers = layersOf(show)
      layers.forEach((t: any, li: number) => { for (const id of new Set<number>(t.clips.map((c: any) => c.clipId))) if (rnd() < .3) move.set(id, (li + 1 + int(layers.length - 1)) % layers.length) })
      const comp = compFor(show, move)
      if (movedClips(show, comp as any).length) withMoves++
      const bad = check(show, comp); if (bad) return { ok: false, detail: `seme ${i}: ${bad}` }
    }
    return { ok: withMoves > N / 3, detail: `${withMoves} s premiki, vrednosti in clipi po slicicah enaki` }
  })
  if (process.env.FOLLOW_SESSION) await scenario('follow-layer/prava seja: vsak clip na vsak drug layer', async () => {
    let n = 0
    for (const e of JSON.parse(fs.readFileSync(process.env.FOLLOW_SESSION!, 'utf8')).rundown) {
      if (!e.show) continue
      const layers = layersOf(e.show)
      for (let li = 0; li < layers.length; li++) for (const id of new Set<number>(layers[li].clips.map((c: any) => c.clipId))) for (let to = 0; to < layers.length; to++) {
        if (to === li) continue
        n++; const bad = check(e.show, compFor(e.show, new Map([[id, to]]))); if (bad) return { ok: false, detail: `${e.show.name} L${li + 1}->L${to + 1}: ${bad}` }
      }
    }
    return { ok: n > 0, detail: `${n} premikov` }
  })
  await scenario('follow-layer/zaklenjen layer: nic se ne spremeni', async () => {
    seed = 5; const show = randomShow(); show.tracks[1].locked = true
    const r = followMoved(show, compFor(show, new Map([[show.tracks[0].clips[0].clipId, 1]])) as any, newId)
    return { ok: r.show === show && r.locked.length === 1, detail: r.locked.join() }
  })

  // ── cel engine ──
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const mk = (n: string, deck: number, slot: number) => makeShow(n, rig, [{ layer: 2, slot, deck, start: 2, dur: 3 }, { layer: 3, slot: 4, deck: 1, start: 20, dur: 2 }], [{ layer: 2, slot, deck, param: 'Amount', keys: [[2, .2], [5, .8]] }])
  // Opacity layerja 2 (sledi clipom, hold) ostane na layerju 2, clip gre na layer 3
  const fade = makeShow('fade', rig, [{ layer: 2, slot: 4, deck: 1, start: 2, dur: 3 }, { layer: 3, slot: 3, deck: 1, start: 6, dur: 3 }])
  fade.tracks[0].automations = [{ id: 'fade-op', name: 'Opacity', enabled: true, kind: 'range', min: 0, max: 1, followsClips: true, outside: 'hold', target: '/composition/layers/2/video/opacity',
    ref: { scope: 'layer', path: ['video', 'opacity'], label: 'Opacity' }, keyframes: [[2, 0], [3, 1], [4, 1], [5, 0]].map(([t, v]) => ({ time: smpte(t), value: v, ease: 'linear' })) }]
  const w = await openWindow([mk('shown', 1, 1), mk('hidden', 3, 1), fade]), { api } = w
  for (const [name, n, deck] of [['prikazan', 0, 1], ['skrit', 1, 3]] as [string, number, number][]) await scenario(`follow-layer/engine: clip na drug layer, cuei za njim, Play (${name} deck)`, async () => {
    const id = mock.clipId(deck, 2, 1)
    api.stop(); w.go(n); arena.select(deck); await sleep(2500); arena.move(deck, [2, 1], [3, 2]); await sleep(4500)
    const m = movedClips(w.shows[n], w.comp)
    if (m.length !== 1) return { ok: false, detail: `zaznanih premikov ${m.length}` }
    w.setShow(n, s => followMoved(s, w.comp, newId).show); arena.select(1); await sleep(2500)
    const k = arena.connects(id).length
    api.locate(sec(1)); api.play()
    const on = await until(() => arena.playingOn(3) === id, 3500, 300), v0 = arena.clipState(id)?.Amount
    await sleep(1000); const v1 = arena.clipState(id)?.Amount; await sleep(3000)
    const after = arena.isPlaying(id), cn = arena.connects(id).length - k
    return { ok: on >= 0 && on < 1300 && v0 > .2 && v1 > v0 + .1 && !after && cn === 1 && !w.manual.length, detail: `${m[0].from} → ${m[0].to}; v etru po ${on} ms, vrednost ${v0?.toFixed(2)} → ${v1?.toFixed(2)}, po koncu ${after ? 'se igra' : 'ugasnjen'}, connectov ${cn}, MANUAL ${w.manual.length}` }
  })
  await scenario('follow-layer/engine: Opacity layerja ostane na starem layerju, na novem se ne dotakne nicesar', async () => {
    const id = mock.clipId(1, 2, 4), op = (l: number) => arena.comp().layers[l - 1].video.opacity.value
    api.stop(); w.go(2); arena.select(1); await sleep(2500); arena.move(1, [2, 4], [3, 4]); await sleep(4500)
    const r = followMoved(w.shows[2], w.comp, newId); w.setShow(2, () => r.show); await sleep(2500)
    const before = op(3); api.locate(sec(1)); api.play(); const v: number[] = []; let on = false
    for (const wait of [2500, 1300, 2700]) { await sleep(wait); v.push(op(3)); on ||= arena.playingOn(3) === id }
    return { ok: on && r.stays.length === 1 && r.lanes === 0 && v.every(x => x === before), detail: `clip na layerju 3 v etru ${on}, opacity layerja 3 ${before} -> ${v}; okno: ostane ${r.stays}` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
