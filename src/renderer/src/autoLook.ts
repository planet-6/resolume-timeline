// Videz avtomatizacije V3 (F3b, Gregor 8. 12.): ČRTA = LASTNIK, ŠKATLA = VEZAVA.
// - Lastnik (kaj krivulja krmili) je v slogu črte in barvi: CLIP polna 2,5 px + 13 % ploskve
//   (oranžna), LAYER črtkana 2 px 6/4 (zelena), GROUP pikčasta 2 px 2/3 (vijolična). Beseda
//   (značka CLIP / LAYER / GROUP) je vedno zraven: barva ni nikoli sama.
// - Vezava (ali gre s clipi): kar sledi clipom (parameter clipa, parameter layerja s ⛓), se riše v
//   škatlah kosov nad svojimi clipi; ⛓ krivulja med clipi s 45 %. Fiksna krivulja teče prosto.
// - Stanja: OFF siva z istim slogom in votlimi točkami, MANUAL siva + oranžna črta na vrednosti
//   Arene. Črtkanje ne pomeni več stanja.
// Platno (TimelineCanvas), glave stez (LaneHeaders) in panel Automation berejo vse od tu.
import type { AutomationSubTrack, LayerTrack, ClipCue } from '../../shared/show'
import { followsClips, followsCue } from '../../shared/clipLanes'

export type LaneOwner = 'clip' | 'layer' | 'group'

export interface OwnerStyle {
  color: string
  width: number        // debelina krivulje (px)
  dash: number[]       // vzorec črte na platnu ([] = polna)
  svgDash: string      // isti vzorec za SVG (sparkline, vzorci v menijih)
  fill: number         // prosojnost ploskve pod krivuljo (0 = brez)
  word: 'CLIP' | 'LAYER' | 'GROUP'
}

export const OWNER_STYLE: Record<LaneOwner, OwnerStyle> = {
  clip: { color: '#f2a33a', width: 2.5, dash: [], svgDash: 'none', fill: 0.13, word: 'CLIP' },
  layer: { color: '#6fd6a8', width: 2, dash: [6, 4], svgDash: '6 4', fill: 0, word: 'LAYER' },
  group: { color: '#c59cff', width: 2, dash: [2, 3], svgDash: '2 3', fill: 0, word: 'GROUP' },
}
/** Siva za OFF / MANUAL / pokvarjeno (krivulja obdrži svoj slog). */
export const DIM_COLOR = '#979797'

const isClipLane = (a: AutomationSubTrack) => a.ref ? a.ref.scope === 'clip' : !a.layerBound && !!a.clipId

/** Lastnik parametra steze. `inGroup`: steza visi pod vrstico skupine. */
export function laneOwner(a: AutomationSubTrack, inGroup = false): LaneOwner {
  if (inGroup || a.ref?.scope === 'group') return 'group'
  return isClipLane(a) ? 'clip' : 'layer'
}

/** Koliko kosov (clipov) ima steza, ki sledi clipom; 0 = ne sledi (fiksna). */
export function laneParts(lt: Pick<LayerTrack, 'clips'> | null | undefined, a: AutomationSubTrack): number {
  if (!followsClips(a) || !lt?.clips) return 0
  let n = 0
  for (const c of lt.clips) if (followsCue(a, c)) n++
  return n
}

/** Besedilo vezave v glavi in panelu: "3 parts" (clip), "⛓ 3 parts" (layer, ki sledi), "fixed". */
export function bindingText(lt: Pick<LayerTrack, 'clips'> | null | undefined, a: AutomationSubTrack, inGroup = false): string {
  if (inGroup || !followsClips(a)) return 'fixed'
  const n = laneParts(lt, a)
  const parts = `${n} ${n === 1 ? 'part' : 'parts'}`
  return laneOwner(a) === 'clip' ? parts : `⛓ ${parts}`
}

/** Kosi (cuei), nad katerimi steza velja: parameter clipa samo kosi njegovega clipa v Areni. */
export function partCues(clips: ClipCue[], a: AutomationSubTrack): number[] {
  if (!followsClips(a)) return []
  const out: number[] = []
  clips.forEach((c, i) => { if (followsCue(a, c)) out.push(i) })
  return out
}

/** Indeks steze, ki jo način A riše čez vrstico layerja / skupine: izbrana (aLane), sicer prva
 *  vidna vklopljena s točkami, sicer prva s točkami, sicer prva vidna; -1 = layer nima stez. */
export function aLaneIndex(t: { automations: AutomationSubTrack[]; aLane?: unknown }): number {
  const autos = t.automations
  if (!autos?.length) return -1
  if (typeof t.aLane === 'string') {
    const i = autos.findIndex(a => a.id === t.aLane)
    if (i >= 0) return i
  }
  let keyed = -1, visible = -1
  for (let i = 0; i < autos.length; i++) {
    const a = autos[i]
    if (a.keyframes.length && a.visible !== false && a.enabled !== false) return i
    if (keyed < 0 && a.keyframes.length) keyed = i
    if (visible < 0 && a.visible !== false) visible = i
  }
  return keyed >= 0 ? keyed : visible >= 0 ? visible : 0
}

/** Ime parametra v glavi steze: "Transform › Scale", "Blur 2 › Amount"; lastni parameter clipa /
 *  skupine z besedo lastnika ("Clip Opacity", "Group Opacity"). */
export function laneDisplayName(a: AutomationSubTrack, owner: LaneOwner): string {
  const label = a.ref?.label ?? a.name
  if (label.includes(' › ')) return label
  return owner === 'clip' ? `Clip ${label}` : owner === 'group' ? `Group ${label}` : label
}
