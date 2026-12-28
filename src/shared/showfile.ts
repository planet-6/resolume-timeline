// Showfile: one file with every timeline of a show (and the breaks between them), saved by
// the user or by autosave. Timelines are no longer saved one by one; a single timeline can be
// exported / imported as a .json file.
import { isValidRundown, type RundownEntry } from './concert'
import type { Show } from './show'

export const SHOWFILE_EXT = 'rtshow'
export const SHOWFILE_FORMAT = 'resolume-timeline-showfile'

/** Which showfile the session is: its name (shown and used as the file name), where it is
 *  saved (null = not yet) and whether every change is saved automatically. */
export interface ShowfileMeta {
  name: string        // '' = not named yet: the Resolume composition's name is used
  path: string | null
  autosave: boolean
  settings?: ProjectSettings   // missing in older showfiles / sessions: taken from a timeline
}

/** An LTC input: audio device, 0-based channel, and what is added to its timecode ("+00:00:00:05", see
 *  shared/ltcFollow.ts; missing = none). */
export interface LtcInputSettings { device?: string; channel: number; offset?: string }

/** What the whole showfile shares, set once per project (⚙ Project settings): where Resolume
 *  is, the LTC inputs and the audio output of this rig, and how cues and LTC behave. Each
 *  timeline keeps only its own clock (which input it follows, its start TC, fps, freewheel). */
export interface ProjectSettings {
  resolume: { host: string; oscPort: number; restPort: number }
  ltcA: LtcInputSettings    // SMPTE A input
  ltcB: LtcInputSettings    // SMPTE B input
  // Izhod zvočne steze. off = "No output" (zvok naložen, valovna oblika vidna, nič ne zveni).
  // playInShow: v SHOW načinu zvok igra samo, če je to vklopljeno (privzeto utišan)
  audioOut: { device?: string; left: number; right: number; off?: boolean; playInShow?: boolean }
  deckReturn: boolean   // after a cue from another deck, Resolume shows the previous deck again
  followTc: boolean     // incoming LTC selects the timeline whose start TC it belongs to
}

export const DEFAULT_SETTINGS: ProjectSettings = {
  resolume: { host: '127.0.0.1', oscPort: 7000, restPort: 8080 },
  ltcA: { channel: 0 }, ltcB: { channel: 0 }, audioOut: { left: 0, right: 1 },
  deckReturn: true, followTc: false,
}

/** Nastavitve iz datoteke ali seje, dopolnjene s privzetimi (F5: manjkajoč ltcA / ltcB je sesul
 *  celo okno). Isti objekt, ko nič ne manjka, da se memo ne podre. */
export function completeSettings(s: Partial<ProjectSettings> | null | undefined): ProjectSettings | null {
  if (!s) return null
  const d = DEFAULT_SETTINGS
  const ok = s.resolume && s.ltcA && s.ltcB && s.audioOut && typeof s.deckReturn === 'boolean' && typeof s.followTc === 'boolean'
  if (ok) return s as ProjectSettings
  return {
    ...d, ...s,
    resolume: { ...d.resolume, ...(s.resolume ?? {}) },
    ltcA: { ...d.ltcA, ...(s.ltcA ?? {}) }, ltcB: { ...d.ltcB, ...(s.ltcB ?? {}) },
    audioOut: { ...d.audioOut, ...(s.audioOut ?? {}) },
    deckReturn: s.deckReturn ?? d.deckReturn, followTc: s.followTc ?? d.followTc,
  }
}

/** Settings of an older showfile: what its timeline had (they were stored per timeline). */
export function settingsFromShow(show: Show | null | undefined, followTc = false): ProjectSettings {
  if (!show) return { ...DEFAULT_SETTINGS, followTc }
  const c = show.clock
  return {
    resolume: { host: show.resolume?.host || '127.0.0.1', oscPort: show.resolume?.oscPort || 7000, restPort: show.resolume?.restPort || 8080 },
    ltcA: { device: c.ltcDeviceA ?? c.ltcDevice, channel: c.ltcChannelA ?? 0 },
    ltcB: { device: c.ltcDeviceB, channel: c.ltcChannelB ?? 0 },
    audioOut: { device: c.audioOutputDevice, left: c.audioOutputChannelL ?? 0, right: c.audioOutputChannelR ?? 1 },
    deckReturn: show.deckReturn !== false,
    followTc,
  }
}

/** A timeline as the engine and the decoders run it: with the project's rig settings. */
export function withProject(show: Show, p: ProjectSettings): Show {
  return {
    ...show,
    resolume: { ...show.resolume, host: p.resolume.host, oscPort: p.resolume.oscPort, restPort: p.resolume.restPort },
    clock: {
      ...show.clock,
      ltcDeviceA: p.ltcA.device, ltcChannelA: p.ltcA.channel, ltcDevice: p.ltcA.device,
      ltcDeviceB: p.ltcB.device, ltcChannelB: p.ltcB.channel,
      audioOutputDevice: p.audioOut.device, audioOutputChannelL: p.audioOut.left, audioOutputChannelR: p.audioOut.right,
    },
    deckReturn: p.deckReturn,
  }
}

export interface ShowfileData {
  format: typeof SHOWFILE_FORMAT
  version: 1
  name: string
  composition?: string   // Resolume composition it was made for (informative)
  savedAt: number
  activeId: string
  autosave: boolean
  settings?: ProjectSettings
  entries: RundownEntry[]
}

// Per-timeline file state belongs to the old model (a file per timeline)
const clean = (e: RundownEntry): RundownEntry =>
  e.type === 'show' ? { ...e, filePath: null, dirty: false } : e

export function showfileData(meta: ShowfileMeta, name: string, rundown: RundownEntry[], activeId: string, composition?: string): ShowfileData {
  return {
    format: SHOWFILE_FORMAT, version: 1, name,
    ...(composition ? { composition } : {}),
    savedAt: Date.now(), activeId, autosave: meta.autosave,
    ...(meta.settings ? { settings: meta.settings } : {}), entries: rundown.map(clean),
  }
}

/** What counts as a change to the showfile (the active timeline and save time don't).
 *  Zgoščena vrednost vsebine (F2, 7. 12. 2026): prej JSON celotnega rundowna ob vsakem urejanju
 *  (gost show 4,9 MB, 6-14 ms). Zdaj ima vsak objekt svojo vrednost, predpomnjeno po identiteti
 *  (urejanje naredi nove objekte samo za spremenjene dele), zato se izračuna samo spremenjeno. */
export function showfileKey(name: string, rundown: RundownEntry[], settings?: ProjectSettings): string {
  let h = mix(hashStr(name), rundown.length)
  for (const e of rundown) h = mix(h, e.type === 'show' ? hashShowEntry(e as unknown as Record<string, unknown>) : hashOf(e))
  h = mix(h, settings ? hashOf(settings) : 0)
  return `${rundown.length}:${(h >>> 0).toString(36)}:${(hashOf(rundown.map(e => e.id)) >>> 0).toString(36)}`
}

/** Zgoščena vrednost vsega (tudi pogleda: odprte steze), za kopijo za obnovitev. */
export const rundownViewKey = (rundown: RundownEntry[]): string => (hashOf(rundown) >>> 0).toString(36)

// ── Zgoščena vrednost vsebine (kot JSON.stringify: ključi z undefined ne štejejo) ─────────────

const SHOW_ENTRY_SKIP = new Set(['filePath', 'dirty', 'show'])   // kot clean(): stanje datoteke ni vsebina
// Pogled, ne vsebina (F2d): odprte / zaprte steze layerja, zložena skupina in vidnost stez se
// shranijo s showfileom, a sami ne pomenijo neshranjenih sprememb (Unsaved). Format je isti.
// F3b: aLane = krivulja, ki jo način A riše čez vrstico (izbira v glavi layerja).
const TRACK_VIEW_SKIP = new Set(['expanded', 'collapsed', 'aLane', 'automations'])
const LANE_VIEW_SKIP = new Set(['visible'])
const contentCache = new WeakMap<object, number>()
const SHOW_SKIP = new Set(['tracks'])
function hashShowEntry(e: Record<string, unknown>): number {
  let h = hashObj(e, SHOW_ENTRY_SKIP)
  const sh = e.show as Record<string, unknown> | undefined
  if (sh && typeof sh === 'object') {
    h = mix(mix(h, hashStr('show')), cachedContent(sh, () => {
      let sx = hashObj(sh, SHOW_SKIP)
      if (Array.isArray(sh.tracks)) sx = mix(mix(sx, hashStr('tracks')), hashTracksContent(sh.tracks))
      return sx
    }))
  }
  return h
}
function hashTracksContent(tracks: unknown[]): number {
  let h = mix(0x3d4d51cb, tracks.length)
  for (const t of tracks) h = mix(h, cachedContent(t, () => {
    const o = t as Record<string, unknown>
    let th = hashObj(o, TRACK_VIEW_SKIP)
    const autos = o.automations
    if (Array.isArray(autos)) {
      let ah = mix(0x3d4d51cb, autos.length)
      for (const a of autos) ah = mix(ah, cachedContent(a, () => hashObj(a as Record<string, unknown>, LANE_VIEW_SKIP)))
      th = mix(mix(th, hashStr('automations')), ah)
    }
    return th
  }))
  return h
}
function cachedContent(v: unknown, fn: () => number): number {
  if (!v || typeof v !== 'object') return hashOf(v)
  const hit = contentCache.get(v)
  if (hit !== undefined) return hit
  const h = fn()
  contentCache.set(v, h)
  return h
}
const hashCache = new WeakMap<object, number>()

const mix = (h: number, v: number) => {
  h = Math.imul(h ^ v, 0x5bd1e995)
  return (h ^ (h >>> 15)) | 0
}
function hashStr(s: string): number {
  let h = 0x811c9dc5 ^ s.length
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return h | 0
}
function hashOf(v: unknown): number {
  if (v === null) return 0x1234567
  switch (typeof v) {
    case 'string': return hashStr(v)
    case 'number': return hashStr(String(v)) ^ 0x2a
    case 'boolean': return v ? 0x7f1 : 0x7f0
    case 'object': {
      const hit = hashCache.get(v as object)
      if (hit !== undefined) return hit
      const h = Array.isArray(v) ? hashArr(v) : hashObj(v as Record<string, unknown>)
      hashCache.set(v as object, h)
      return h
    }
    default: return 0x55   // undefined, funkcije (JSON jih izpusti)
  }
}
function hashArr(a: unknown[]): number {
  let h = mix(0x3d4d51cb, a.length)
  for (const x of a) h = mix(h, hashOf(x))
  return h
}
function hashObj(o: Record<string, unknown>, skip?: Set<string>): number {
  let h = 0x6c8e9cf5
  for (const k of Object.keys(o)) {
    const v = o[k]
    if (v === undefined || typeof v === 'function' || skip?.has(k)) continue
    h = mix(mix(h, hashStr(k)), hashOf(v))
  }
  return h
}

export function isShowfile(d: any): d is ShowfileData {
  return d?.format === SHOWFILE_FORMAT && isValidRundown(d.entries)
}

/** File name for a showfile name: what macOS / Windows accept. */
export function showfileFileName(name: string): string {
  const base = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+/, '').trim().slice(0, 120)
  return `${base || 'Showfile'}.${SHOWFILE_EXT}`
}
