// Clip, ki je v Areni prestavljen na drug layer (ali deck): njegovi cuei in steze gredo za njim.
//
// Arena clipu ob premiku pusti id (preverjeno v shranjenih kompozicijah, 27. 12. 2026), zato vemo, kje
// je zdaj. V drugem stolpcu istega layerja mu cue sledi sam (syncLayers). Na drugem layerju ne: tam se
// lahko prekrije s cuei, ki tam že so (layer igra en clip naenkrat), zato to potrdi uporabnik.
//
// Pravila (ista kot pri premiku clipa na platnu, material.ts):
// - cuei obdržijo čas in id; kar je na novem layerju pod njimi, je prepisano (odrezano, razdeljeno);
// - steze parametrov clipa gredo cele (točke, id in nastavitve ostanejo);
// - avtomatizacija layerja (Opacity layerja, layer efekti) ostane, kjer je, na obeh layerjih, tudi steza, ki
//   sledi clipom (odločitev 27. 12. 2026). Na drug layer jo uporabnik kopira sam: Copy lane / Paste lane.
// Vsi premaknjeni clipi gredo hkrati (najprej vsi ven, potem vsi noter): dva clipa, ki sta zamenjala
// layerja, se ne smeta prepisati med seboj.
import { isLocked } from '../../shared/lock'
import type { AutomationSubTrack, ClipCue, Keyframe, LayerTrack, Show, Track } from '../../shared/show'
import { rv, type ResolumeComposition } from '../../shared/resolume'
import { normalize, oscAddress, resolveRef, sameRef } from '../../shared/paramTree'
import { followsClips } from '../../shared/clipLanes'
import type { FKey } from '../../shared/automation'
import { deleteCues, extractCues, pasteMaterial, pruneAddedKeys, type EditCtx } from './material'
import { framesToSmpte, smpteToFrames } from './components/timeUtils'
import { decksOf, type DeckInfo } from './decks'
import { foreignComposition } from './missing'

/** Kje v Areni je clip zdaj (samo clipi prikazanega decka). */
export interface ClipPlace { layerId: number; layerIndex: number; slot: number; deck?: DeckInfo }

const places = new WeakMap<ResolumeComposition, Map<number, ClipPlace>>()
function placesOf(comp: ResolumeComposition): Map<number, ClipPlace> {
  let m = places.get(comp)
  if (m) return m
  places.set(comp, m = new Map())
  const deck = decksOf(comp).find(d => d.selected)
  ;(comp.layers ?? []).forEach((l, li) => l && (l.clips ?? []).forEach((c, ci) => {
    if (c?.id != null && rv(c.connected as any, '') !== 'Empty') m!.set(c.id, { layerId: l.id, layerIndex: li + 1, slot: ci + 1, deck })
  }))
  return m
}

export interface MovedClip { trackId: string; clipId: number; name: string; from: string; to: string; place: ClipPlace; cueIds: string[] }

/** Clipi timelinea, ki so v Areni zdaj na drugem layerju ali decku kot njihovi cuei. */
export function movedClips(show: Show, comp: ResolumeComposition | null): MovedClip[] {
  if (!comp || !show.tracks.some(t => t.type === 'layer' && t.clips.length) || foreignComposition(show, comp)) return []
  const at = placesOf(comp)
  const decks = decksOf(comp)
  const out: MovedClip[] = []
  for (const t of show.tracks) {
    if (t.type !== 'layer') continue
    const byClip = new Map<string, MovedClip>()
    for (const c of t.clips) {
      const place = at.get(c.clipId)
      if (!place) continue
      const was = c.deckId === undefined ? undefined : decks.find(d => d.id === c.deckId)
      const otherDeck = !!was && !!place.deck && was.id !== place.deck.id
      if (place.layerId === t.resolumeLayerId && !otherDeck) continue
      const key = `${c.clipId}|${was?.id ?? ''}`
      const m = byClip.get(key)
      if (m) { m.cueIds.push(c.id); continue }
      const deckOf = (d: DeckInfo | undefined) => otherDeck && d ? `Deck ${d.name} · ` : ''
      byClip.set(key, {
        trackId: t.id, clipId: c.clipId, name: c.clipName, place, cueIds: [c.id],
        from: `${deckOf(was)}${t.name}`, to: `${deckOf(place.deck)}${layerName(show, comp, place)}`,
      })
    }
    out.push(...byClip.values())
  }
  return out
}

function layerName(show: Show, comp: ResolumeComposition, p: ClipPlace): string {
  const t = show.tracks.find(x => x.type === 'layer' && x.resolumeLayerId === p.layerId)
  return t?.name ?? rv(comp.layers?.[p.layerIndex - 1]?.name, `Layer ${p.layerIndex}`).replace(/#/g, String(p.layerIndex))
}

export interface FollowResult {
  show: Show                 // isti objekt, ko ni kaj premakniti ali ko je layer zaklenjen
  moved: MovedClip[]
  cues: number
  lanes: number              // steze, ki gredo zraven
  covered: string[]          // clipi, ki so na novem layerju odrezani ali prepisani
  twice: string[]            // parametri clipa, ki je bil na novem layerju že postavljen: stez ni varno združiti, uporabnik naj jih pogleda
  acts: string[]             // avtomatizacija, ki jo novi layer že ima: velja tudi za clipe, ki pridejo
  stays: string[]            // avtomatizacija starega layerja, ki je veljala za te clipe: ostane tam
  locked: string[]           // zaklenjeni layerji: najprej jih je treba odkleniti
}

/** Točke materiala z vrednostjo, ki jo steza pod cuei samo drži (točka je pred cueom ali za njim): na
 *  svojem layerju velja sama od sebe, na novem jo je treba zapisati. Kot engine: za zadnjo točko njena
 *  vrednost, pred prvo samo pri 'hold'. */
function heldKeys(lm: ReturnType<typeof extractCues>['lanes'][number], at: number, fps: number): FKey[] {
  const own = lm.lane!.keyframes.map(kf => ({ f: smpteToFrames(kf.time, fps) - at, kf })).sort((x, y) => x.f - y.f)
  if (!own.length) return lm.keys
  const first = own[0], last = own[own.length - 1]
  const held = (f: number, k: FKey): FKey => {
    const { bend: _b, seg: _s, ...kf } = k.kf
    return { f, kf: { ...kf, ease: 'hold' } }
  }
  const out = [...lm.keys]
  for (const [lo, hi] of lm.spans) {
    if (lo < first.f && lm.lane!.outside === 'hold' && !out.some(k => k.f === lo)) out.push(held(lo, first))
    if (lo > last.f && !out.some(k => k.f === lo)) out.push(held(lo, last))
    if (hi > last.f && !out.some(k => k.f === hi)) out.push(held(hi, last))
    if (hi < first.f && lm.lane!.outside === 'hold' && !out.some(k => k.f === hi)) out.push(held(hi, first))
  }
  return out.length === lm.keys.length ? lm.keys : out.sort((x, y) => x.f - y.f)
}

/** Načrt za en timeline rundowna (potrditveno okno). */
export interface FollowPlanEntry { id: string; name: string; r: FollowResult }

/** Cuei in steze premaknjenih clipov na layer (deck), kjer so clipi zdaj. Čista funkcija; show mora
 *  imeti steze vseh layerjev Arene (syncLayers). */
export function followMoved(show: Show, comp: ResolumeComposition | null, newId: (prefix: string) => string): FollowResult {
  const moved = movedClips(show, comp)
  const res: FollowResult = { show, moved, cues: 0, lanes: 0, covered: [], twice: [], acts: [], stays: [], locked: [] }
  if (!moved.length) return res
  const fps = show.frameRate
  const ctx: EditCtx = { fps, lockEnvelopes: true, newId }
  const layerOf = (tracks: Track[], id: string) => tracks.find(t => t.id === id) as LayerTrack
  const units = moved.flatMap(m => {
    const to = show.tracks.find(t => t.type === 'layer' && t.resolumeLayerId === m.place.layerId) as LayerTrack | undefined
    return to ? [{ m, from: layerOf(show.tracks, m.trackId), toId: to.id }] : []
  })
  const locked = new Set<string>()
  for (const u of units) for (const t of [u.from, layerOf(show.tracks, u.toId)]) if (isLocked(t, show.tracks)) locked.add(t.name)
  if (locked.size || !units.length) return { ...res, locked: [...locked] }

  const cueAt = (c: ClipCue, p: ClipPlace): ClipCue => ({
    ...c, clipIndex: p.slot, ...(p.deck ? { deckId: p.deck.id, deckIndex: p.deck.index, deckName: p.deck.name } : {}),
  })
  const across = units.filter(u => u.from.id !== u.toId)
  const isClipLane = (a: AutomationSubTrack, clipId: number) => a.ref?.scope === 'clip' && a.ref.clipId === clipId
  const start = (c: ClipCue) => smpteToFrames(c.time, fps)
  const planned = across.map(u => {
    const ids = new Set(u.m.cueIds)
    const own = u.from.clips.filter(c => ids.has(c.id))
    return { ...u, own, mat: extractCues(show.tracks, u.m.cueIds, ctx), at: Math.min(...own.map(start)) }
  })

  // Najprej vse ven
  let tracks = across.length ? deleteCues(show.tracks, across.flatMap(u => u.m.cueIds), ctx, { keepLanes: true }) : show.tracks
  tracks = tracks.map(t => {
    const mine = across.filter(u => u.from.id === t.id)
    if (t.type !== 'layer' || !mine.length) return t
    // Steze v prvotnem stanju: deleteCues bi izrezal tudi točke stez layerja, ki sledijo clipom
    const automations = (show.tracks.find(x => x.id === t.id) as LayerTrack).automations.filter(a => !mine.some(u => isClipLane(a, u.m.clipId)))
    const next = { ...t, automations }
    if (t.aLane && !automations.some(a => a.id === t.aLane)) delete next.aLane
    return next
  })
  // Samo drug deck, isti layer
  tracks = tracks.map(t => {
    const mine = units.filter(u => u.from.id === u.toId && u.toId === t.id)
    if (t.type !== 'layer' || !mine.length) return t
    return { ...t, clips: t.clips.map(c => { const u = mine.find(x => x.m.cueIds.includes(c.id)); return u ? cueAt(c, u.m.place) : c }) }
  })

  const stays = new Set<string>(), twice = new Set<string>(), acts = new Set<string>()
  const movedLanes = new Set<string>()
  const lengths = new Map<string, { time: string; duration: string; name: string }>()
  const note = (c: ClipCue) => lengths.set(c.id, { time: c.time, duration: c.duration, name: c.clipName })
  for (const t of tracks) if (t.type === 'layer') t.clips.forEach(note)

  // Potem vse noter
  for (const u of planned) {
    const clipJson = (comp!.layers?.find(l => l?.id === u.m.place.layerId) as any)?.clips?.[u.m.place.slot - 1]
    const retarget = (a: AutomationSubTrack): AutomationSubTrack =>
      ({ ...a, target: oscAddress(a.ref!, u.m.place.layerIndex, u.m.place.slot) })
    let automations = layerOf(tracks, u.toId).automations
    const used = new Set<string>()
    const ownThere = layerOf(tracks, u.toId).clips.some(c => c.clipId === u.m.clipId)
    // Steza istega parametra, ki na novem layerju že je. Vklopljena in izklopljena nista ista steza;
    // parameter clipa samo med stezama, ki sledita clipu (fiksna ima točke tudi zunaj clipov)
    const match = (lane: AutomationSubTrack) => {
      const same = automations.filter(a => !used.has(a.id) && sameRef(a.ref, lane.ref) && (a.kind ?? 'range') === (lane.kind ?? 'range')
        && (a.enabled !== false) === (lane.enabled !== false) && followsClips(a))
      return same[0]
    }
    // Vrednost, ki jo ima parameter v Areni zdaj: velja za druge clipe layerja, kjer steza prej ni
    // pošiljala nič. Brez nje bi zadnja vrednost pod prestavljenim clipom (fade na 0) ostala tudi njim
    const base = (lane: AutomationSubTrack, first: number): Keyframe[] => {
      const info = resolveRef(clipJson, lane.ref!)
      if (!info || info.value === undefined || first <= 0) return []
      return [{ time: framesToSmpte(0, fps), value: normalize(info, info.value), ease: 'hold', ...(info.kind === 'choice' ? { option: String(info.value) } : {}) }]
    }
    const lanes: typeof u.mat.lanes = []
    for (const src of u.mat.lanes) {
      const lane = src.lane!, lm = { ...src, keys: heldKeys(src, u.at, fps) }
      if (lane.ref?.scope !== 'clip' || !lm.keys.length) continue   // steza layerja ostane; steza brez točk pod cuei gre cela, spodaj
      let there = match(lane)
      // Gre cela (spodaj), razen ko ima clip na novem layerju že svoj cue: ta avtomatizacije ni imel in je ne sme dobiti
      if (!there && !(ownThere && lane.enabled !== false && followsClips(lane)
        && !automations.some(a => sameRef(a.ref, lane.ref) && a.enabled !== false))) continue
      const lo = u.at + Math.min(...lm.spans.map(s => s[0]))
      if (!there) {
        const keyframes = base(lane, 1)
        there = retarget({ ...lane, id: newId('auto'), keyframes, ...(keyframes.length ? { outside: 'hold' as const } : {}) })
        automations = [...automations, there]
      } else if (there.outside !== 'hold' && there.keyframes.length && smpteToFrames(there.keyframes[0].time, fps) > lo) {
        const id = there.id
        automations = automations.map(a => a.id === id ? { ...a, keyframes: [...base(a, smpteToFrames(a.keyframes[0].time, fps)), ...a.keyframes] } : a)
      }
      twice.add(lane.ref.label)   // ista steza zdaj velja za oboje cuee
      used.add(there.id)
      movedLanes.add(lane.id)
      lanes.push({ ...lm, trackId: u.toId, laneId: there.id, lane: there })
    }
    for (const a of automations) if (a.ref?.scope !== 'clip' && a.enabled !== false && a.keyframes.length && !used.has(a.id)) acts.add(a.ref?.label ?? a.name)
    // Ostale steze parametrov clipa gredo cele: nobena ne sme izginiti
    const whole = u.from.automations.filter(a => isClipLane(a, u.m.clipId) && !movedLanes.has(a.id))
    for (const a of whole) {
      movedLanes.add(a.id)
      if (a.enabled !== false && a.keyframes.length && (ownThere || automations.some(x => sameRef(x.ref, a.ref) && x.enabled !== false && x.keyframes.length))) twice.add(a.ref!.label)
    }
    const end = Math.max(...u.own.map(c => start(c) + smpteToFrames(c.duration, fps)))
    for (const a of u.from.automations) if (a.ref?.scope !== 'clip' && a.enabled !== false && a.keyframes.length
      && (a.outside === 'hold' || smpteToFrames(a.keyframes[0].time, fps) <= end)) stays.add(a.ref?.label ?? a.name)
    tracks = tracks.map(t => t.id === u.toId ? { ...(t as LayerTrack), automations } : t)
    const mat = {
      ...u.mat, lanes,
      clips: u.mat.clips.map(c => ({ trackId: u.toId, cues: c.cues.map(x => ({ ...x, cue: cueAt(x.cue, u.m.place) })) })),
    }
    tracks = pasteMaterial(tracks, mat, u.at, ctx, { keepIds: true }).tracks
    const pasted = new Set(u.m.cueIds)
    tracks = tracks.map(t => {
      if (t.id !== u.toId) return t
      const lt = t as LayerTrack
      lt.clips.forEach(c => { if (pasted.has(c.id)) note(c) })
      // Steze novega layerja, kot so bile: prepis clipa bi izrezal tudi točke teh, ki sledijo clipom
      const own = new Map(automations.filter(a => a.ref?.scope !== 'clip').map(a => [a.id, a]))
      return { ...lt, automations: [...lt.automations.map(a => own.get(a.id) ?? a), ...whole.map(retarget)] }
    })
    res.cues += u.own.length
  }
  res.cues += units.filter(u => u.from.id === u.toId).reduce((n, u) => n + u.m.cueIds.length, 0)
  tracks = pruneAddedKeys(tracks, fps)

  const after = new Map(tracks.flatMap(t => t.type === 'layer' ? t.clips.map(c => [c.id, c] as const) : []))
  const covered = [...lengths].filter(([id, w]) => { const c = after.get(id); return !c || c.time !== w.time || c.duration !== w.duration })
  return {
    ...res, show: { ...show, tracks }, lanes: movedLanes.size, stays: [...stays], twice: [...twice], acts: [...acts],
    covered: covered.map(([, w]) => `${w.name} at ${w.time}`),
  }
}
