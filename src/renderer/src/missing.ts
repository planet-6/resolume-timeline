// What the timeline expects in Arena and Arena no longer has: cues whose clip slot is empty, and
// timeline layers / groups that are gone. Checked against the composition the app last read, so
// the programmer sees it the night before (editor, health bar) and the operator at showtime
// (show view). Resolume shows one deck at a time: a cue of another deck can't be checked and
// counts as fine. A slot that holds a clip still fires it (ids change when Arena reloads the
// composition), so only an empty slot without the cue's clip on the layer counts as gone.
import { createContext } from 'react'
import type { GroupTrack, LayerTrack, Show, Track } from '../../shared/show'
import { rv, type ResolumeComposition } from '../../shared/resolume'
import { sameClipName } from '../../shared/cues'
import { decksOf, deckOfCue } from './decks'

export interface Missing {
  cues: ReadonlySet<string>   // cue ids
  clips: string[]             // "L2 NEWS - VIA", one per clip and layer
  changed: string[]           // the slot holds another clip: "L1 NEWS - VIA 2 → TopShop - VIA"
  tracks: string[]            // layers / groups not in Arena (only those with clips or lanes)
  foreign: string | null      // Arena has another composition open (its name): none of the timeline's layers are in it
}

export const NO_MISSING: Missing = { cues: new Set(), clips: [], changed: [], tracks: [], foreign: null }

/** Steza z vsebino (clipi ali steze avtomatizacije). Prazna steza nima česa poslati, zato ni opozorilo. */
export function trackHasContent(t: Track): boolean {
  if (t.type === 'layer') return (t as LayerTrack).clips.length > 0 || (t as LayerTrack).automations.length > 0
  if (t.type === 'group') return (t as GroupTrack).automations.length > 0
  return false
}

/** Arena ima odprto drugo kompozicijo: timeline ima layerje z vsebino, Arena pa nobenega od
 *  njegovih layerjev ali skupin (id-ji layerjev ostanejo v kompoziciji, tudi ko jo Arena znova
 *  naloži). Vrne ime kompozicije, sicer null. Timeline brez vsebine sprejme katero koli. */
export function foreignComposition(show: Show, comp: ResolumeComposition | null): string | null {
  const layers = (comp?.layers ?? []).filter(Boolean)
  if (!comp || !layers.length) return null
  const known = show.tracks.filter(t => t.type === 'layer' || t.type === 'group')
  if (!known.some(trackHasContent)) return null
  const layerIds = new Set(layers.map(l => l.id))
  const groupIds = new Set((comp.layergroups ?? []).filter(Boolean).map(g => g.id))
  const anyHere = known.some(t => t.type === 'layer'
    ? layerIds.has((t as LayerTrack).resolumeLayerId)
    : groupIds.has((t as GroupTrack).resolumeGroupId))
  return anyHere ? null : (rv((comp as any).name, '') || 'another composition')
}

/** Cue ids on an empty slot, for the show view's parts (App provides them; the mini window has none). */
export const MissingCues = createContext<ReadonlySet<string>>(NO_MISSING.cues)

export function missingOf(show: Show, comp: ResolumeComposition | null): Missing {
  if (!comp) return NO_MISSING
  // Druga kompozicija: eno opozorilo namesto seznama vseh layerjev
  const foreign = foreignComposition(show, comp)
  if (foreign) return { ...NO_MISSING, foreign }
  const decks = decksOf(comp)
  const shown = decks.find(d => d.selected)
  const cues = new Set<string>()
  const clips = new Set<string>()
  const changed = new Set<string>()
  const tracks: string[] = []
  // Clip na drugem layerju prikazanega decka: ni izgubljen, ampak prestavljen (svoje opozorilo, followLayer.ts)
  const onLayer = new Map<number, number>()
  for (const l of comp.layers ?? []) for (const s of l?.clips ?? []) if (s?.id != null && rv(s.connected as any, '') !== 'Empty') onLayer.set(s.id, l.id)
  for (const t of show.tracks) {
    if (t.type === 'group') {
      if ((t as GroupTrack).resolumeGroupIndex < 1 && trackHasContent(t)) tracks.push(t.name)
      continue
    }
    if (t.type !== 'layer') continue
    const lt = t as LayerTrack
    if (lt.resolumeLayerIndex < 1) { if (trackHasContent(lt)) tracks.push(lt.name); continue }
    const layer = (comp.layers ?? []).find(l => l?.id === lt.resolumeLayerId)
    if (!layer) continue
    const slots = layer.clips ?? []
    for (const c of lt.clips) {
      const deck = deckOfCue(decks, c)
      if (deck && shown && deck.id !== shown.id) continue
      if (slots.some(s => s?.id === c.clipId && rv(s.connected as any, '') !== 'Empty')) continue
      if (onLayer.has(c.clipId)) { cues.add(c.id); continue }
      const slot = slots[c.clipIndex - 1]
      if (slot && rv(slot.connected as any, '') !== 'Empty') {
        // Another clip in the slot (the same name under a new id is relinked by App's layer sync):
        // it fires that one
        const now = rv(slot.name, '')
        if (c.clipName && !sameClipName(now, c.clipName)) changed.add(`L${lt.resolumeLayerIndex} ${c.clipName} → ${now || `slot ${c.clipIndex}`}`)
        continue
      }
      cues.add(c.id)
      clips.add(`L${lt.resolumeLayerIndex} ${c.clipName || `slot ${c.clipIndex}`}`)
    }
  }
  return cues.size || tracks.length || changed.size ? { cues, clips: [...clips], changed: [...changed], tracks, foreign: null } : NO_MISSING
}

/** The same result as the last one when nothing changed: stable props for the canvas. */
export function missingKey(m: Missing): string {
  return JSON.stringify([[...m.cues], m.clips, m.changed, m.tracks, m.foreign])
}
