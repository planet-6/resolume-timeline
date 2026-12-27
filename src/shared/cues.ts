// Relations between clip cues, shared by the engine and the canvas.
import type { ClipCue } from './show'

/** Where in its media a cue starts (frames): its media start in 'edit' trim mode; a 'loop'
 *  clip always starts at the media's start. */
export const mediaStartOf = (cue: ClipCue): number => cue.trim === 'edit' ? cue.mediaStart ?? 0 : 0

/** Whether `next` carries on the picture of `prev` on the same layer: the same Resolume clip,
 *  starting where `prev` ends (within `slack` frames) and that much further into its media (an
 *  editor split). Playing over it needs no new connect, and Resolume has nothing to blend. */
export function continuesFrom(prev: ClipCue, next: ClipCue, toFrames: (smpte: string) => number, slack = 2): boolean {
  if (prev.clipId !== next.clipId) return false
  const ps = toFrames(prev.time), pd = toFrames(prev.duration), ns = toFrames(next.time)
  if (pd <= 0 || Math.abs(ns - (ps + pd)) > slack) return false
  return Math.abs(mediaStartOf(prev) + (ns - ps) - mediaStartOf(next)) <= 1
}

/** The cue fields for a trim mode: back to 'loop' also drops the media start (a loop starts at
 *  the media's start). */
export const trimModeFields = (mode: 'loop' | 'edit'): Partial<ClipCue> =>
  mode === 'loop' ? { trim: undefined, mediaStart: undefined } : { trim: 'edit' }

/** Isto ime clipa v Areni: velike in male črke ter presledki ne štejejo (clip "bild", narejen znova
 *  kot "Bild" v isti reži, je isti clip pod novim id-jem). */
export function sameClipName(a: string, b: string): boolean {
  if (a === b) return true
  const n = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
  return n(a) !== '' && n(a) === n(b)
}

/** Najdaljši prehod layerja, ki ga Arena pozna (layer.transition.duration, sekunde). */
export const XFADE_MAX_S = 10

/** Clip, iz katerega `i`-ti clip layerja reže: zadnji, ki se je začel pred njim, če še traja do
 *  njegovega začetka (ali se je končal največ `slack` sličic prej, kot TAKEOVER_FRAMES v engineu:
 *  tak clip se na koncu ne počisti, naslednji ga zamenja) ali nima konca (dolžina 0). -1 = pred
 *  njim je layer prazen. Enako v engineu in na platnu; začetke in dolžine dobi po indeksu, da nič
 *  ne razčlenjuje sam. */
export function cutBefore(n: number, startOf: (i: number) => number, durOf: (i: number) => number, i: number, slack = 2): number {
  const s = startOf(i)
  let best = -1, bestS = -Infinity
  for (let j = 0; j < n; j++) {
    if (j === i) continue
    const sj = startOf(j)
    if (sj < s && sj > bestS) { best = j; bestS = sj }
  }
  if (best < 0) return -1
  const d = durOf(best)
  return d <= 0 || bestS + d >= s - slack ? best : -1
}

/** Lastni prehod reza v sekundah (0 = oster rez), kot gre v Areno: omejen na njen največji čas.
 *  null = clip ga nima (velja prehod layerja) ali vrednost ni veljavna. */
export function xfadeSeconds(cue: ClipCue, fps: number): number | null {
  const x = cue.xfade
  if (x === undefined || !Number.isFinite(x) || x < 0 || !(fps > 0)) return null
  return Math.min(x / fps, XFADE_MAX_S)
}
