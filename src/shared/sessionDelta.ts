// Session changes travel as deltas: a timeline or break that didn't change is sent as its id only
// ({ id, same: true }) and the receiver takes its own copy from the revision the change was made
// on. A dense timeline is megabytes of JSON; before this an edit of another timeline, SHOW mode or
// a timeline switch sent all of it to the engine and from there to every tablet.
// A receiver without that revision (it missed a change, it just connected) reads the whole
// session instead (sessionGet), as it did before.
import type { RundownEntry } from './concert'

export interface SameEntry { id: string; same: true }

export const isSame = (e: unknown): e is SameEntry =>
  !!e && typeof e === 'object' && (e as SameEntry).same === true && typeof (e as SameEntry).id === 'string'

/** The rundown to send: entries that are the base's own objects (unchanged: edits always make
 *  new ones) go as references. No base: everything in full. */
export function deltaRundown(rundown: RundownEntry[], base: RundownEntry[] | null): (RundownEntry | SameEntry)[] {
  if (!base) return rundown
  const byId = new Map(base.map(e => [e.id, e]))
  return rundown.map(e => byId.get(e.id) === e ? { id: e.id, same: true } : e)
}

/** The whole rundown from what was sent and the base it was made on; null when it refers to an
 *  entry the base doesn't have (or there is no base): read the whole session then. */
export function applyDelta(sent: unknown, base: RundownEntry[] | null | undefined): RundownEntry[] | null {
  if (!Array.isArray(sent)) return null
  if (!sent.some(isSame)) return sent as RundownEntry[]
  if (!base) return null
  const byId = new Map(base.map(e => [e.id, e]))
  const out: RundownEntry[] = []
  for (const e of sent) {
    if (!isSame(e)) { out.push(e as RundownEntry); continue }
    const b = byId.get(e.id)
    if (!b) return null
    out.push(b)
  }
  return out
}
