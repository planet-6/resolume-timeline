import type { Show } from './show'
import { isTempoMap } from './tempo'

export type RundownEntry = ShowEntry | BreakEntry

export interface ShowEntry {
  id: string
  type: 'show'
  show: Show
  filePath: string | null
  dirty: boolean
  color: string
  notes: string
}

export interface BreakEntry {
  id: string
  type: 'break'
  label: string
  duration: string   // SMPTE estimated duration for display
  color: string
  notes: string
}

// Serialized format saved to .concert.json — no embedded Show data
export interface ConcertFile {
  version: 1
  name: string
  entries: ConcertFileEntry[]
}

export interface ConcertFileEntry {
  id: string
  type: 'show' | 'break'
  filePath?: string | null
  label?: string
  duration?: string
  color: string
  notes: string
}

export interface LoadedConcert {
  name: string
  filePath: string
  entries: ConcertFileEntry[]
  shows: Record<string, Show>   // keyed by entry id
}

// Times the engine and the UI parse without checks (a missing one would throw mid-render or
// in the engine's tick, on every device that gets the session)
const SMPTE = /^\d{1,3}:\d{1,2}:\d{1,2}:\d{1,3}$/
const isTime = (t: unknown) => typeof t === 'string' && SMPTE.test(t)
const isKeys = (k: unknown) => Array.isArray(k) && k.every((kf: any) => kf && isTime(kf.time) && Number.isFinite(kf.value))
const isLanes = (a: unknown) => Array.isArray(a) && a.every((l: any) => l && typeof l.id === 'string' && isKeys(l.keyframes))
// xfade (lastni prehod reza) tu ne preverjamo: neveljavna vrednost (null iz NaN v JSON) bi zavrnila
// cel timeline, engine pa jo že sam prezre (xfadeSeconds vrne null, rez dobi prehod layerja)
const isClips = (c: unknown) => Array.isArray(c) && c.every((x: any) => x && isTime(x.time) && isTime(x.duration))
const isCues = (c: unknown) => Array.isArray(c) && c.every((x: any) => x && isTime(x.time))
// Each kind of track with the arrays the engine walks without checks. Steza, ki je že prestala,
// se ne preverja znova (F2: objekti se ne spreminjajo na mestu, delte ohranijo nespremenjene;
// gost show je bil ob vsaki spremembi seje celoten pregled)
const validTracks = new WeakSet<object>()
const isTrack = (t: any) => {
  if (t && typeof t === 'object' && validTracks.has(t)) return true
  const ok = !!t && typeof t.id === 'string' && (
    t.type === 'layer' ? isClips(t.clips) && isLanes(t.automations)
    : t.type === 'group' ? isLanes(t.automations)
    : t.type === 'trigger' ? isCues(t.events)
    : t.type === 'automation' ? isKeys(t.keyframes)
    : false)
  if (ok) validTracks.add(t)
  return ok
}

/** A timeline the engine and the UI can run: tracks, clips, cues, lanes and keys with valid times. */
export function isValidShow(s: any): s is Show {
  return !!s && typeof s === 'object' && Number.isFinite(s.frameRate) && s.frameRate >= 1 && s.frameRate <= 120 &&
    !!s.clock && typeof s.clock === 'object' && !!s.resolume && typeof s.resolume.host === 'string' &&
    Number.isFinite(s.resolume.oscPort) && Number.isFinite(s.resolume.restPort) &&
    Array.isArray(s.markers) && s.markers.every((m: any) => m && isTime(m.time)) &&
    (s.tempoMap === undefined || isTempoMap(s.tempoMap, isTime)) &&
    Array.isArray(s.tracks) && s.tracks.every(isTrack)
}

/** Timeline iz datoteke: seznam markerjev, ki ga ročno urejena ali tuja datoteka nima, je prazen
 *  (okno ga bere brez preverjanja). Nič drugega se ne dopolnjuje. */
export const fillShow = (s: any): any => s && typeof s === 'object' && s.markers == null ? { ...s, markers: [] } : s

/** Dolžina premora: 20 (minute), 20:00, 1:20:00 ali s sličicami; null = ni čas. */
export function breakDuration(raw: string): string | null {
  const p = raw.trim().split(/[:;]/)
  if (p.length > 4 || !p.every(x => /^\d{1,3}$/.test(x))) return null
  const n = p.map(Number)
  const [h, m, s, f] = n.length === 4 ? n : n.length === 3 ? [...n, 0] : [0, n[0], n[1] ?? 0, 0]
  if (s > 59 || f > 99 || h > 99 || (n.length > 2 && m > 59)) return null
  return [h + Math.floor(m / 60), m % 60, s, f].map(x => String(x).padStart(2, '0')).join(':')
}

/** Vnosi rundowna iz datoteke ali seje: polja, brez katerih bi se kartica ali show view sesula,
 *  dobijo privzeto vrednost. Poln vnos ostane isti objekt. */
export function fillEntries(entries: unknown): unknown {
  if (!Array.isArray(entries)) return entries
  return entries.map((e: any) => {
    if (!e || typeof e !== 'object') return e
    const need: Record<string, unknown> = e.type === 'break'
      ? { label: 'Break', duration: '00:20:00:00', color: '#333333', notes: '' }
      : { color: '#56636e', notes: '' }
    // Starejše verzije so dolžino premora shranile, kot je bila vpisana (45:00)
    if (e.type === 'break' && typeof e.duration === 'string') need.duration = breakDuration(e.duration) ?? need.duration
    const missing = Object.entries(need).filter(([k]) => typeof e[k] !== 'string' || (k === 'duration' && !isTime(e[k])))
    const show = e.type === 'show' ? fillShow(e.show) : undefined
    return missing.length || show !== e.show ? { ...e, ...Object.fromEntries(missing), ...(show !== e.show ? { show } : {}) } : e
  })
}

/** Zakaj rundowna iz datoteke ni mogoče odpreti: katera pesem je poškodovana. null = je v redu. */
export function rundownProblem(entries: unknown): string | null {
  if (!Array.isArray(entries) || !entries.length) return 'there are no timelines in it'
  const i = entries.findIndex(e => !isValidRundown([e]))
  if (i < 0) return null
  const e = entries[i] as any, name = e?.type === 'show' && typeof e.show?.name === 'string' ? ` ("${e.show.name}")` : ''
  return `entry ${i + 1}${name} is damaged`
}

/** A rundown read from storage or another UI can be used: entries with ids, valid shows. */
export function isValidRundown(rundown: unknown): rundown is RundownEntry[] {
  return Array.isArray(rundown) && rundown.length > 0 && rundown.every((e: any) =>
    e && typeof e.id === 'string' && (e.type === 'break' || (e.type === 'show' && isValidShow(e.show))))
}

/** Song number of a rundown entry, as the band counts: timelines 01, 02, 03…, breaks none ('—').
 *  Counting breaks made "load 03" mean the second song. */
export function songNumber(rundown: RundownEntry[], idx: number): string {
  if (rundown[idx]?.type !== 'show') return '—'
  let n = 0
  for (let i = 0; i <= idx; i++) if (rundown[i].type === 'show') n++
  return String(n).padStart(2, '0')
}

export const songCount = (rundown: RundownEntry[]) => rundown.filter(e => e.type === 'show').length

/** Konec vsebine v sličicah (0 = prazen timeline): zadnji clip ali zvok, kot na preglednem traku in pri
 *  REMAINING, ne nastavljena dolžina timelinea (ta je bila 1:00, trak 0:50). Tudi kartice v SETUP. */
export function contentEndFrames(sh: Show): number {
  const fps = sh.frameRate, toF = (t: string) => { const [h, m, s, f] = t.split(':').map(Number); return ((h * 60 + m) * 60 + s) * fps + f }
  let end = 0
  for (const t of sh.tracks) if (t.type === 'layer') for (const c of t.clips) end = Math.max(end, toF(c.time) + toF(c.duration))
  const a = sh.audioTrack
  if (a?.duration) end = Math.max(end, toF(a.startOffset ?? '00:00:00:00') + Math.round(a.duration * fps))
  return end
}
