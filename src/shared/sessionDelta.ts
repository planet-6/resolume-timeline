// Session changes travel as deltas: a timeline or break that didn't change is sent as its id only
// ({ id, same: true }) and the receiver takes its own copy from the revision the change was made
// on. A dense timeline is megabytes of JSON; before this an edit of another timeline, SHOW mode or
// a timeline switch sent all of it to the engine and from there to every tablet.
// A receiver without that revision (it missed a change, it just connected) reads the whole
// session instead (sessionGet), as it did before.
//
// Od 7. 12. 2026 tudi znotraj spremenjenega timelinea (F2): steze, clipi in lane, ki so ostali isti
// objekti (urejanje vedno naredi nove samo za spremenjene), gredo kot sklic na id. Urejanje ene
// točke na gostem timelineu je bilo 4,5 MB do vsake tablice, zdaj je to samo ta lane. Prejemnik
// nespremenjene objekte vzame iz svoje kopije, zato ostanejo isti objekti tudi pri njem (WeakMap
// predpomnilniki ostanejo veljavni).
//
// Oblika (ključi z $ v podatkih ne obstajajo):
//   { $o: { ključ: vrednost | delta }, $keys: [vsi ključi po vrsti], $id?: id elementa v arrayu }
//       objekt, ki se razlikuje: v $o samo spremenjeni ključi, ostali iz osnove
//   { $a: [ element | { $r: id } | objekt-delta z $id ] }   array objektov z id
import type { RundownEntry } from './concert'

export interface SameEntry { id: string; same: true }

export const isSame = (e: unknown): e is SameEntry =>
  !!e && typeof e === 'object' && (e as SameEntry).same === true && typeof (e as SameEntry).id === 'string'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const withIds = (a: unknown[]) => a.every(x => isObj(x) && typeof x.id === 'string')
const isObjDelta = (v: unknown): v is { $o: Obj; $keys: string[]; $id?: string } =>
  isObj(v) && isObj(v.$o) && Array.isArray(v.$keys)
const isArrDelta = (v: unknown): v is { $a: unknown[] } => isObj(v) && Array.isArray(v.$a)

// Globina: vnos → show → tracks → steza → automations / clips → lane / cue → keyframes
const DEPTH = 8

function encode(cur: unknown, base: unknown, depth: number): unknown {
  if (depth <= 0 || cur === base || base == null) return cur
  if (Array.isArray(cur) && Array.isArray(base)) {
    if (!cur.length || !withIds(cur) || !withIds(base)) return cur
    const byId = new Map((base as Obj[]).map(x => [x.id as string, x]))
    let saved = false
    const out = (cur as Obj[]).map(x => {
      const b = byId.get(x.id as string)
      if (b === x) { saved = true; return { $r: x.id } }
      if (!b) return x
      const e = encode(x, b, depth - 1)
      if (isObjDelta(e)) { saved = true; return { ...e, $id: x.id } }
      return x
    })
    return saved ? { $a: out } : cur
  }
  if (isObj(cur) && isObj(base)) {
    const keys = Object.keys(cur).filter(k => cur[k] !== undefined)   // JSON jih tako ali tako izpusti
    const o: Obj = {}
    let same = 0
    for (const k of keys) {
      if (cur[k] === base[k]) same++
      else o[k] = encode(cur[k], base[k], depth - 1)
    }
    return same ? { $o: o, $keys: keys } : cur
  }
  return cur
}

class Missing extends Error {}
const need = <T>(v: T | undefined): T => { if (v === undefined) throw new Missing(); return v }

function decode(e: unknown, base: unknown): unknown {
  if (isObjDelta(e)) {
    if (!isObj(base)) throw new Missing()
    const out: Obj = {}
    for (const k of e.$keys) {
      if (k in e.$o) out[k] = decode(e.$o[k], base[k])
      else out[k] = need(base[k])   // ključ, ki ga osnova nima: prejemnik ima drugo osnovo, celo branje
    }
    return out
  }
  if (isArrDelta(e)) {
    if (!Array.isArray(base)) throw new Missing()
    const byId = new Map((base as Obj[]).map(x => [x?.id as string, x]))
    return e.$a.map(x => {
      if (isObj(x) && typeof x.$r === 'string') return need(byId.get(x.$r))
      if (isObjDelta(x) && typeof x.$id === 'string') return decode(x, need(byId.get(x.$id)))
      return x
    })
  }
  return e
}

/** The rundown to send: entries that are the base's own objects (unchanged: edits always make
 *  new ones) go as references, changed ones as deltas of their changed parts. No base: everything
 *  in full. */
export function deltaRundown(rundown: RundownEntry[], base: RundownEntry[] | null): unknown[] {
  if (!base) return rundown
  const byId = new Map(base.map(e => [e.id, e]))
  return rundown.map(e => {
    const b = byId.get(e.id)
    if (b === e) return { id: e.id, same: true }
    if (!b || b.type !== e.type) return e
    const d = encode(e, b, DEPTH)
    return isObjDelta(d) ? { ...d, $id: e.id } : e
  })
}

/** The whole rundown from what was sent and the base it was made on; null when it refers to
 *  something the base doesn't have (or there is no base): read the whole session then. */
export function applyDelta(sent: unknown, base: RundownEntry[] | null | undefined): RundownEntry[] | null {
  if (!Array.isArray(sent)) return null
  if (!sent.some(e => isSame(e) || isObjDelta(e))) return sent as RundownEntry[]
  if (!base) return null
  const byId = new Map(base.map(e => [e.id, e]))
  try {
    return sent.map(e => {
      if (isSame(e)) return need(byId.get(e.id))
      if (isObjDelta(e) && typeof e.$id === 'string') return decode(e, need(byId.get(e.$id))) as RundownEntry
      return e as RundownEntry
    })
  } catch (err) {
    if (err instanceof Missing) return null
    throw err
  }
}

// ── En timeline (show) do enginea (F2): urejanje pošlje samo spremenjene steze / lane ────────

/** Show glede na zadnjega poslanega: delta ali cel, kadar ni nič skupnega. */
export function deltaShow(cur: unknown, base: unknown): unknown {
  return encode(cur, base, DEPTH - 1)
}

/** Show iz delte in prejemnikove kopije zadnjega; null = delta se nanaša na nekaj, česar ni. */
export function applyShowDelta(sent: unknown, base: unknown): unknown | null {
  try { return decode(sent, base) } catch (err) {
    if (err instanceof Missing) return null
    throw err
  }
}
