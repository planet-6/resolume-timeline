// Vrstni red stez layerja / skupine v levem stolpcu (27. 12. 2026): vrstica se prestavi gor ali dol
// znotraj svojega layerja. Vrstni red je vrstni red `automations`, zato gre v showfile, na tablice in v
// undo kot vsaka druga sprememba. Predvajanja ne spremeni: engine stezo izbere po času, ob izenačenju
// po id-ju (Scheduler.considerLane).
import type { AutomationSubTrack, LayerTrack } from '../../shared/show'
import { laneLeaders } from './laneMerge'
import { aLaneIndex } from './autoLook'

type Lanes = Pick<LayerTrack, 'automations'> & { aLane?: string }

/** Vidne vrstice po vrsti, vsaka z id-jem svoje vodilne steze (združene steze clipov so ena vrstica). */
export function laneRows(t: Pick<LayerTrack, 'automations'>): string[] {
  const lead = laneLeaders(t)
  return t.automations.filter(a => a.visible !== false && lead.get(a.id) === a.id).map(a => a.id)
}

/** Vrstica `row` pred vrstico `before` (null = na konec). Združene steze gredo skupaj, v svojem vrstnem
 *  redu, da vodja vrstice (in z njim njena višina) ostane isti. Brez spremembe vrne isti objekt. */
export function moveLaneRow<T extends Lanes>(t: T, row: string, before: string | null): T {
  if (row === before) return t
  const lead = laneLeaders(t)
  const blocks = new Map<string, AutomationSubTrack[]>()
  for (const a of t.automations) {
    const k = lead.get(a.id) ?? a.id
    const b = blocks.get(k)
    if (b) b.push(a); else blocks.set(k, [a])
  }
  const shown = laneRows(t), at = shown.indexOf(row)
  if (at < 0 || (before !== null && !blocks.has(before)) || (shown[at + 1] ?? null) === before) return t
  const keys = [...blocks.keys()].filter(k => k !== row)
  // Na konec: za zadnjo vidno vrstico (skrite steze na koncu ostanejo, kjer so)
  const last = shown.filter(k => k !== row).at(-1)
  keys.splice(before !== null ? keys.indexOf(before) : last ? keys.indexOf(last) + 1 : keys.length, 0, row)
  const automations = keys.flatMap(k => blocks.get(k)!)
  const next = { ...t, automations }
  // Način A brez izbrane krivulje kaže prvo stezo: naj ostane ista
  const shownA = t.automations[aLaneIndex(t)]
  if (shownA && automations[aLaneIndex(next)]?.id !== shownA.id) next.aLane = shownA.id
  return next
}
