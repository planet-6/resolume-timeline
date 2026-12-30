// Zaklep (L): clipi, steze in ključi zaklenjenega layerja ali skupine se ne urejajo. Zaklep skupine velja tudi za njene
// layerje. Platno, glave stez, Inspector, AUTO-KEY in engine sprašujejo isto funkcijo.
import type { AutomationSubTrack, GroupTrack, LayerTrack, Show, Track } from './show'

export function isLocked(t: Track | null | undefined, tracks: readonly Track[]): boolean {
  if (!t || (t.type !== 'layer' && t.type !== 'group')) return false
  if (t.locked) return true
  return t.type === 'layer' && t.groupId !== undefined
    && tracks.some(g => g.type === 'group' && g.resolumeGroupId === t.groupId && !!g.locked)
}

/** Ista steza, razen polj, ki so samo pogled (skrita steza še vedno igra). */
const sameLane = (a: AutomationSubTrack, b: AutomationSubTrack) => {
  const x = a as unknown as Record<string, unknown>, y = b as unknown as Record<string, unknown>
  return a === b || Object.keys({ ...x, ...y }).every(k => k === 'visible' || k === 'color' || x[k] === y[k])
}

/** Zadnja varovalka urejanja: kar bi v zaklenjenih stezah spremenilo clipe ali avtomatizacijo, ostane, kot je bilo.
 *  Vrne tudi ime prvega takega layerja (za sporočilo). Menjava fps časov ne spremeni, samo zapis: velja za vse. */
export function keepLocked(prev: Show, next: Show): { show: Show; blocked: string | null } {
  if (next === prev || next.frameRate !== prev.frameRate) return { show: next, blocked: null }
  let blocked: string | null = null
  const was = new Map(prev.tracks.map(t => [t.id, t]))
  const tracks = next.tracks.map(t => {
    const old = was.get(t.id)
    if (!old || old === t || (t.type !== 'layer' && t.type !== 'group') || !isLocked(old, prev.tracks)) return t
    const o = old as LayerTrack | GroupTrack
    const lanes = o.automations === t.automations
      || (o.automations.length === t.automations.length && o.automations.every((a, i) => sameLane(a, t.automations[i])))
    const clips = t.type !== 'layer' || (o as LayerTrack).clips === t.clips
    if (lanes && clips) return t
    blocked ??= t.name
    return { ...t, automations: lanes ? t.automations : o.automations, ...(t.type === 'layer' ? { clips: (o as LayerTrack).clips } : {}) } as Track
  })
  return { show: blocked === null ? next : { ...next, tracks }, blocked }
}
