// Združene steze clipov (F8): avtomatizacija istega parametra na različnih clipih layerja (npr.
// Opacity clipa A in Opacity clipa B) je bila steza za vsak clip, vsaka 76 px z enim kratkim
// odsekom. Zdaj se taki stezi narišeta v eni vrstici, vsaka nad svojimi clipi (kot ovojnice
// clipov v Abletonu). Podatki ostanejo ločeni: vsaka steza še vedno pripada svojemu clipu.
// F3a: kosi istega clipa imajo eno stezo (mergeClipLanes), zato vrstica združi samo steze
// različnih clipov; za kose enega clipa je to že ena vrstica.
//
// "Vodja" skupine je prva vidna steza v vrstnem redu layerja; ostale dobijo njegovo vrstico.
import type { AutomationSubTrack, LayerTrack, ClipCue, ParamRef } from '../../shared/show'
import { sameRef } from '../../shared/paramTree'
import { byLaneAge, followsClips, followsCue } from '../../shared/clipLanes'
import { smpteToFrames } from './components/timeUtils'

/** Kos clipa (cue) layerja pod sličico f; pri parametru clipa samo kos istega clipa v Areni. */
export function cueAtFrame(clips: ClipCue[] | undefined, f: number, fps: number, resolumeClipId?: number): ClipCue | undefined {
  return clips?.find(c => {
    if (resolumeClipId !== undefined && c.clipId !== resolumeClipId) return false
    const s = smpteToFrames(c.time, fps), d = smpteToFrames(c.duration, fps)
    return d > 0 && f >= s && f < s + d
  })
}

/** Steza parametra `ref`, ki velja na sličici f (F1, isto pravilo kot izbira v enginu):
 *  steza, ki sledi clipu pod playheadom, sicer steza, katere točke obsegajo f, sicer fiksna steza
 *  layerja. F3a: parameter clipa ima eno stezo za vse kose; točka gre vanjo samo, ko je kos tega
 *  clipa pod playheadom (-1 drugače: v praznino med kosi ne gre nič). Stare steze po kosih
 *  (clipId, pred selitvijo): steza kosa pod playheadom. */
export function laneIndexAt(lt: Pick<LayerTrack, 'automations'> & { clips?: ClipCue[] }, ref: ParamRef, f: number, fps: number): number {
  let inKeys = -1, fixed = -1, first = -1, follow = -1
  const under = (c: ClipCue) => { const s = smpteToFrames(c.time, fps), d = smpteToFrames(c.duration, fps); return d > 0 && f >= s && f < s + d }
  // Več stez istega parametra: po starosti kot v enginu, ne po vrstnem redu na zaslonu
  const same: number[] = []
  lt.automations.forEach((a, i) => { if (sameRef(a.ref, ref)) same.push(i) })
  if (same.length > 1) same.sort((x, y) => byLaneAge(lt.automations[x], lt.automations[y]))
  for (const i of same) {
    const a = lt.automations[i]
    if (first < 0) first = i
    const legacy = a.clipId ? lt.clips?.find(c => c.id === a.clipId) : undefined
    if (legacy) { if (under(legacy)) return i }
    else if (followsClips(a)) {
      if (follow < 0) follow = i
      if (lt.clips?.some(c => followsCue(a, c) && under(c))) return i
    } else if (fixed < 0) fixed = i
    if (inKeys < 0 && a.keyframes.length) {
      const k0 = smpteToFrames(a.keyframes[0].time, fps), k1 = smpteToFrames(a.keyframes[a.keyframes.length - 1].time, fps)
      if (f >= k0 && f <= k1 && !((legacy || followsClips(a)) && ref.scope === 'clip')) inKeys = i
    }
  }
  if (inKeys >= 0) return inKeys
  if (fixed >= 0) return fixed
  // Parameter layerja, ki sledi clipom, zunaj vseh clipov: njegova steza (engine izbere po času)
  return ref.scope === 'clip' ? -1 : follow >= 0 ? follow : first
}

const isClipScoped = (a: AutomationSubTrack) => a.ref ? a.ref.scope === 'clip' : !a.layerBound && !!a.clipId

/** Ključ, po katerem se stezi združita: isti parameter (pot v clipu) in ista vrsta vrednosti. */
function mergeKey(a: AutomationSubTrack): string | null {
  if (!a.ref || a.ref.scope !== 'clip' || a.visible === false) return null
  return `${a.kind ?? 'range'}|${JSON.stringify(a.ref.path)}`
}

const cache = new WeakMap<AutomationSubTrack[], Map<string, string>>()

/** Za vsako stezo layerja id vodje njene vrstice (sebe, če ni združena). */
export function laneLeaders(lt: Pick<LayerTrack, 'automations'>): Map<string, string> {
  const hit = cache.get(lt.automations)
  if (hit) return hit
  const out = new Map<string, string>()
  const firstByKey = new Map<string, string>()
  for (const a of lt.automations) {
    const k = isClipScoped(a) ? mergeKey(a) : null
    if (!k) { out.set(a.id, a.id); continue }
    const lead = firstByKey.get(k)
    if (lead) out.set(a.id, lead)
    else { firstByKey.set(k, a.id); out.set(a.id, a.id) }
  }
  cache.set(lt.automations, out)
  return out
}

/** Koliko stez (clipov) je v vrstici vodje `id` (1 = ni združena). */
export function mergedCount(lt: Pick<LayerTrack, 'automations'>, id: string): number {
  let n = 0
  for (const lead of laneLeaders(lt).values()) if (lead === id) n++
  return n
}

/** Steza je v vrstici drugega (ne riše svoje glave in ne dobi svoje višine). */
export const isMergedFollower = (lt: Pick<LayerTrack, 'automations'>, id: string) => {
  const lead = laneLeaders(lt).get(id)
  return !!lead && lead !== id
}
