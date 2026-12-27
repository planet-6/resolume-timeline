// Steze, ki sledijo clipom (F3a): ena steza na layer + parameter Arene, skupna vsem kosom clipa.
//
// Prej je imel vsak kos clipa (rez, kopija) svojo kopijo vsake steze clipa (`clipId` = id cuea).
// Kopije so se kopičile, urejanja so zadela napačno kopijo (skrite točke, ki jih je engine vseeno
// poslal), rez je spremenil ukrivljene odseke, premik je spremenil vrstni red stez (črn clip po
// skoku). Zdaj:
// - parameter clipa (ref.scope 'clip', ref.clipId = clip v Areni) ima na layerju eno stezo; njene
//   točke pod kosom gredo s kosom (premik, kopija, brisanje) ne glede na LOCK;
// - parameter layerja, ki sledi clipom, ima zastavico `followsClips` in se obnaša enako za vse
//   clipe layerja;
// - rez clipa steze ne spremeni (krivulja ostane točna).
// `mergeClipLanes` stare kose ob nalaganju združi v eno stezo (čista funkcija, idempotentna).
import type { Show, LayerTrack, ClipCue, AutomationSubTrack, Keyframe } from './show'
import { cutSegmentAt, type FKey } from './automation'

function toFrames(smpte: string, fps: number): number {
  const [hh, mm, ss, ff] = smpte.split(':').map(Number)
  return Math.round(((hh * 3600 + mm * 60 + ss) * fps) + ff)
}
function toSmpte(frames: number, fps: number): string {
  const f = Math.max(0, Math.floor(frames))
  const p = (n: number) => String(Math.floor(n)).padStart(2, '0')
  const s = Math.floor(f / fps)
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f % fps)}`
}

/** Steza sledi clipom: premika se z njimi ne glede na LOCK. Parameter clipa vedno (razen fiksne,
 *  layerBound), parameter layerja z `followsClips`, stara steza kosa (`clipId`, pred selitvijo). */
export const followsClips = (a: AutomationSubTrack): boolean =>
  !a.layerBound && (a.ref?.scope === 'clip' || !!a.followsClips || !!a.clipId)

/** Vrstni red stez istega parametra po nastanku (čas in števec v id-ju, `auto-<ms>-<n>`), da ob popolnem
 *  izenačenju ne odloča vrstni red v seznamu: ta je stvar pogleda (laneOrder.ts). Neznana oblika id-ja: 0. */
export function byLaneAge(a: AutomationSubTrack, b: AutomationSubTrack): number {
  const x = /^auto-?(\d{13})-(\d+)$/.exec(a.id), y = /^auto-?(\d{13})-(\d+)$/.exec(b.id)
  return x && y ? Number(x[1]) - Number(y[1]) || Number(x[2]) - Number(y[2]) : 0
}

/** Ali steza sledi temu cueu: parameter clipa samo kosom svojega clipa v Areni, parameter
 *  layerja vsem clipom layerja. Stara steza kosa samo svojemu cueu. */
export function followsCue(a: AutomationSubTrack, cue: ClipCue): boolean {
  if (!followsClips(a)) return false
  if (a.clipId) return a.clipId === cue.id
  if (a.ref?.scope === 'clip' && a.ref.clipId != null) return cue.clipId === a.ref.clipId
  return true
}

// ── Clipi pod novim id-jem (Arena kompozicijo naloži znova) ──────────────────

/** Stari id clipa v Areni -> novi, iz cuejev enega layerja. `newIdOf(cue)` vrne id clipa, ki je
 *  zdaj cuejev (isto ime v njegovi reži prikazanega decka), ali undefined, ko cue ostane, kot je.
 *  Id, ki ga cuei vodijo v dva različna clipa, ni v preslikavi: dvoumno, ne ugibamo. */
export function clipRelinks(clips: ClipCue[], newIdOf: (cue: ClipCue) => number | undefined): Map<number, number> {
  const map = new Map<number, number>()
  let mixed: Set<number> | undefined
  for (const c of clips) {
    const to = newIdOf(c)
    if (to === undefined || to === c.clipId) continue
    const was = map.get(c.clipId)
    if (was !== undefined && was !== to) (mixed ??= new Set()).add(c.clipId)
    else map.set(c.clipId, to)
  }
  if (mixed) for (const id of mixed) map.delete(id)
  return map
}

/** Steze parametrov clipa gredo s clipom na njegov novi id (`ref.clipId`), v istem koraku kot
 *  cuei: sicer ne sledijo več nobenemu kosu (brez škatel, Inspector 0) in engine zanje ne pošlje
 *  nič. Čista funkcija: isto polje, ko ni kaj spremeniti, sicer novo polje z novimi stezami samo
 *  tam, kjer se id zamenja. Točke, id steze in vse ostalo ostane. */
export function relinkClipLanes(automations: AutomationSubTrack[], relinks: ReadonlyMap<number, number>): AutomationSubTrack[] {
  if (!relinks.size) return automations
  // Steza istega parametra pod novim id-jem že obstaja (npr. kos, kopiran pred ponovnim nalaganjem
  // Arene in prilepljen po njem): druge ne naredimo, engine bi vedno vzel prvo in točke druge
  // nikoli ne bi šle v Areno, brez alarma. Taka ostane na starem id-ju: osirotela, alarm (review 21. 12.).
  const key = (clipId: number, a: AutomationSubTrack) => `${clipId}|${a.kind ?? 'range'}|${JSON.stringify(a.ref!.path)}`
  const taken = new Set<string>()
  for (const a of automations) {
    if (a.ref?.scope !== 'clip' || a.ref.clipId == null || relinks.has(a.ref.clipId)) continue
    taken.add(key(a.ref.clipId, a))
  }
  let changed = false
  const next = automations.map(a => {
    const to = a.ref?.scope === 'clip' && a.ref.clipId != null ? relinks.get(a.ref.clipId) : undefined
    if (to === undefined || to === a.ref!.clipId) return a
    const k = key(to, a)
    if (taken.has(k)) return a
    taken.add(k)
    changed = true
    return { ...a, ref: { ...a.ref!, clipId: to } }
  })
  return changed ? next : automations
}

/** Steza parametra clipa, ki ji ne sledi noben cue layerja (njen clip je v Areni dobil nov id,
 *  preden so steze šle s cuei, ali pa cuejev ni več): ne riše se nad nobenim clipom. */
export function isOrphanClipLane(a: AutomationSubTrack, clips: ClipCue[]): boolean {
  return a.ref?.scope === 'clip' && a.ref.clipId != null && followsClips(a) && !clips.some(c => followsCue(a, c))
}

// ── Selitev starih stez po kosih ─────────────────────────────────────────────

const refKey = (a: AutomationSubTrack) => a.ref
  ? `${a.ref.scope}|${a.ref.clipId ?? ''}|${JSON.stringify(a.ref.path)}`
  : `osc|${a.target}`
// Kosi se združijo samo, ko jih engine igra enako: isti parameter, vrsta, vklop in "outside"
const groupKey = (a: AutomationSubTrack) =>
  `${refKey(a)}|${a.kind ?? 'range'}|${a.enabled === false ? 0 : 1}|${a.outside ?? 'release'}`

/** Stara steza brez clipId: parameter layerja, ki je sledil clipu, dobi followsClips. */
function stripClipId(a: AutomationSubTrack): AutomationSubTrack {
  const { clipId: _c, ...rest } = a
  return !a.layerBound && a.ref?.scope !== 'clip' ? { ...rest, followsClips: true } : rest
}

const withEase = (kf: Keyframe, ease: string): Keyframe => {
  const { bend: _b, seg: _s, ...rest } = kf
  return { ...rest, ease }
}

/** Točke enega kosa, kot jih je UI kazal: samo znotraj razpona njegovega cuea [lo, hi], z
 *  natančnima točkama na robovih, kjer krivulja teče čez rob. Skrite točke zunaj odpadejo. */
function contribution(lane: AutomationSubTrack, lo: number, hi: number, fps: number): FKey[] {
  const kind = lane.kind ?? 'range'
  let keys: FKey[] = lane.keyframes.map(kf => ({ f: toFrames(kf.time, fps), kf })).sort((x, y) => x.f - y.f)
  keys = cutSegmentAt(cutSegmentAt(keys, lo, kind), hi, kind)
  return keys.filter(k => k.f >= lo && k.f <= hi)
}

/** Kosi istega parametra na layerju (stare steze s clipId) združeni v eno stezo. */
function mergeLayer(lt: LayerTrack, fps: number): LayerTrack {
  const start = new Map<string, number>(), end = new Map<string, number>()
  for (const c of lt.clips) {
    const sf = toFrames(c.time, fps)
    start.set(c.id, sf)
    end.set(c.id, sf + Math.max(1, toFrames(c.duration, fps)))   // kot riše platno (laneSpans)
  }
  const groups = new Map<string, number[]>()
  lt.automations.forEach((a, i) => {
    if (!a.clipId || a.layerBound || !start.has(a.clipId)) return
    const k = groupKey(a)
    groups.set(k, [...(groups.get(k) ?? []), i])
  })
  const replace = new Map<number, AutomationSubTrack | null>()   // null = odpade (združena v vodjo)
  for (const idxs of groups.values()) {
    if (idxs.length === 1) continue
    const members = idxs.map(i => ({ i, a: lt.automations[i], sf: start.get(lt.automations[i].clipId!)!, ef: end.get(lt.automations[i].clipId!)! }))
      .sort((x, y) => x.sf - y.sf || x.i - y.i)
    const parts: FKey[][] = []
    members.forEach((m, n) => {
      // Razpon kosa sega do začetka naslednjega kosa (prekrit konec pripada naslednjemu)
      const next = members[n + 1]
      const hi = next && next.sf < m.ef ? next.sf : m.ef
      const keys = contribution(m.a, m.sf, Math.max(m.sf, hi), fps)
      if (keys.length) parts.push(keys)
    })
    const kind = members[0].a.kind ?? 'range'
    const all: FKey[] = []
    parts.forEach((keys, n) => {
      const next = parts[n + 1]
      let own = keys
      if (next) {
        const last = own[own.length - 1], first = next[0]
        if (last.f === first.f) {
          // Skupna točka na meji kosov: velja naslednji kos. Ko se vrednosti razlikujeta, ta kos
          // konča sličico prej (natančna točka, ki zadrži vrednost), kot je engine prej poslal
          const same = Math.abs(last.kf.value - first.kf.value) < 1e-6 && (last.kf.option ?? '') === (first.kf.option ?? '')
          if (same) own = keys.slice(0, -1)
          else {
            const b1 = last.f - 1
            own = cutSegmentAt(keys, b1, kind).filter(k => k.f <= b1)
            if (own.length) own = [...own.slice(0, -1), { f: own[own.length - 1].f, kf: withEase(own[own.length - 1].kf, 'hold') }]
          }
        } else {
          // Med kosoma (ali pred prvo točko naslednjega) je prej ostala zadnja poslana vrednost
          own = [...own.slice(0, -1), { f: last.f, kf: withEase(last.kf, 'hold') }]
        }
      }
      all.push(...own)
    })
    const lead = Math.min(...idxs)
    const leader = lt.automations[lead]
    const visible = members.some(m => m.a.visible !== false)
    const merged = stripClipId({ ...leader, keyframes: all.map(k => ({ ...k.kf, time: toSmpte(k.f, fps) })) })
    if (visible) delete merged.visible; else merged.visible = false
    replace.set(lead, merged)
    for (const i of idxs) if (i !== lead) replace.set(i, null)
  }
  const automations: AutomationSubTrack[] = []
  lt.automations.forEach((a, i) => {
    const r = replace.get(i)
    if (r === null) return
    automations.push(r ?? (a.clipId !== undefined ? stripClipId(a) : a))
  })
  return { ...lt, automations }
}

// Layerji, ki so že brez starih stez (pregled ob vsaki spremembi seje je tako O(layerjev))
const clean = new WeakSet<AutomationSubTrack[]>()

/** Stare steze po kosih clipa (clipId) združene v eno stezo na layer + parameter (F3a).
 *  Čista funkcija: isti show, ko ni kaj združiti, sicer nova polja samo tam, kjer se kaj spremeni.
 *  Idempotentna. Vsak kos prispeva samo točke znotraj svojega cuea (kar je UI kazal); skrite
 *  točke zunaj odpadejo. Kosi z različnim vklopom ali "outside" ostanejo ločeni. Zadnja točka
 *  kosa pred naslednjim dobi 'hold' (vmes je engine prej pustil zadnjo vrednost). */
export function mergeClipLanes(show: Show): Show {
  let changed = false
  const tracks = show.tracks.map(t => {
    if (t.type !== 'layer' && t.type !== 'group') return t
    const autos = (t as LayerTrack).automations
    if (clean.has(autos)) return t
    if (!autos.some(a => a.clipId !== undefined)) { clean.add(autos); return t }
    changed = true
    if (t.type === 'group') return { ...t, automations: autos.map(a => a.clipId !== undefined ? stripClipId(a) : a) }
    return mergeLayer(t as LayerTrack, show.frameRate)
  })
  return changed ? { ...show, tracks } : show
}
