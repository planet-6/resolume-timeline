import { TOUCH_LARGE } from './touch'
import type { Track, LayerTrack, GroupTrack } from '../../shared/show'
import { isMergedFollower } from './laneMerge'
// Vertical metrics shared by LaneHeaders (DOM) and TimelineCanvas (canvas): both sides
// must stack rows identically or headers drift away from their lanes.
export const RULER_H = 42         // ravnilo 22 + trak markerjev 20 (F2d)
export const AUDIO_LANE_H = 56    // pinned audio lane under the ruler (F2d: 56)
export const AUDIO_LANE_EMPTY_H = 40   // brez zvočne datoteke: samo "Load audio" (F3, več prostora stezam)
export const audioLaneH = (hasAudio: boolean) => hasAudio ? AUDIO_LANE_H : AUDIO_LANE_EMPTY_H
export const TEMPO_LANE_H = 48    // steza tempa pod zvokom (ko je odprta)
export const DEFAULT_LANE_H = TOUCH_LARGE ? 72 : 56  // layer (clip) lane (touch, Large: room for a finger)
// Steza avtomatizacije: krivulja potrebuje višino (44 px je dalo ~30 px za krivuljo)
export const DEFAULT_AUTO_H = 76  // automation sub-lane (lower than its layer: it hangs under it)
export const MIN_LANE_H = 32
// Zložena vrstica layerja (dvojni klik na ime): samo ena vrstica glave
export const FOLDED_LANE_H = 32
export const MIN_AUTO_H = 48
// F3b: odprt layer brez vidnih stez pokaže eno prazno vrstico ("+ Add parameter…"); glave in
// platno jo štejejo enako
export const EMPTY_AUTO_ROW_H = 40
export const hasEmptyAutoRow = (t: Track): boolean =>
  (t.type === 'layer' || t.type === 'group') && !!(t as LayerTrack).expanded &&
  !(t as LayerTrack).automations.some(a => a.visible !== false)
// F3b: v načinu A (Automation) je vrstica layerja / skupine visoka vsaj toliko (krivulja čez clipe)
export const A_MODE_MIN_H = 64
/** + Marker v kotu nad ravnilom (F2d): platno doda marker na playheadu in odpre njegov urejevalnik. */
export const ADD_MARKER_EVENT = 'tl:add-marker'

// Rows Auto (F2d): vrstice si delijo prosto višino platna v teh mejah (pod najmanjšo se pogled
// pomika kot prej)
export const AUTO_LAYER_MIN = 48, AUTO_LAYER_MAX = 120
export const AUTO_LANE_MIN = 56, AUTO_LANE_MAX = 160

// Rows Auto / Fixed na tej napravi (pogled, ne show): privzeto Auto. Orodna vrstica, H in VIEW meni.
const ROWS_AUTO_KEY = 'resolume-timeline:rows-auto'
let rowsAuto = (() => { try { return localStorage.getItem(ROWS_AUTO_KEY) !== 'fixed' } catch { return true } })()
const rowsListeners = new Set<() => void>()
export const rowsAutoStore = {
  get: () => rowsAuto,
  set(v: boolean) {
    if (v === rowsAuto) return
    rowsAuto = v
    try { localStorage.setItem(ROWS_AUTO_KEY, v ? 'auto' : 'fixed') } catch { /* zasebno okno */ }
    rowsListeners.forEach(f => f())
  },
  subscribe(f: () => void) { rowsListeners.add(f); return () => { rowsListeners.delete(f) } },
}

// Zoom range (px per frame): a 3 h show fits on screen at the minimum
export const PPF_MIN = 0.004, PPF_MAX = 60

/** Rows Auto (F2d): višina vsake vidne vrstice (layer / skupina, odprte steze), da skupaj zapolnijo
 *  `viewH` (višina pod ravnilom in zvokom). Layerji 48-120, steze 56-160, v razmerju privzetih
 *  56 : 76; kar ena vrsta ne more vzeti (meja), dobi druga. Ostanek zaokroževanja (nekaj px) gre
 *  prvim vrsticam, da spodaj ni praznega traku. Pod najmanjšimi višinami se pogled pomika.
 *  `focusId`: v načinu Focus so drugi layerji zloženi (MIN_LANE_H, ne štejejo). */
export function autoRowHeights(tracks: Track[], viewH: number, focusId: string | null, layerMin = AUTO_LAYER_MIN):
  { key: string; layers: Record<string, number>; lanes: Record<string, number> } {
  const collapsed = new Set(tracks.filter(t => t.type === 'group' && (t as GroupTrack).collapsed).map(t => (t as GroupTrack).resolumeGroupId))
  const layerIds: string[] = [], laneIds: string[] = []
  const layers: Record<string, number> = {}, lanes: Record<string, number> = {}
  let fixed = 0
  for (const t of tracks) {
    if (t.type !== 'layer' && t.type !== 'group') continue
    const lt = t as LayerTrack
    if (t.type === 'layer' && lt.groupId !== undefined && collapsed.has(lt.groupId)) continue
    if (hasEmptyAutoRow(t)) fixed += EMPTY_AUTO_ROW_H
    if (focusId && t.type === 'layer' && t.id !== focusId) { fixed += MIN_LANE_H; continue }
    // Focus: vrstica skupine ostane nizka (višino dobi izbrani layer)
    if (focusId && t.type === 'group') {
      layers[t.id] = Math.max(AUTO_LAYER_MIN, layerMin); fixed += layers[t.id]
      if (lt.expanded) for (const a of lt.automations) if (a.visible !== false && !isMergedFollower(lt, a.id)) { lanes[a.id] = AUTO_LANE_MIN; fixed += AUTO_LANE_MIN }
      continue
    }
    layerIds.push(t.id)
    if (lt.expanded) for (const a of lt.automations) if (a.visible !== false && !isMergedFollower(lt, a.id)) laneIds.push(a.id)
  }
  const nL = layerIds.length, nA = laneIds.length
  const avail = Math.max(0, viewH - fixed)
  const clampL = (h: number) => Math.max(layerMin, Math.min(Math.max(AUTO_LAYER_MAX, layerMin), h))
  const clampA = (h: number) => Math.max(AUTO_LANE_MIN, Math.min(AUTO_LANE_MAX, h))
  const k = avail / Math.max(1, nL * DEFAULT_LANE_H + nA * DEFAULT_AUTO_H)
  let layerH = clampL(DEFAULT_LANE_H * k), laneH = clampA(DEFAULT_AUTO_H * k)
  if (nA) laneH = clampA((avail - nL * layerH) / nA)
  if (nL) layerH = clampL((avail - nA * laneH) / nL)
  layerH = Math.floor(layerH); laneH = Math.floor(laneH)
  // Ostanek zaokroževanja: po 1 px prvim vrsticam (samo ko vrstice zapolnijo višino)
  let rest = avail - nL * layerH - nA * laneH
  if (rest < 0 || rest >= nL + nA) rest = 0
  for (const id of layerIds) { layers[id] = layerH + (rest > 0 && layerH < AUTO_LAYER_MAX ? 1 : 0); if (layers[id] > layerH) rest-- }
  for (const id of laneIds) { lanes[id] = laneH + (rest > 0 && laneH < AUTO_LANE_MAX ? 1 : 0); if (lanes[id] > laneH) rest-- }
  const key = `${layerMin}|${layerH}|${laneH}|${layerIds.join(',')}:${Object.values(layers).join(',')}|${laneIds.join(',')}:${Object.values(lanes).join(',')}`
  return { key, layers, lanes }
}
