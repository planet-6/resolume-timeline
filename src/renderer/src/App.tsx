import { useEffect, useRef, useState, useCallback, useMemo, useSyncExternalStore } from 'react'
import { isLocked, keepLocked } from '../../shared/lock'
import type { Show, Track, LayerTrack, GroupTrack, AutomationSubTrack, ClipCue, EngineState, Keyframe, ParamRef, TempoPoint } from '../../shared/show'
import { normalizeTempoMap } from '../../shared/tempo'
import type { ResolumeComposition } from '../../shared/resolume'
import { isValidRundown, type RundownEntry, type ShowEntry, type BreakEntry } from '../../shared/concert'
import { showfileData, showfileKey, rundownViewKey, isShowfile, settingsFromShow, completeSettings, withProject, type ShowfileMeta, type ShowfileData, type ProjectSettings } from '../../shared/showfile'
import { rv, layerDisplayName, resolumeColor, layerTransition } from '../../shared/resolume'
import { sameClipName } from '../../shared/cues'
import { TransportBar } from './components/TransportBar'
import { shortDuration } from './components/CardRow'
import { LaneHeaders } from './components/LaneHeaders'
import { TimelineCanvas } from './components/TimelineCanvas'
import { convertItems, crossfadeFade, deleteCues, extractCues, pasteMaterial, pruneAddedKeys, putKeys, cueLaneKeys, insertCues, resizeCue, type KeyframePasteItem } from './material'
import { mergeClipLanes, followsClips, followsCue, clipRelinks, relinkClipLanes } from '../../shared/clipLanes'
import { OverviewBar } from './components/OverviewBar'
import { BottomPanel } from './components/BottomPanel'
import { ClipBrowser } from './components/ClipBrowser'
import { AutomationPanel } from './components/AutomationPanel'
import { displayOrder } from './trackOrder'
import { RundownStrip } from './components/RundownStrip'
import { RundownEditModal } from './components/RundownEditModal'
import { ClockSettingsModal } from './components/ClockSettingsModal'
import { framesToSmpte, smpteToFrames } from './components/timeUtils'
import { LTCDecoder } from './ltc-decoder'
import { LtcFollower, decodedLtcInput, isLtcSource, ltcInputOf, ltcLostAfterMs, ltcText, shiftLtc, LTC_LOST_FALLBACK_MS } from '../../shared/ltcFollow'
import { useStableHandlers } from './hooks/useStableHandlers'
import { AudioEngine } from './audio-engine'
import type { WaveformInfo } from './audio-engine'
import { loadAutosave, writeAutosave, clearAutosave } from './autosave'
import { TAG_COLORS } from './theme'
import { resolveShow, laneFieldsFor, rememberClip, knownClip } from './resolver'
import type { LaneStatusMap } from './laneStatus'
import { decksOf, deckOfCue } from './decks'
import { HealthCell, type HealthExtra, type HealthNote } from './components/HealthCell'
import { alarmsOf, type ClockStatus } from './alarms'
import { followMoved, movedClips, type FollowPlanEntry } from './followLayer'
import { FollowDialog } from './components/FollowDialog'
import { MissingCues, foreignComposition, missingKey, missingOf, trackHasContent } from './missing'
import { SHORTCUTS_EVENT, ShortcutSheet } from './components/ShortcutSheet'
import { MidiSheet } from './components/MidiSheet'
import { DockRail, DockTabBar } from './components/DockRail'
import { TimelineToolbar, type LanesState } from './components/TimelineToolbar'
import { isMergedFollower, laneIndexAt, cueAtFrame } from './laneMerge'
import { moveLaneRow } from './laneOrder'
import { aLaneIndex } from './autoLook'
import { Setlist } from './components/Setlist'
import { Splitter } from './components/Splitter'
import { InfoBar, ShowNotice } from './components/InfoBar'
import { infoStore } from './infoStore'
import { LTC_LOCK_TITLE, RELINK_WAITS_TITLE, unlinkSwitch } from './ltcLock'
import { LAYOUT_EVENT } from './components/ViewMenu'
import { MIDI_EVENT, MidiRouter, loadMidiMap, saveMidiMap, startMidi, type MidiAction, type MidiMap, type MidiStatus } from './midi'
import { applyDelta, deltaRundown, deltaShow } from '../../shared/sessionDelta'
import { withFrameRate } from '../../shared/frameRate'
import { ShowView } from './components/show/ShowView'
import { ShowMain } from './components/show/ShowMain'
import { ShowBand, ShowHealth, type HealthNotice } from './components/show/ShowBand'
import { useShowViewActive, clearForcedView } from './components/show/view'
import { useKeepAwake } from './wakeLock'
import { frameStore, ltcTcStore } from './frameStore'
import { remoteTick } from './remoteClock'
import { PanelBoundary } from './ErrorBoundary'
import { frameKeyframes } from '../../shared/automation'
import { PPF_MIN, PPF_MAX, DEFAULT_LANE_H, DEFAULT_AUTO_H, MIN_LANE_H, MIN_AUTO_H, rowsAutoStore, autoRowHeights, ADD_MARKER_EVENT, A_MODE_MIN_H, EMPTY_AUTO_ROW_H, hasEmptyAutoRow } from './layout'
import { TOUCH, UI_SIZE_SUPPORTED, uiSizeStore } from './touch'
import { tempoOf, rulerModeOf, snapOf, gridSnapOf, formatSnapStep, snapGridsFor, type SnapGrid } from './grid'
import { type FreeTarget, listParams, sameRef, normalize, resolveRef, oscAddress, CLIP_OPACITY_PATH, type ParamInfo } from '../../shared/paramTree'

const api = (window as any).timeline
// A browser on the app's tablet server: edits the same session, but LTC, the audio track,
// recording and the engine's show/targets stay with the app on the computer
const REMOTE: boolean = !!api.__remote
// Desni dok: odprti zavihek na tej napravi (ne v seji: druga naprava ima svojega)
type RightPanel = 'clips' | 'automation' | 'inspector' | null
const RIGHT_PANEL_KEY = 'resolume-timeline:right-panel:v1'
function loadRightPanel(): RightPanel {
  try {
    const v = localStorage.getItem(RIGHT_PANEL_KEY)
    return v === 'automation' || v === 'inspector' ? v : v === 'none' ? null : 'clips'
  } catch { return 'clips' }
}
// Zoom in pomik po timelineu (F5): na tej napravi (drug zaslon ima svojega), ne v showu in ne undo
// w (F2d): širina platna ob shranjevanju; pogled velja le, če je okno podobno široko (± 20 %)
type TimelineView = { ppf: number; sf: number; w?: number }
const VIEWS_KEY = 'resolume-timeline:views:v1'
function loadViews(): Record<string, TimelineView> {
  try {
    const v = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '{}')
    const out: Record<string, TimelineView> = {}
    for (const [k, x] of Object.entries(v ?? {})) {
      const t = x as TimelineView
      if (Number.isFinite(t?.ppf) && t.ppf > 0 && Number.isFinite(t?.sf)) out[k] = { ppf: t.ppf, sf: Math.max(0, t.sf), ...(Number(t.w) > 0 ? { w: Number(t.w) } : {}) }
    }
    return out
  } catch { return {} }
}
// Vrstni red ključev = zadnja uporaba (shranjevanje ključ premakne na konec): ven gredo najdlje neodprti
function saveViews(v: Record<string, TimelineView>) {
  const keys = Object.keys(v)
  if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete v[k]
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify(v)) } catch { /* zasebno okno */ }
}
// Širini doka in stolpca glav (F6, delilnika), na tej napravi
const WIDTHS_KEY = 'resolume-timeline:widths:v1'
function loadWidths(): { dock: number; headers: number } {
  try {
    const v = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? '{}')
    let dock = Number(v.dock) || DOCK_DEFAULT_W, headers = Number(v.headers) || HEADERS_DEFAULT_W
    // Enkratna selitev (F2d): stara koda je ob vsakem zagonu zapisala privzeti širini, zato shranjena
    // 248 / 340 pomenita "privzeto" in postaneta novi privzeti (280 / 360); vse drugo je uporabnikovo
    if (!(Number(v.rev) >= 2) && (v.dock != null || v.headers != null)) {
      if (headers === 248) headers = HEADERS_DEFAULT_W
      if (dock === 340) dock = DOCK_DEFAULT_W
      try { localStorage.setItem(WIDTHS_KEY, JSON.stringify({ dock, headers, rev: 2 })) } catch { /* zasebno okno */ }
    }
    return { dock: clampDockW(dock), headers: clampHeadersW(headers) }
  } catch { return { dock: DOCK_DEFAULT_W, headers: HEADERS_DEFAULT_W } }
}
// Dok 360 (F2c): levi rob pri širini okna - 360 (1152 pri 1512), s Health in gumbi vrstice kartic.
// Stolpec glav 280 (F2d): poravnan z uro nad njim in s prvo kartico
const DOCK_DEFAULT_W = 360, HEADERS_DEFAULT_W = 280
const clampDockW = (w: number) => Math.max(300, Math.min(520, Math.round(w)))
const clampHeadersW = (w: number) => Math.max(200, Math.min(420, Math.round(w)))
function saveRightPanel(p: RightPanel) {
  try { localStorage.setItem(RIGHT_PANEL_KEY, p ?? 'none') } catch { /* zasebno okno */ }
}

export interface DragClipData {
  layerIndex: number; layerId: number
  clipIndex: number; clipId: number; clipName: string
  deckId?: number; deckIndex?: number; deckName?: string   // Resolume deck the clip comes from
}

// New layers and rundown entries get muted Resolume-style tag colours
const LAYER_COLORS = TAG_COLORS
const ENTRY_COLORS = TAG_COLORS
// Automation lane colours by scope: layer parameters green family, clip parameters orange
// family (same split as the inspector tabs and the LAYER/CLIP chips)
const SCOPE_COLORS = {
  layer: ['#6fd6a8', '#9be8c4', '#4fbf94', '#b5e86b'],
  group: ['#6fd6a8', '#9be8c4', '#4fbf94', '#b5e86b'],
  clip: ['#f2a33a', '#ffc46b', '#e8893a', '#ffd98a'],
}

const EMPTY_SHOW: Show = {
  version: 1, name: 'Timeline 1', frameRate: 25, duration: '02:00:00:00',
  resolume: { host: '127.0.0.1', oscPort: 7000, restPort: 8080, feedbackPort: 7001 },
  clock: { source: 'internal', offset: '00:00:00:00', freewheelFrames: 5 },
  markers: [], tracks: [],
}

// Colour shown for a track: Resolume's colour tag wins while one is set; clearing the tag in
// Resolume restores the colour the app had assigned
function withTagColor<T extends { color?: string; appColor?: string }>(t: T, tag: string | undefined): T {
  if (tag) return t.color === tag ? t : { ...t, color: tag, appColor: t.appColor ?? t.color }
  if (t.appColor === undefined) return t
  const { appColor, ...rest } = t
  return { ...rest, color: appColor } as T
}

/** Show iz undo koraka s pogledom, kot je zdaj: odprte steze, zložene skupine, snap, ravnilo in LOCK niso
 *  undo korak (syncShow). */
function keepView(show: Show, cur: Show): Show {
  type ViewFlags = { expanded?: boolean; collapsed?: boolean }
  const view = new Map(cur.tracks.map(t => [t.id, t as Track & ViewFlags]))
  const tracks = show.tracks.map(t => {
    const v = view.get(t.id)
    if (!v || (t.type !== 'layer' && t.type !== 'group')) return t
    const lt = t as Track & ViewFlags
    return lt.expanded === v.expanded && lt.collapsed === v.collapsed ? t : { ...lt, expanded: v.expanded, collapsed: v.collapsed } as Track
  })
  return { ...show, tracks, snap: cur.snap, rulerMode: cur.rulerMode, lockEnvelopes: cur.lockEnvelopes }
}

const shallowSame = (a: object, b: object) =>
  Object.keys({ ...a, ...b }).every(k => (a as any)[k] === (b as any)[k])

const FOLLOW_TC_KEY = 'resolume-timeline:followTc'
// Follow TC was a per-machine setting before it was per showfile: it seeds the first one
const LEGACY_FOLLOW_TC = (() => { try { return localStorage.getItem(FOLLOW_TC_KEY) === '1' } catch { return false } })()
const STOP_CONFIRM_MS = 2500   // SHOW mode: second Space / ■ within this stops (a finger on a tablet needs the time)
// ...but not sooner than this: the second click of a double-click is not a confirmation
// (measured 2026-12-07: a double-click on a card or GO switched timelines while a SHOW played)
const CONFIRM_MIN_MS = 400

// LTC: kateremu timelineu pripada (ltcOwner), Follow TC, "outside", REC ARENA in izguba so v
// shared/ltcFollow.ts, skupaj z enginom (vhod kartice), da se vhoda okna in kartice ne razideta

// Mirrors the Resolume layer list (and Arena layer groups) into the show, in Resolume's
// order with each group track placed directly before its member layers. Tracks whose layer is
// gone are kept when they hold cues / automation, empty ones are dropped. Another composition
// in Arena (none of the timeline's layers, missing.ts) adds nothing: its layers would land on
// the timeline. Returns `show` unchanged when nothing differs, so the periodic sync does not
// mark the show dirty.
function syncLayers(show: Show, comp: ResolumeComposition): Show {
  // Druga kompozicija: nič se ne doda, steze ostanejo (offline, da scheduler ne pošilja)
  const foreign = !!foreignComposition(show, comp)
  const layers = foreign ? [] : (comp.layers ?? []).filter(Boolean)
  // Kompozicija brez layerjev (Arena jo ravno nalaga): nobena steza ne odpade
  const keepEmpty = foreign || !layers.length
  const shownDecks = decksOf(comp)
  const groups = (comp.layergroups ?? []).filter(Boolean)
  const groupOf = new Map<number, number>()   // layer id → group index in comp.layergroups
  groups.forEach((g, gi) => (g.layers ?? []).forEach(l => l && groupOf.set(l.id, gi)))
  const matched = new Set<string>()
  // Clip, ki je zdaj na drugem layerju, je živ: njegov cue ne dobi clipa, ki je v stari reži
  const alive = new Set<number>()
  for (const l of layers) for (const c of l.clips ?? []) if (c?.id != null && rv(c.connected as any, '') !== 'Empty') alive.add(c.id)
  const out: Track[] = []
  const emitted = new Set<number>()

  const syncGroup = (gi: number): Track => {
    const g = groups[gi]
    const name = rv(g.name, `Group ${gi + 1}`).replace(/#/g, String(gi + 1))
    const existing = show.tracks.find(t => t.type === 'group' && (t as GroupTrack).resolumeGroupId === g.id) as GroupTrack | undefined
    const base: GroupTrack = existing ?? {
      id: `group-${g.id}`, name, type: 'group', resolumeGroupId: g.id, resolumeGroupIndex: gi + 1,
      color: LAYER_COLORS[(gi + 5) % LAYER_COLORS.length], expanded: false, automations: [],
    }
    if (existing) matched.add(existing.id)
    const next = withTagColor({ ...base, name, resolumeGroupIndex: gi + 1 }, resolumeColor(g.colorid))
    return existing && shallowSame(existing, next) ? existing : next
  }

  layers.forEach((layer, li) => {
    const gi = groupOf.get(layer.id)
    if (gi !== undefined && !emitted.has(gi)) { emitted.add(gi); out.push(syncGroup(gi)) }
    const name = layerDisplayName(rv(layer.name, `Layer ${li + 1}`), li + 1)
    const groupId = gi !== undefined ? groups[gi].id : undefined
    const existing = show.tracks.find(
      t => t.type === 'layer' && (t as LayerTrack).resolumeLayerId === layer.id
    ) as LayerTrack | undefined
    const tag = resolumeColor(layer.colorid)
    if (!existing) {
      out.push(withTagColor({
        id: `layer-${layer.id}`, name,
        type: 'layer' as const, resolumeLayerId: layer.id, resolumeLayerIndex: li + 1, groupId,
        color: LAYER_COLORS[li % LAYER_COLORS.length], expanded: false, clips: [], automations: [],
      }, tag))
      return
    }
    matched.add(existing.id)
    // Clip slots can be moved in Resolume; follow the clip by its stable id (and its colour tag)
    const clipById = new Map((layer.clips ?? []).map((c, ci) => [c?.id, { slot: ci + 1, tag: resolumeColor(c?.colorid), name: rv(c?.name, '') }]))
    // Arena gives every clip a new id when it loads the composition again: the same clip
    // (same name) still in the cue's slot of the deck shown is the cue's clip under a new id
    const slotClip = (c: ClipCue, sameName = true) => {
      const deck = deckOfCue(shownDecks, c)
      const slot = layer.clips?.[c.clipIndex - 1]
      // Id, ki ga že nosi cue drugega decka, je clip tistega decka, ne novi id tega clipa
      if (slot && c.deckId !== undefined && existing.clips.some(x => x.clipId === slot.id && x.deckId !== undefined && x.deckId !== c.deckId)) return undefined
      if ((deck && !deck.selected) || !slot || rv(slot.connected as any, '') === 'Empty') return undefined
      return !sameName || sameClipName(rv(slot.name, ''), c.clipName) ? slot : undefined
    }
    // Stari id -> novi, enkrat za cel layer: cuei in steze parametrov clipa gredo skupaj
    const relinks = clipRelinks(existing.clips, c => clipById.has(c.clipId) || alive.has(c.clipId) ? undefined : slotClip(c)?.id)
    let clipsChanged = false
    const clips = existing.clips.map(c => {
      const rc = clipById.get(c.clipId)
      if (!rc) {
        if (alive.has(c.clipId)) return c
        let slot = slotClip(c)
        // Kos istega clipa (isti stari id, ista reža), ki nosi staro ime clipa, gre z ostalimi
        if (!slot && relinks.has(c.clipId)) { const s = slotClip(c, false); if (s?.id === relinks.get(c.clipId)) slot = s }
        if (!slot) return c
        clipsChanged = true
        return { ...c, clipId: slot.id, clipName: rv(slot.name, '') || c.clipName, resolumeColor: resolumeColor(slot.colorid) }
      }
      // Tudi ime: clip, preimenovan v Areni, bi sicer po novem nalaganju kompozicije veljal za drugega
      const clipName = rc.name || c.clipName
      if (rc.slot === c.clipIndex && rc.tag === c.resolumeColor && clipName === c.clipName) return c
      clipsChanged = true
      return { ...c, clipIndex: rc.slot, clipName, resolumeColor: rc.tag }
    })
    // Stari id, ki ga še nosi cue decka, ki ni prikazan, je lahko živ clip tistega decka: steze ostanejo
    if (relinks.size) for (const c of clips) {
      if (!relinks.has(c.clipId)) continue
      const deck = deckOfCue(shownDecks, c)
      if (deck && !deck.selected) relinks.delete(c.clipId)
    }
    // Steze parametrov clipa (ref.clipId) na novi id v istem objektu kot cuei: engine in platno
    // nikoli ne vidita cuejev pod novim id-jem s stezami pod starim (te ne bi poslale nič)
    const automations = relinkClipLanes(existing.automations, relinks)
    const next = withTagColor({ ...existing, name, resolumeLayerIndex: li + 1, groupId, clips: clipsChanged ? clips : existing.clips, automations }, tag)
    out.push(shallowSame(existing, next) ? existing : next)
  })
  // Gone from Resolume: index 0 = offline, so the scheduler stops firing into a wrong layer/group.
  // Prazna steza brez layerja v Areni odpade (npr. layer kompozicije, ki je bila odprta le za hip)
  const unmatched = show.tracks
    .filter(t => !matched.has(t.id) && !out.some(s => s.id === t.id))
    .filter(t => keepEmpty || !(t.type === 'layer' || t.type === 'group') || trackHasContent(t))
    .map(t => t.type === 'layer' && (t as LayerTrack).resolumeLayerIndex !== 0
      ? { ...(t as LayerTrack), resolumeLayerIndex: 0, groupId: undefined }
      : t.type === 'group' && (t as GroupTrack).resolumeGroupIndex !== 0
        ? { ...(t as GroupTrack), resolumeGroupIndex: 0 } : t)
  const tracks = [...out, ...unmatched]
  if (tracks.length === show.tracks.length && tracks.every((t, i) => t === show.tracks[i])) return show
  return { ...show, tracks }
}

// Resolume reports fileinfo.duration as a "HH:MM:SS.ss" string and duration_ms as a number
function resolveClipDuration(clipRaw: any): number {
  if (!clipRaw) return 0
  const fi = clipRaw?.video?.fileinfo ?? clipRaw?.audio?.fileinfo ?? clipRaw?.fileinfo
  if (typeof fi?.duration_ms === 'number' && fi.duration_ms > 0) return fi.duration_ms / 1000
  const d = fi?.duration?.value ?? fi?.duration ?? clipRaw?.transport?.controls?.duration?.value
  if (typeof d === 'number') return d > 0 ? d : 0
  if (typeof d === 'string') {
    const secs = d.split(':').reduce((acc, part) => acc * 60 + parseFloat(part), 0)
    return Number.isFinite(secs) && secs > 0 ? secs : 0
  }
  return 0
}

let uid = 1
const newId = () => `c${Date.now()}-${uid++}`
const MAX_ROW_H = 320        // tallest layer row / lane the touch toolbar's Rows + makes
const BLEND_SETTLE_MS = 150  // after a layer transition, before the cleared clip's parameters are reset
const DROP_FALLBACK_S = 5   // length of a dropped clip in a row whose media length Resolume doesn't report

// Whether a lane sets its parameter at frame T: it has keyframes and T is inside them (a
// 'hold' lane always). Outside, the parameter is left alone (the engine's span rule).
function laneCovers(a: AutomationSubTrack, T: number, fps: number): boolean {
  if (!a.keyframes.length) return false
  if (a.outside === 'hold') return true
  const kf = frameKeyframes(a.keyframes, fps, t => smpteToFrames(t, fps))
  return T >= kf[0].frame && T <= kf[kf.length - 1].frame
}

// ── Clip automation templates (clip right-click: fades, copy / paste) ─────────
// bend / seg: točka iz kopije avtomatizacije clipa ohrani upogib in okno odseka (F3a)
type CueKey = { frame: number; value: number; ease: string; option?: string; bend?: number; seg?: Keyframe['seg'] }
// Lanes that follow a cue, keyframe times relative to the cue start (frames at `fps`)
interface ClipAutoClipboard {
  fps: number; layerId: number; cueName: string
  lanes: { lane: AutomationSubTrack; keys: (Omit<CueKey, 'frame'> & { offset: number })[] }[]
}
const cueKeyframe = (k: CueKey): Keyframe => ({
  time: '', value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}),
  ...(k.bend ? { bend: k.bend } : {}), ...(k.seg ? { seg: k.seg } : {}),
})

/** Puts `keys` onto the lane of `ref` that follows clips (a new lane from `fresh` when the layer
 *  has none; F3a: ena steza za vse kose clipa): keyframes inside `ranges` are replaced, the
 *  others kept, the curve outside stays exact (putKeys: robovi, skoki). */
function mergeCueLane(
  lt: LayerTrack, ref: ParamRef, fresh: () => AutomationSubTrack,
  keys: CueKey[], ranges: [number, number][], fps: number,
): LayerTrack {
  const idx = lt.automations.findIndex(a => sameRef(a.ref, ref) && followsClips(a))
  const base = idx >= 0 ? lt.automations[idx] : fresh()
  // openEnd: razponi so samo točke predloge, ne cel kos: ko postanejo konec steze, veljajo naprej
  const put = putKeys(base, keys.map(k => ({ f: k.frame, kf: cueKeyframe(k) })), ranges, 0, fps, [], true)
  const lane: AutomationSubTrack = { ...put, ...(base.visible === false ? { visible: true } : {}) }
  const automations = idx >= 0 ? lt.automations.map((a, i) => (i === idx ? lane : a)) : [...lt.automations, lane]
  return { ...lt, expanded: true, automations }
}
/** Sprememba točke; nova krivulja ali upogib zbriše okno odseka (Keyframe.seg, F3a). */
function withKeyUpdates(k: Keyframe, updates: Partial<Keyframe>): Keyframe {
  const next = { ...k, ...updates }
  if (('ease' in updates || 'bend' in updates) && !('seg' in updates)) delete next.seg
  if ('bend' in updates && updates.bend === undefined) delete next.bend
  return next
}

// AUTO-KEY sam ne naredi steze za krmiljenje predvajanja in za stikala layerja (B, S, A / B): te
// Arena, engine ali operater premikajo med delom, ne da bi jih kdo hotel avtomatizirati (◇ jih še)
const NO_AUTO_LANE = new Set(['transport', 'transition', 'bypassed', 'solo', 'crossfadergroup'])

let entryUid = 1
const newEntryId = () => `e${Date.now()}-${entryUid++}`

function makeShowEntry(show: Show, filePath: string | null = null, colorIdx = 0): ShowEntry {
  return {
    id: newEntryId(), type: 'show', show, filePath, dirty: false,
    color: ENTRY_COLORS[colorIdx % ENTRY_COLORS.length], notes: '',
  }
}

/** Kopija timelinea z novimi id-ji (steze, clipi, lane, markerji, zvok): engine hrani stanje po id-ju
 *  (prevzeti parametri, poslane vrednosti, preroll), ki ne sme preiti z izvirnika na kopijo.
 *  Lane, vezane na clip (clipId), dobijo id novega clipa. */
function withNewIds(show: Show): Show {
  let n = 0
  const fresh = (p: string) => `${p}-${Date.now().toString(36)}-${(n++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const cueIds = new Map<string, string>()
  const tracks = show.tracks.map(t => {
    const tt = { ...t, id: fresh('t') } as Track
    if (tt.type === 'layer') {
      const lt = tt as LayerTrack
      lt.clips = lt.clips.map(c => { const id = fresh('c'); cueIds.set(c.id, id); return { ...c, id } })
    }
    return tt
  }).map(t => {
    if (t.type !== 'layer' && t.type !== 'group') return t
    const lt = t as LayerTrack | GroupTrack
    // Izbrana krivulja načina A gre z novim id-jem svoje steze (prej je ostal star id: A način je
    // padel na prvo stezo s točkami, ki je bila pogosto drug clip)
    const laneIds = new Map<string, string>()
    const automations = lt.automations.map(a => { const id = fresh('a'); laneIds.set(a.id, id); return { ...a, id, ...(a.clipId ? { clipId: cueIds.get(a.clipId) ?? a.clipId } : {}) } })
    const aLane = typeof lt.aLane === 'string' ? laneIds.get(lt.aLane) : undefined
    const { aLane: _old, ...rest } = lt
    return { ...rest, automations, ...(aLane ? { aLane } : {}) } as Track
  })
  return {
    ...show, tracks,
    markers: show.markers.map(m => ({ ...m, id: fresh('m') })),
    ...(show.audioTrack ? { audioTrack: { ...show.audioTrack, id: fresh('audio') } } : {}),
  }
}

function makeBreakEntry(): BreakEntry {
  return { id: newEntryId(), type: 'break', label: 'Break', duration: '00:20:00:00', color: '#333333', notes: '' }
}

const NEW_SHOWFILE: ShowfileMeta = { name: '', path: null, autosave: true }

// Single module-level initial entry so IDs are stable across renders
const _initEntry = makeShowEntry({ ...EMPTY_SHOW }, null, 0)
// Read once at startup: the state left by the previous session (crash, reload, quit)
// Entries still carrying the old default names ("Nov projekt", "Projekt N") become "Timeline N"
const renameDefault = (r: ReturnType<typeof loadAutosave>) => r && {
  ...r,
  rundown: r.rundown.map((e, i) => e.type === 'show' && /^(Nov projekt|Projekt \d+)$/.test(e.show.name)
    ? { ...e, show: { ...e.show, name: `Timeline ${i + 1}` } } : e),
}
const _restored = REMOTE ? null : renameDefault(loadAutosave())
const _initActiveId = _restored?.rundown.some(e => e.id === _restored.activeId)
  ? _restored.activeId : (_restored?.rundown[0].id ?? _initEntry.id)

const UNDO_GROUP_MS = 300   // edits closer together than this are one undo step
const UNDO_STEPS = 100
/** An undo step of the rundown: how it was, which timeline was in front, when. */
interface RundownStep { rundown: RundownEntry[]; activeId: string; at: number; whole?: readonly string[] }

/** Engine states that differ only in the frame (the frame store has that). */
const sameEngineState = (a: EngineState, b: EngineState) =>
  a.playing === b.playing && a.fps === b.fps && a.resolumeConnected === b.resolumeConnected
  && !!a.detached === !!b.detached && !!a.ltcLed === !!b.ltcLed && !!a.ltcOff === !!b.ltcOff && !!a.relinkWaits === !!b.relinkWaits

export default function App() {
  const [rundown, setRundown] = useState<RundownEntry[]>(_restored?.rundown ?? [_initEntry])
  const [activeId, setActiveId] = useState<string>(_initActiveId)
  // The showfile this session is (name, file, autosave) and whether it has unsaved changes
  const [showfile, setShowfile] = useState<ShowfileMeta>(_restored?.showfile ?? NEW_SHOWFILE)
  const [showfileDirty, setShowfileDirty] = useState(_restored?.showfileDirty ?? true)
  // Restored unsaved work is worth a notice only when autosave didn't keep the file up to date
  const [restoredAt, setRestoredAt] = useState<number | null>(
    _restored?.showfile && !_restored.showfile.autosave && _restored.showfileDirty ? _restored.savedAt : null)
  const [showfileSavedAt, setShowfileSavedAt] = useState<number | null>(null)
  const [showfileError, setShowfileError] = useState<string | null>(null)
  // Datoteka, ki se ni odprla, uvozila, izvozila ali preimenovala: opozorilo v vrstici zdravja
  const [fileNotice, setFileNotice] = useState<{ title: string; detail: string } | null>(null)
  // Engine ne more zapisati seje (poln disk, pravice): po sesutju bi zadnje delo izginilo
  const [sessionUnsaved, setSessionUnsaved] = useState<string | null>(null)
  useEffect(() => REMOTE ? undefined : api.onSessionWritten?.((r: { error: string | null }) => setSessionUnsaved(r.error)), [])
  const [autosaveFailed, setAutosaveFailed] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showKeys, setShowKeys] = useState(false)   // the keyboard shortcuts sheet (?)
  const [setlistOpen, setSetlistOpen] = useState(false)   // Setlist (⌘L, F4)
  const closeSetlist = useCallback(() => setSetlistOpen(false), [])
  useEffect(() => {
    const open = () => setShowKeys(true)
    window.addEventListener(SHORTCUTS_EVENT, open)
    return () => window.removeEventListener(SHORTCUTS_EVENT, open)
  }, [])
  // SHOW mode locks every editing gesture (QLab Show Mode / console "live" lock)
  // From this window's autosave when it wins at startup: a reload during a show must not drop
  // every device out of SHOW mode
  const [showMode, setShowMode] = useState(!!_restored?.showMode)
  const showModeRef = useRef(!!_restored?.showMode)
  showModeRef.current = showMode
  // Playhead locked: SHOW mode while playing (only GO / the clock move it)
  const showLockedRef = () => showModeRef.current && engineRef.current.playing
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null)
  // SHOW mode in the Tablet style (and always on a phone): the show view instead of the editor
  const phoneRemote = useShowViewActive(showMode)
  // Tablets and phones on the LAN link stay awake while the app is open (show view on a desk)
  const awake = useKeepAwake(REMOTE)
  const activeIdRef = useRef<string>(_initActiveId)

  useEffect(() => { activeIdRef.current = activeId }, [activeId])

  const ltcDecoderRef = useRef(new LTCDecoder())
  const [ltcActive, setLtcActive] = useState(false)
  // Napaka ali opozorilo vhoda LTC: besedilo za operaterja ("LTC A: no access…"), surovo samo v namigu
  const [ltcError, setLtcError] = useState<{ text: string; raw?: string } | null>(null)
  // LTC arrives but belongs to no / another timeline (before this one's start TC, or at or
  // after the next LTC timeline's start TC): the active timeline doesn't run
  const [ltcOutside, setLtcOutside] = useState(false)

  const audioEngineRef = useRef(new AudioEngine())
  audioEngineRef.current.silent = REMOTE
  const [audioLoaded, setAudioLoaded] = useState(false)
  const [audioDuration, setAudioDuration] = useState(0)
  // Pot do zvoka, ki ga ni bilo mogoče prebrati (premaknjena ali izbrisana datoteka)
  const [audioMissing, setAudioMissing] = useState<string | null>(null)
  const [waveformInfo, setWaveformInfo] = useState<WaveformInfo | null>(null)
  const audioLoadedRef = useRef(false)
  useEffect(() => { audioLoadedRef.current = audioLoaded }, [audioLoaded])

  useEffect(() => {
    audioEngineRef.current.onWaveformReady = (info) => setWaveformInfo(info)
  }, [])

  // ── Derived values ─────────────────────────────────────────────────────────

  const activeEntry = rundown.find(e => e.id === activeId) ?? rundown[0] ?? _initEntry
  const activeShowEntry: ShowEntry | null = activeEntry?.type === 'show' ? activeEntry as ShowEntry : null
  const show: Show = activeShowEntry?.show ?? EMPTY_SHOW
  const activeIsBreak = activeEntry?.type === 'break'
  // The project's rig settings (⚙): the showfile's. One from before they were per showfile
  // takes them from its timeline (and keeps them, see below)
  const settings: ProjectSettings = useMemo(() => completeSettings(showfile.settings) ?? settingsFromShow(activeShowEntry?.show, LEGACY_FOLLOW_TC),
    [showfile.settings, activeShowEntry?.show])
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  // Follow TC: incoming LTC selects the timeline whose TC range it is in (per showfile)
  const followTc = settings.followTc
  const followTcRef = useRef(followTc)
  followTcRef.current = followTc
  // The timeline as the engine runs it: with this project's Resolume address, inputs and outputs
  const engineShow = useMemo(() => withProject(show, settings), [show, settings])
  const fps = show.frameRate
  const offsetFrames = smpteToFrames(show.clock.offset || '00:00:00:00', fps)
  const tempo = useMemo(() => tempoOf(show), [show.bpm, show.tempoMap, show.beatsPerBar, show.downbeat, show.frameRate])
  // Steza tempa pod zvokom: odprtost je stanje pogleda (po timelineu, ni undo korak); privzeto
  // odprta, ko ima timeline spremembe tempa
  const [tempoLaneOpenById, setTempoLaneOpenById] = useState<Record<string, boolean>>({})
  const tempoLaneOpen = !!tempo && (tempoLaneOpenById[activeId] ?? (show.tempoMap?.length ?? 0) > 1)
  const tempoPoints = useMemo<TempoPoint[] | null>(() => !tempoLaneOpen || !show.bpm ? null
    : show.tempoMap && show.tempoMap.length ? show.tempoMap : [{ time: '00:00:00:00', bpm: show.bpm }],
  [tempoLaneOpen, show.tempoMap, show.bpm])
  const rulerMode = rulerModeOf(show)
  const snap = useMemo(() => snapOf(show), [show.snap, show.bpm, show.rulerMode])

  const [engineState, setEngineState] = useState<EngineState>({
    frame: 0, playing: false, fps: 25, resolumeConnected: false,
  })
  const engineRef = useRef(engineState)
  useEffect(() => { engineRef.current = engineState }, [engineState])

  // ── setShow: updates active show entry ────────────────────────────────────
  // setShow is for the user's edits: each one can be undone (⌘Z) and redone (⌘⇧Z), per
  // timeline. syncShow is for what follows Resolume (layers, colours, resolved targets).

  // Undo steps: each timeline's edits (its show before them), and the rundown's own changes
  // (timelines and breaks added, deleted, moved, edited). ⌘Z takes back the latest of the two
  // for the timeline in front; `at` keeps their order.
  const historyRef = useRef(new Map<string, { past: { show: Show; at: number }[]; future: { show: Show; at: number }[] }>())
  const rundownHistoryRef = useRef<{ past: RundownStep[]; future: RundownStep[] }>({ past: [], future: [] })
  const [historyTick, setHistoryTick] = useState(0)
  const lastEditRef = useRef(0)
  const setShow = useCallback((updater: Show | ((prev: Show) => Show)) => {
    // Edits close together (one gesture, a fader writing keyframes) are one undo step
    const now = Date.now()
    if (now - lastEditRef.current > UNDO_GROUP_MS) {
      const id = activeIdRef.current
      const h = historyRef.current.get(id) ?? { past: [], future: [] }
      h.past.push({ show: showRef.current, at: now })
      if (h.past.length > UNDO_STEPS) h.past.shift()
      // A new edit ends redo, the rundown's too (its steps are interleaved with these)
      h.future = []; rundownHistoryRef.current.future = []
      historyRef.current.set(id, h)
    }
    lastEditRef.current = now
    syncShow(prev => {
      const { show, blocked } = keepLocked(prev, typeof updater === 'function' ? updater(prev) : updater)
      if (blocked !== null) queueMicrotask(() => infoStore.flash(`${blocked} is locked: nothing written`))
      return show
    })
  }, [])
  // Steza tempa: točke gredo skozi normalizacijo (prva na 0, bpm = prva točka), en undo korak
  const handleSetTempoMap = useCallback((points: TempoPoint[]) => {
    setShow(prev => {
      const n = normalizeTempoMap(points, t => smpteToFrames(t, prev.frameRate), '00:00:00:00')
      if (!n) return prev
      const next: Show = { ...prev, bpm: n.bpm, tempoMap: n.tempoMap }
      if (!n.tempoMap) delete next.tempoMap
      return next
    })
  }, [setShow])
  const syncShow = useCallback((updater: Show | ((prev: Show) => Show)) => {
    setRundown(prev => {
      let changed = false
      const next = prev.map(e => {
        if (e.id !== activeIdRef.current || e.type !== 'show') return e
        const se = e as ShowEntry
        const newShow = typeof updater === 'function' ? updater(se.show) : updater
        if (newShow === se.show) return e
        changed = true
        return { ...se, show: newShow, dirty: true }
      })
      return changed ? next : prev
    })
  }, [])

  /** Drug timeline v engine: naložen, ustavljen in na začetku v enem koraku (tudi konec UNLINK). Samo api.stop()
   *  bi ohranil playhead prejšnjega, novi pa bi se ob Play začel sredi pesmi. */
  const selectInEngine = useCallback((entry: RundownEntry | undefined, id: string, settings = settingsRef.current) => {
    // Urejanje prejšnjega timelinea, ki še čaka na pot v engine, bi ga naložilo nazaj
    clearTimeout(engineLoadRef.current.timer); engineLoadRef.current.timer = undefined
    engineSentRef.current = null
    api.selectShow(withProject(entry?.type === 'show' ? (entry as ShowEntry).show : EMPTY_SHOW, settings), id)
  }, [])
  /** Drug showfile: koraki prejšnjega ne veljajo več. Prej je ⌘Z vanj vrnil rundown prejšnjega, autosave pa ga je zapisal. */
  const resetHistory = useCallback(() => {
    historyRef.current.clear()
    rundownHistoryRef.current = { past: [], future: [] }
    lastEditRef.current = 0
    setHistoryTick(n => n + 1)
  }, [])

  // F3a: stare steze po kosih clipa (clipId) se združijo v eno stezo na layer + parameter, ko
  // timeline pride v okno (seja, showfile, obnovitev, uvoz, undo rundowna). Ni undo korak (kot
  // syncShow); vsi timelinei naenkrat, v vsakem oknu z istim rezultatom (deterministično).
  // Ob prvem nalaganju timelinea se zaprejo layerji, ki so "odprti" brez stez (stare datoteke so
  // jih imele odprte; z F3b bi pokazali prazno vrstico + Add parameter). Samo pogled, ne spremeni
  // datoteke (showfileKey ne gleda expanded); pozneje odprt prazen layer ostane odprt.
  const seenEntriesRef = useRef(new Set<string>())
  useEffect(() => {
    if (REMOTE) return
    const seen = seenEntriesRef.current
    const migrate = (list: RundownEntry[]) => {
      let changed = false
      const next = list.map(e => {
        if (e.type !== 'show') return e
        const se = e as ShowEntry
        let show = mergeClipLanes(se.show)
        const merged = show !== se.show
        if (!seen.has(se.id)) {
          seen.add(se.id)
          if (show.tracks.some(t => (t.type === 'layer' || t.type === 'group') && (t as LayerTrack).expanded && !(t as LayerTrack).automations.length))
            show = { ...show, tracks: show.tracks.map(t => (t.type === 'layer' || t.type === 'group') && (t as LayerTrack).expanded && !(t as LayerTrack).automations.length
              ? { ...t, expanded: false } as Track : t) }
        }
        if (show === se.show) return e
        changed = true
        return { ...se, show, ...(merged ? { dirty: true } : {}) }
      })
      return changed ? next : list
    }
    const next = migrate(rundown)
    if (next !== rundown) setRundown(prev => prev === rundown ? next : migrate(prev))
  }, [rundown])

  // ── Autosave ───────────────────────────────────────────────────────────────

  // SHOW mode is part of the session: the lock applies on the tablets too
  const autosaveRef = useRef({ rundown, activeId, showfile, showfileDirty, showMode })
  autosaveRef.current = { rundown, activeId, showfile, showfileDirty, showMode }
  const autosaveKeyRef = useRef('')   // vsebina zadnje zapisane kopije (nespremenjena se ne piše znova)
  const flushAutosave = useCallback(() => {
    // Not before this window has the session: its empty start state saved now (a reload while
    // starting) would win as the newer one next time and replace the real session
    if (REMOTE || !sessionReadyRef.current) return
    const a = autosaveRef.current
    const key = `${showfileKey(a.showfile.name, a.rundown, a.showfile.settings)}|${rundownViewKey(a.rundown)}|${a.activeId}|${a.showfileDirty}|${a.showMode}|${JSON.stringify(a.showfile)}`
    if (key === autosaveKeyRef.current) return
    const ok = writeAutosave({ savedAt: Date.now(), ...a })
    if (ok) autosaveKeyRef.current = key
    setAutosaveFailed(!ok)
  }, [])
  // Kopija za obnovitev v brskalniku (F2): v prostem času, ne med predvajanjem. JSON gostega
  // showa je 15-19 ms; seja v enginu (session.json) je med showom že shranjena, okno pa jo ob
  // ponovnem nalaganju vzame od tam. Ob zaprtju strani (pagehide) se zapiše takoj.
  const autosavePlaying = engineState.playing
  useEffect(() => {
    if (autosavePlaying) return
    let idle: number | undefined
    const t = setTimeout(() => {
      const ric = (window as any).requestIdleCallback as ((cb: () => void, o: { timeout: number }) => number) | undefined
      if (ric) idle = ric(flushAutosave, { timeout: 3000 }); else flushAutosave()
    }, 1500)
    return () => { clearTimeout(t); if (idle !== undefined) (window as any).cancelIdleCallback?.(idle) }
  }, [rundown, activeId, showfile, showfileDirty, showMode, flushAutosave, autosavePlaying])
  useEffect(() => {
    window.addEventListener('pagehide', flushAutosave)
    return () => window.removeEventListener('pagehide', flushAutosave)
  }, [flushAutosave])

  // ── Session sync ───────────────────────────────────────────────────────────
  // The engine keeps the session (session.json in the app's data folder) and passes every
  // change on to the other UIs: the app window and tablets show and edit the same timelines.
  // Each push names the revision it was based on, and a push based on an older one is refused
  // (that UI takes the current session instead), so a UI that missed changes can't overwrite
  // them. Also how the app finds the timelines made in the browser.
  // Deltas (shared/sessionDelta.ts): entries unchanged since that revision go as their id only,
  // both ways; `baseRef` is the rundown this UI and the engine agree on at `sessionRevRef`.
  // Unchanged = the same object (edits always make new ones), so nothing is serialized to
  // find out what changed.
  type Synced = { rundown: RundownEntry[]; activeId: string; showfile: ShowfileMeta; showfileDirty: boolean; showMode: boolean }
  const sameSynced = (a: Synced, b: Synced | null) => !!b && a.rundown === b.rundown && a.activeId === b.activeId &&
    a.showfile === b.showfile && a.showfileDirty === b.showfileDirty && a.showMode === b.showMode
  const lastSyncedRef = useRef<Synced | null>(null)   // last session sent or received
  const baseRef = useRef<RundownEntry[] | null>(null)
  const sessionRevRef = useRef<number | null>(null)
  const pushingRef = useRef(false)
  const [sessionReady, setSessionReady] = useState(false)
  const sessionReadyRef = useRef(false)
  sessionReadyRef.current = sessionReady
  const fullFetchRef = useRef<() => void>(() => {})
  // Timeline, ki ga je nazadnje spremenilo drugo okno (kdaj): undo rundowna ga ne vrne na staro
  const elsewhereRef = useRef(new Map<string, number>())
  const adoptSession = useCallback((d: any, rev: number | null, prevRev?: number | null) => {
    if (rev != null && sessionRevRef.current != null && rev <= sessionRevRef.current) return   // older reply
    // A delta needs the revision it was made on; without it, the whole session is read
    const rundown = applyDelta(d?.rundown, prevRev != null && prevRev === sessionRevRef.current ? baseRef.current : null)
    if (!rundown) { if (d?.rundown) fullFetchRef.current(); return }
    if (rev != null) sessionRevRef.current = rev
    if (!isValidRundown(rundown)) return
    const state: Synced = {
      rundown,
      activeId: rundown.some(e => e.id === d.activeId) ? d.activeId as string : rundown[0].id,
      showfile: (d.showfile ?? NEW_SHOWFILE) as ShowfileMeta,
      showfileDirty: d.showfileDirty ?? true,
      showMode: !!d.showMode,
    }
    for (const e of rundown) {
      const was = rundownRef.current.find(x => x.id === e.id)
      if (was?.type === 'show' && e.type === 'show' && (was as ShowEntry).show !== (e as ShowEntry).show) elsewhereRef.current.set(e.id, Date.now())
    }
    // Drugo okno je odprlo drug showfile (noben vnos ni isti): undo prejšnjega ne velja več
    if (!rundown.some(e => rundownRef.current.some(x => x.id === e.id))) resetHistory()
    baseRef.current = rundown
    lastSyncedRef.current = state
    activeIdRef.current = state.activeId
    setRundown(state.rundown); setActiveId(state.activeId)
    setShowfile(state.showfile); setShowfileDirty(state.showfileDirty)
    setShowMode(state.showMode)
  }, [])
  // Ena cela seja naenkrat (5 MB pri gostem showu); zahteva med njo jo ponovi enkrat po njej
  const fullFetchState = useRef({ busy: false, again: false })
  fullFetchRef.current = () => {
    const st = fullFetchState.current
    if (st.busy) { st.again = true; return }
    st.busy = true
    api.sessionGet().then((s: any) => { if (s?.rundown) adoptSession(s, s.rev ?? null) }, () => {})
      .finally(() => { st.busy = false; if (st.again) { st.again = false; fullFetchRef.current() } })
  }
  const pushFailsRef = useRef(0)
  const pushRetryRef = useRef<ReturnType<typeof setTimeout>>()
  const catchUpRef = useRef<() => Promise<void>>(async () => {})
  const pushSession = useCallback(async () => {
    // One push at a time: the next one must carry the revision the previous one created
    if (pushingRef.current) return
    const cur: Synced = { ...autosaveRef.current }
    if (sameSynced(cur, lastSyncedRef.current)) return
    lastSyncedRef.current = cur
    pushingRef.current = true
    let ok = false
    try {
      const base = sessionRevRef.current != null ? baseRef.current : null
      const r = await api.sessionSet({ savedAt: Date.now(), ...cur, rundown: deltaRundown(cur.rundown, base) }, sessionRevRef.current)
      ok = !!r?.ok
      // Samo novejša revizija: odgovor, ki pride za celim branjem seje, ne sme vzeti njene osnove
      if (ok && r.rev > (sessionRevRef.current ?? -1)) { sessionRevRef.current = r.rev; baseRef.current = cur.rundown }
      else if (r?.data) { sessionRevRef.current = null; baseRef.current = null; adoptSession(r.data, r.rev) }
      pushFailsRef.current = 0; clearTimeout(pushRetryRef.current)
    } catch {
      // Ni prišlo do enginea: znova čez nekaj sekund (ali ob vrnjeni povezavi), ne šele z naslednjo spremembo
      lastSyncedRef.current = null
      const retry = () => {
        clearTimeout(pushRetryRef.current)
        pushRetryRef.current = setTimeout(() => { catchUpRef.current().catch(retry) }, Math.min(30000, 2000 * 2 ** pushFailsRef.current++))
      }
      retry()
    }
    finally { pushingRef.current = false }
    // Changed while the push was on its way (not after a refusal: this UI now shows the
    // engine's session, its own state is the one that was refused)
    if (ok && !sameSynced({ ...autosaveRef.current }, lastSyncedRef.current)) pushSession()
  }, [adoptSession])
  const fetchSession = useCallback(async () => {
    const s = await api.sessionGet()
    if (!s?.rundown) return
    // The newer of the engine's session and this window's own autosave wins; a tablet always
    // shows the engine's
    if (REMOTE || !_restored || (s.savedAt ?? 0) > _restored.savedAt) {
      adoptSession(s, s.rev ?? null)
      // Notice only for unsaved work that autosave didn't write
      if (!REMOTE) setRestoredAt(s.showfile && !s.showfile.autosave && s.showfileDirty ? s.savedAt ?? null : null)
    } else { sessionRevRef.current = s.rev ?? null; baseRef.current = s.rundown }
  }, [adoptSession])
  // Po izpadu povezave: seja enginea, in če je med tem ni spremenil nihče drug, še urejanje, ki do
  // njega ni prišlo. Izbrani timeline in SHOW ostaneta enginova: GO, pritisnjen med izpadom, se ne
  // sme zgoditi z zamudo
  catchUpRef.current = async () => {
    const was = { id: activeIdRef.current, show: showModeRef.current }
    const s = await api.sessionGet()
    if (!s?.rundown) return
    if (lastSyncedRef.current || s.rev !== sessionRevRef.current) {
      if (!lastSyncedRef.current && sessionRevRef.current !== null) infoStore.flash('Your last change did not get through: the timeline was changed on another device meanwhile', 8000)
      // Kar je operater izbral med tem branjem (povezava že dela), velja: engine je že tam
      const picked = activeIdRef.current !== was.id ? activeIdRef.current : null, shown = showModeRef.current
      adoptSession(s, s.rev ?? null)
      if (picked && s.rundown.some((e: RundownEntry) => e.id === picked)) { activeIdRef.current = picked; setActiveId(picked) }
      if (shown !== was.show) setShowMode(shown)
      return
    }
    if (activeIdRef.current === was.id && rundownRef.current.some(e => e.id === s.activeId)) { activeIdRef.current = s.activeId; setActiveId(s.activeId) }
    if (showModeRef.current === was.show) setShowMode(!!s.showMode)
    setTimeout(pushSession, 250)
  }
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    // A tablet must not push its empty start state over the real session: it only becomes
    // ready after reading it (retried until the app answers)
    // The app window with its own autosave can start without the engine; one without (a first
    // start, a fresh browser) waits for it like a tablet, or its empty state would replace it
    const first = () => fetchSession().then(
      () => { if (live) setSessionReady(true) },
      () => { if (!live) return; if (REMOTE || !_restored) timer = setTimeout(first, 2000); else setSessionReady(true) })
    first()
    const unsub = api.onSession(({ data, from, rev, prevRev }: { data: any; from: string | null; rev: number; prevRev?: number }) => {
      if (from === api.clientId) return
      // Brez vsebine (velika sprememba prek tabličnega strežnika): preberi celo sejo
      if (!data) { fullFetchRef.current(); return }
      adoptSession(data, rev, prevRev)
    })
    const unsubRe = api.onReconnect(() => { catchUpRef.current().catch(() => {}) })
    return () => { live = false; clearTimeout(timer); clearTimeout(pushRetryRef.current); unsub(); unsubRe() }
  }, [adoptSession, fetchSession])
  useEffect(() => {
    if (!sessionReady) return
    const t = setTimeout(pushSession, 250)
    return () => clearTimeout(t)
  }, [sessionReady, rundown, activeId, showfile, showfileDirty, showMode, pushSession])

  // Saved-state of the showfile: key of the content last written (null = not known yet)
  const savedKeyRef = useRef<string | null>(null)
  const handleNewShowfile = useCallback(async () => {
    if (!(await flushShowfile())) return
    audioEngineRef.current.stop()
    const entry = makeShowEntry({ ...EMPTY_SHOW, name: 'Timeline 1' }, null, 0)
    selectInEngine(entry, entry.id)
    clearSelection(); setScrollFrame(0); resetHistory()
    clearAutosave()
    savedKeyRef.current = ''
    setRundown([entry]); setActiveId(entry.id)
    // The rig stays the same for a new showfile on this computer
    setShowfile({ ...NEW_SHOWFILE, settings: settingsRef.current }); setShowfileDirty(true); setRestoredAt(null); setShowfileError(null)
    // Fill the new empty show with the current Resolume layers
    api.getComposition().then((comp: ResolumeComposition | null) => {
      if (comp) syncShow(prev => syncLayers(prev, comp))
    })
  }, [setShow])

  const [pxPerFrame, setPxPerFrame] = useState(3)
  const [scrollFrame, setScrollFrame] = useState(0)
  const pxPerFrameRef = useRef(pxPerFrame); pxPerFrameRef.current = pxPerFrame
  const scrollFrameRef = useRef(scrollFrame); scrollFrameRef.current = scrollFrame
  // ── Zoom kot v Live (F5): Z na izbiro ali celo pesem, X nazaj, + / -, cela pesem ob prvem odprtju ──
  const endFrameRef = useRef(0)   // nastavljen spodaj, ko je dolžina timelinea znana
  const [initialViews] = useState(() => REMOTE ? {} : loadViews())   // enkrat ob zagonu, ne ob vsakem renderju
  const viewsRef = useRef<Record<string, TimelineView>>(initialViews)
  const viewOwnerRef = useRef<string | null>(null)   // timeline, čigar pogled je na zaslonu (samo tega shranimo)
  const fitPendingRef = useRef<string | null>(null)
  const zoomBackRef = useRef<TimelineView[]>([])
  const canvasW = () => (document.querySelector('.timeline-canvas-container') as HTMLElement | null)?.clientWidth || Math.max(300, window.innerWidth - 320)
  // Najdlje: cela pesem (najmanj 30 s) in malo zraka; ne trikrat čez konec kot prej
  const minPpf = () => Math.max(PPF_MIN, canvasW() / (Math.max(endFrameRef.current, fpsRef.current * 30) * 1.1))
  const clampPpf = (p: number) => Math.max(minPpf(), Math.min(PPF_MAX, p))
  const fitWhole = () => {
    const end = Math.max(endFrameRef.current, fpsRef.current * 10)
    setPxPerFrame(Math.max(PPF_MIN, Math.min(PPF_MAX, canvasW() / (end * 1.04)))); setScrollFrame(0)
  }
  const zoomTo = useCallback((range: { a: number; b: number } | null) => {
    const cur = { ppf: pxPerFrameRef.current, sf: scrollFrameRef.current }, last = zoomBackRef.current[zoomBackRef.current.length - 1]
    // Isti pogled dvakrat (Z, Z) ni nov korak nazaj
    if (!last || Math.abs(last.ppf - cur.ppf) > 1e-6 || Math.abs(last.sf - cur.sf) > 0.5) zoomBackRef.current = [...zoomBackRef.current.slice(-19), cur]
    autoScrollRef.current = false
    infoStore.set(range ? 'Zoomed to the selection · X = back' : 'Zoomed to the whole song · X = back')
    if (!range) { fitWhole(); return }
    const len = Math.max(range.b - range.a, fpsRef.current)
    setPxPerFrame(clampPpf(canvasW() / (len * 1.1)))
    setScrollFrame(Math.max(0, range.a - len * 0.05))
  }, [])
  const zoomBack = useCallback(() => {
    const v = zoomBackRef.current.pop()
    infoStore.set(v ? 'Back to the previous zoom' : 'No earlier zoom to go back to')
    if (!v) return
    autoScrollRef.current = false
    setPxPerFrame(v.ppf); setScrollFrame(v.sf)
  }, [])
  // Zoom (+ / -, gumbi, ⌘ + kolesce, uščip na sledni ploskvi) vedno okoli playheada: ta ostane na
  // istem mestu na zaslonu; če ga ni na zaslonu, ga pogled pripelje na sredino
  // ownScroll: klicatelj (uščip z dvema prstoma) sam postavi pogled; tu samo merilo, brez premika in sledenja
  const zoomKey = useCallback((f: number, ownScroll = false) => {
    const ppf = pxPerFrameRef.current, sf = scrollFrameRef.current, w = canvasW()
    if (ownScroll) {
      const next = clampPpf(ppf * f)
      pxPerFrameRef.current = next
      setPxPerFrame(next)
      return next
    }
    const ph = frameStore.get()
    const onScreen = ph >= sf && ph <= sf + w / ppf
    const x = onScreen ? (ph - sf) * ppf : w / 2
    // Pogled je spet pri playheadu: med predvajanjem mu spet sledi
    if (!onScreen) autoScrollRef.current = true
    const next = clampPpf(ppf * f), scroll = Math.max(0, ph - x / next)
    // Zrcali takoj: več dogodkov kolesca ali uščipa pred naslednjim renderjem računa od novega pogleda
    pxPerFrameRef.current = next; scrollFrameRef.current = scroll
    setPxPerFrame(next)
    setScrollFrame(scroll)
    return next
  }, [])
  const zoomKeysRef = useRef({ zoomBack, zoomKey })
  zoomKeysRef.current = { zoomBack, zoomKey }
  // Desni dok (F3): zavihki CLIPS / AUTOMATION v traku ob desnem robu; odprti zavihek se zapomni
  // na tej napravi. Brez Arene se CLIPS sam zloži v trak in se odpre, ko je Arena spet tu.
  // CLIPS se ob zagonu odpre šele, ko se Arena oglasi (prej se je odprl in po 3 s zložil)
  const [savedPanel] = useState(loadRightPanel)
  const [rightPanel, setRightPanelState] = useState<RightPanel>(() => savedPanel === 'clips' ? null : savedPanel)
  const panelAutoClosedRef = useRef(savedPanel === 'clips')
  const setRightPanel = useCallback((p: RightPanel) => {
    panelAutoClosedRef.current = false
    setRightPanelState(p)
    saveRightPanel(p)
  }, [])
  const toggleRightPanel = useCallback((p: Exclude<RightPanel, null>) => {
    setRightPanelState(cur => { const next = cur === p ? null : p; saveRightPanel(next); return next })
    panelAutoClosedRef.current = false
    inspectorAutoRef.current = null
  }, [])
  // Zavihek v vrstici doka ali ikona traku (F2c): odpre zavihek, ponoven klik ga ne zapre (to je ✕)
  const selectRightPanel = useCallback((p: Exclude<RightPanel, null>) => {
    setRightPanelState(p); saveRightPanel(p)
    panelAutoClosedRef.current = false
    inspectorAutoRef.current = null
  }, [])
  const showBrowser = rightPanel === 'clips'
  const showAutoPanel = rightPanel === 'automation'
  const showInspector = rightPanel === 'inspector'
  const [widths, setWidths] = useState(loadWidths)
  const widthsRef = useRef(widths); widthsRef.current = widths
  // w: nova širina ali funkcija prejšnje (delilnik pošilja premike hitreje, kot se App riše)
  const setWidth = useCallback((k: 'dock' | 'headers', w: number | ((prev: number) => number)) => setWidths(prev => {
    const v = typeof w === 'function' ? w(prev[k]) : w
    const next = { ...prev, [k]: k === 'dock' ? clampDockW(v) : clampHeadersW(v) }
    return next[k] === prev[k] ? prev : next
  }), [])
  // Zapis širin po koncu vlečenja (ne ob vsakem premiku miške). Ob zagonu nič: privzeti širini se
  // ne zapišeta, da nova privzeta (dok 360, F2c) velja, dokler delilnika ne premakneš
  const widthsInitRef = useRef(widths)
  useEffect(() => {
    if (widths === widthsInitRef.current) return
    const t = setTimeout(() => { try { localStorage.setItem(WIDTHS_KEY, JSON.stringify({ ...widths, rev: 2 })) } catch { /* zasebno okno */ } }, 400)
    return () => clearTimeout(t)
  }, [widths])
  const dragStartW = useRef(0)
  // Izbira odpre inšpektor v doku (prej spodnji pas, ki je stezam vzel 250 px); odznačitev vrne
  // prejšnji zavihek. Odprt CLIPS ostane (vlečenje clipov), INSPECTOR dobi piko.
  const inspectorAutoRef = useRef<RightPanel | 'none' | null>(null)
  // Brez Arene (3 s) se CLIPS zloži v trak (prej 260 px samo "No answer from Resolume"); ko se
  // Arena vrne, se spet odpre, če ga vmes nisi sam zaprl ali odprl drugega
  const resolumeUp = engineState.resolumeConnected
  useEffect(() => {
    if (!resolumeUp) {
      const t = setTimeout(() => setRightPanelState(cur => {
        if (cur !== 'clips') return cur
        panelAutoClosedRef.current = true
        return null
      }), 3000)
      return () => clearTimeout(t)
    }
    if (panelAutoClosedRef.current) { panelAutoClosedRef.current = false; setRightPanelState(cur => cur ?? 'clips') }
  }, [resolumeUp])
  // Način A: v vrstici layerja je čez clipe narisana njegova krivulja (kot v Abletonu)
  const [automationMode, setAutomationMode] = useState(false)
  // Selection is stored by id: clips get re-sorted when moved and tracks can be
  // re-ordered by the Resolume sync, so stored indices would point at the wrong item.
  const [selection, setSelection] = useState<{ trackId: string | null; cueId: string | null }>(
    { trackId: null, cueId: null })
  const hasSelection = !!selection.trackId
  useEffect(() => {
    if (showMode) return
    if (hasSelection) {
      setRightPanelState(cur => {
        // CLIPS (vlečenje clipov) in AUTOMATION (klik na stezo jo izbere) ostaneta; INSPECTOR dobi piko
        if (cur === 'clips' || cur === 'automation' || cur === 'inspector') return cur
        inspectorAutoRef.current = cur ?? 'none'
        return 'inspector'
      })
    } else if (inspectorAutoRef.current !== null) {
      const back = inspectorAutoRef.current
      inspectorAutoRef.current = null
      setRightPanelState(cur => cur === 'inspector' ? (back === 'none' ? null : back) : cur)
    }
  }, [hasSelection, selection.trackId, selection.cueId, showMode])
  const showRef = useRef(show)
  showRef.current = show

  /** Before a change of the rundown itself: one undo step. `whole`: entries whose content
   *  comes back too (another timeline's ✎ edits, cues moved to another layer); otherwise each timeline keeps its own edits. */
  const recordRundown = useCallback((whole?: readonly string[]) => {
    const h = rundownHistoryRef.current
    h.past.push({ rundown: rundownRef.current, activeId: activeIdRef.current, at: Date.now(), whole })
    if (h.past.length > UNDO_STEPS) h.past.shift()
    h.future = []
    for (const t of historyRef.current.values()) t.future = []
    setHistoryTick(n => n + 1)
  }, [])
  // One undo per render: a second one in the same tick (a held ⌘Z) would build on the state
  // before the first one landed
  const undoPendingRef = useRef(false)
  useEffect(() => { undoPendingRef.current = false })
  const undo = useCallback((redo: boolean) => {
    if (undoPendingRef.current) return
    const h = historyRef.current.get(activeIdRef.current)
    const r = rundownHistoryRef.current
    const showStack = h ? (redo ? h.future : h.past) : []
    const rdStack = redo ? r.future : r.past
    const sTop = showStack[showStack.length - 1], rTop = rdStack[rdStack.length - 1]
    // Undo: the latest step; redo: the one taken back last (the earliest of the two)
    const useRundown = !!rTop && (!sTop || (redo ? rTop.at < sTop.at : rTop.at > sTop.at))
    lastEditRef.current = 0
    if (useRundown) {
      const step = rdStack.pop()!
      const cur = rundownRef.current
      ;(redo ? r.past : r.future).push({ rundown: cur, activeId: activeIdRef.current, at: step.at, whole: step.whole })
      // Each timeline still there keeps its own edits since (they are its own undo steps). Timeline iz
      // `whole`, ki je bil po tem koraku še urejan, ostane, kot je: poznejših urejanj ne povozimo
      const whole = (id: string) => !!step.whole?.includes(id)
        && !((elsewhereRef.current.get(id) ?? 0) > step.at)
        && (redo || !(historyRef.current.get(id)?.past.some(p => p.at > step.at)))
      const restored = step.rundown.map(e => {
        const now = cur.find(c => c.id === e.id)
        if (!now || now.type !== 'show' || e.type !== 'show') return e
        return whole(e.id) ? { ...e, show: keepView((e as ShowEntry).show, (now as ShowEntry).show) }
          : { ...e, show: (now as ShowEntry).show, dirty: (now as ShowEntry).dirty }
      })
      undoPendingRef.current = true
      setHistoryTick(n => n + 1)
      setRundown(restored)
      if (!restored.some(e => e.id === activeIdRef.current)) {
        // The timeline in front went away (its adding undone): back to the one before
        const back = restored.some(e => e.id === step.activeId) ? step.activeId : restored[0].id
        const entry = restored.find(e => e.id === back)
        activeIdRef.current = back
        audioEngineRef.current.stop()
        selectInEngine(entry, back)
        setActiveId(back); clearSelection(); setScrollFrame(0)
      }
      return
    }
    if (!h) return
    const from = showStack, to = redo ? h.past : h.future
    let target = from.pop()
    while (target && target.show === showRef.current) target = from.pop()
    if (!target) return
    to.push({ show: showRef.current, at: target.at })
    undoPendingRef.current = true
    setHistoryTick(n => n + 1)
    // View and edit settings stay as they are now (they are not undo steps), and so does
    // what Resolume says now (layer names, colours)
    const cur = showRef.current
    const restored = keepView(target.show, cur)
    const comp = compositionRef.current
    syncShow(comp ? syncLayers(restored, comp) : restored)
  }, [syncShow])
  const undoRef = useRef(undo)
  undoRef.current = undo
  const selectedTrackIdx = (() => {
    const i = show.tracks.findIndex(t => t.id === selection.trackId)
    return i >= 0 ? i : null
  })()
  const selectedCueIdx = (() => {
    if (selectedTrackIdx == null || !selection.cueId) return null
    const t = show.tracks[selectedTrackIdx]
    const i = t.type === 'layer' ? (t as LayerTrack).clips.findIndex(c => c.id === selection.cueId) : -1
    return i >= 0 ? i : null
  })()
  const selectTrack = useCallback((ti: number | null) => {
    setSelection({ trackId: ti != null ? showRef.current.tracks[ti]?.id ?? null : null, cueId: null })
  }, [])
  const selectCue = useCallback((ti: number, ci: number) => {
    const t = showRef.current.tracks[ti]
    const cue = t?.type === 'layer' ? (t as LayerTrack).clips[ci] : undefined
    setSelection({ trackId: t?.id ?? null, cueId: cue?.id ?? null })
  }, [])
  // Izbrana steza (F2e): klik na stezo na časovnici ali desni klik na parameter v panelu; panel
  // parametrov označi njeno vrstico (rumen levi rob). Pogled, ne urejanje.
  const [selectedLaneId, setSelectedLaneId] = useState<string | null>(null)
  const clearSelection = useCallback(() => { setSelection({ trackId: null, cueId: null }); setSelectedLaneId(null) }, [])
  // Klik na stezo izbere njo in njenega lastnika: steza clipa (vezana na kos) izbere ta kos, sicer
  // layer oz. skupino (izbran clip istega layerja ostane, panel preklopi na zavihek steze)
  const selectLane = useCallback((ti: number, autoId: string, atFrame?: number) => {
    const t = showRef.current.tracks[ti] as LayerTrack | undefined
    const lane = t?.automations?.find(a => a.id === autoId)
    if (!t || !lane) return
    setSelectedLaneId(autoId)
    // F3a: steza clipa je skupna vsem kosom: izbere se kliknjen kos (klik na platnu, atFrame), sicer
    // kos pod playheadom, sicer prvi kos clipa
    const fps = showRef.current.frameRate
    const cue = t.type === 'layer' && followsClips(lane) && lane.ref?.scope === 'clip'
      ? (atFrame != null ? cueAtFrame(t.clips, atFrame, fps, lane.ref.clipId) : undefined)
        ?? cueAtFrame(t.clips, frameStore.get(), fps, lane.ref.clipId) ?? t.clips.find(c => followsCue(lane, c))
      : undefined
    setSelection(prev => cue ? (prev.trackId === t.id && prev.cueId === cue.id ? prev : { trackId: t.id, cueId: cue.id })
      : prev.trackId === t.id ? prev : { trackId: t.id, cueId: null })
  }, [])
  const [draggingClip, setDraggingClip] = useState<DragClipData | null>(null)
  // Touch: clips picked in the browser, placed by a tap on the timeline (no drag & drop there)
  const [placing, setPlacing] = useState<DragClipData[] | null>(null)
  const [autoLaneHeights, setAutoLaneHeights] = useState<Record<string, number>>({})
  const [layerRowHeights, setLayerRowHeights] = useState<Record<string, number>>({})
  // Focus (F): one layer open, the others folded to a strip, to work on a dense layer without
  // losing it among the others. A view of this window only: the show keeps its own expanded
  // flags, and the folded layers keep playing their automation.
  const [focusId, setFocusId] = useState<string | null>(null)
  const focusOn = !!focusId && show.tracks.some(t => t.id === focusId && t.type === 'layer')
  const focusOnRef = useRef(focusOn); focusOnRef.current = focusOn
  const focusIdRef = useRef(focusId); focusIdRef.current = focusId
  const viewTracks = useMemo(() => !focusOn ? show.tracks : show.tracks.map(t => t.type !== 'layer' ? t
    : t.id === focusId ? (t as LayerTrack).expanded ? t : { ...t, expanded: true }
    : (t as LayerTrack).expanded ? { ...t, expanded: false } : t), [show.tracks, focusId, focusOn])
  // Rows Auto (F2d): višine vrstic iz proste višine platna ob vsaki spremembi (okno, odprta steza,
  // dok, pregled), samo pogled: nič v show, brez undo in brez Unsaved. Fixed = shranjene višine.
  const rowsAuto = useSyncExternalStore(rowsAutoStore.subscribe, rowsAutoStore.get)
  const rowsAutoRef = useRef(rowsAuto); rowsAutoRef.current = rowsAuto
  const [lanesViewH, setLanesViewH] = useState(0)
  const autoRowsRef = useRef<{ key: string; layers: Record<string, number>; lanes: Record<string, number> } | null>(null)
  // F3b: v načinu A je vrstica layerja visoka vsaj A_MODE_MIN_H (krivulja čez clipe)
  const aModeView = automationMode && !showMode
  const autoRows = useMemo(() => {
    if (!rowsAuto || lanesViewH <= 0) return null
    const next = autoRowHeights(viewTracks, lanesViewH, focusOn ? focusId : null, aModeView ? A_MODE_MIN_H : undefined)
    // Iste višine = isti objekt: platno se ne riše znova po nepotrebnem (memoizirani propsi)
    const prev = autoRowsRef.current
    if (prev && prev.key === next.key) return prev
    autoRowsRef.current = next
    return next
  }, [rowsAuto, lanesViewH, viewTracks, focusOn, focusId, aModeView])
  const effLayerRowHeights = autoRows ? autoRows.layers : layerRowHeights
  const effAutoLaneHeights = autoRows ? autoRows.lanes : autoLaneHeights
  const viewRowHeights = useMemo(() => {
    let out = effLayerRowHeights
    // Način A s stalnimi višinami (Fixed): nižje vrstice layerjev in skupin zrastejo na A_MODE_MIN_H
    if (aModeView && !autoRows) {
      const low = show.tracks.filter(t => (t.type === 'layer' || t.type === 'group') && (out[t.id] ?? DEFAULT_LANE_H) < A_MODE_MIN_H)
      if (low.length) out = { ...out, ...Object.fromEntries(low.map(t => [t.id, A_MODE_MIN_H])) }
    }
    if (!focusOn) return out
    return { ...out, ...Object.fromEntries(show.tracks.filter(t => t.type === 'layer' && t.id !== focusId).map(t => [t.id, MIN_LANE_H])) }
  }, [effLayerRowHeights, show.tracks, focusId, focusOn, aModeView, autoRows])
  // Za tipke (U, A) in pomik do steze s panela: zadnje vrednosti brez novega poslušalca
  const viewRowHeightsRef = useRef(viewRowHeights); viewRowHeightsRef.current = viewRowHeights
  const viewTracksRef = useRef(viewTracks); viewTracksRef.current = viewTracks
  const autoLaneHeightsRef = useRef(effAutoLaneHeights); autoLaneHeightsRef.current = effAutoLaneHeights
  const automationModeRef = useRef(automationMode); automationModeRef.current = automationMode
  const aKeyRef = useRef<{ at: number; was: boolean } | null>(null)
  const setAllExpandedRef = useRef<(on: boolean) => void>(() => {})
  const showAnimatedRef = useRef<() => void>(() => {})
  const toggleFocusRef = useRef(() => {})
  // Each switch starts at the top: the scroll of the other view means nothing here
  useEffect(() => { setScrollY(0) }, [focusId])
  toggleFocusRef.current = () => {
    if (focusOn) { setFocusId(null); return }
    const sel = selectedTrackIdx != null ? show.tracks[selectedTrackIdx] : null
    const target = sel?.type === 'layer' ? sel : show.tracks.find(t => t.type === 'layer' && (t as LayerTrack).automations.length)
    if (target) setFocusId(target.id)
  }
  const [scrollY, setScrollY] = useState(0)
  // Kolesce: premiki enega okvirja zaslona se seštejejo v eno upodobitev (F2: trackpad pošlje več
  // dogodkov na okvir, vsak je bil upodobitev celega Appa)
  const scrollAccRef = useRef({ dy: 0, raf: 0 })
  const handleScrollY = useCallback((delta: number) => {
    const acc = scrollAccRef.current
    acc.dy += delta * 0.8
    if (acc.raf) return
    acc.raf = requestAnimationFrame(() => {
      const dy = acc.dy
      acc.dy = 0; acc.raf = 0
      setScrollY(prev => Math.max(0, prev + dy))
    })
  }, [])
  useEffect(() => () => cancelAnimationFrame(scrollAccRef.current.raf), [])
  const handleScrollYTo = useCallback((y: number) => setScrollY(Math.max(0, y)), [])
  const autoScrollRef = useRef(true)
  // Back from SHOW to SETUP: the editor's timeline shows where the playhead is now (it wasn't on
  // screen during the show, the view would still be where editing stopped)
  const wasShowRef = useRef(showMode)
  useEffect(() => {
    const was = wasShowRef.current
    wasShowRef.current = showMode
    if (!was || showMode) return
    autoScrollRef.current = true
    const f = frameStore.get(), vf = canvasW() / pxPerFrame
    setScrollFrame(prev => f >= prev && f <= prev + vf * 0.75 ? prev : Math.max(0, f - Math.floor(vf * 0.25)))
  }, [showMode])

  // ── Engine tick ────────────────────────────────────────────────────────────

  useEffect(() => {
    const unsub = api.onTick((state: EngineState) => {
      // The frame goes to the frame store (only what shows it re-renders); the app
      // re-renders when the rest changes (play / stop, connection)
      // Tablica: lokalna ura zgladi ticke, ki prek Wi-Fi pridejo v sunkih
      if (REMOTE) remoteTick(state); else frameStore.set(state.frame)
      setEngineState(prev => sameEngineState(prev, state) ? prev : state)
      // Zvočna steza sledi playheadu (tudi LTC, ki skače): ustavljen transport ustavi zvok
      if (!REMOTE) {
        const audio = audioEngineRef.current
        if (state.playing && audioLoadedRef.current) audio.follow(state.frame)
        else if (audio.isPlaying) audio.stop()
      }
      if (state.playing && autoScrollRef.current) {
        setScrollFrame(prev => {
          // Ref, ne pxPerFrame iz časa naročnine: zoom (kolesce, uščip) premakne pogled za novo
          // merilo že pred renderjem, star ppf bi tu playhead vrgel na drugo mesto (pregled 22. 12.)
          const ppfNow = pxPerFrameRef.current
          const cw = canvasW()
          const vf = cw / ppfNow
          const px = (state.frame - prev) * ppfNow
          if (px > cw * 0.75) return state.frame - Math.floor(vf * 0.25)
          if (px < 0) return Math.max(0, state.frame)
          return prev
        })
      }
    })
    return unsub
  }, [pxPerFrame])

  // Play / Stop / locate from a tablet: the audio track (played here) follows
  useEffect(() => REMOTE ? undefined : api.onTransportCmd(({ frame, playing, from }: { frame: number; playing: boolean; from: string | null }) => {
    if (from === api.clientId) return
    if (playing && audioLoadedRef.current) audioEngineRef.current.play(frame)
    else audioEngineRef.current.stop()
  }), [])

  // Ticks only arrive while the frame changes, so the connection status needs its own
  // event, plus one query at startup in case that event fired before we subscribed
  // A tablet back from a dropped link asks again: a Stop during the gap sent no tick (a stale
  // "playing" would also skip the second tap STOP asks for in SHOW mode)
  useEffect(() => {
    const read = () => api.getState().then((s: EngineState | null) => { if (s) { if (REMOTE) remoteTick(s); else frameStore.set(s.frame); setEngineState(s) } }, () => {})
    read()
    const unsubRe = api.onReconnect(read)
    const unsub = api.onResolumeStatus(({ connected }: { connected: boolean }) =>
      setEngineState(s => ({ ...s, resolumeConnected: connected })))
    return () => { unsub?.(); unsubRe() }
  }, [])

  // ── Resolume composition updates ───────────────────────────────────────────

  // Latest composition JSON: drives layer sync, the parameter picker, the live strip in
  // the layer headers and the automation target resolver
  const [composition, setComposition] = useState<ResolumeComposition | null>(null)
  const compositionRef = useRef(composition)
  compositionRef.current = composition

  useEffect(() => {
    const unsub = api.onCompositionUpdate((comp: ResolumeComposition) => {
      setComposition(comp)
      syncShow(prev => syncLayers(prev, comp))
    })
    return unsub
  }, [setShow])

  useEffect(() => {
    api.getComposition().then((comp: ResolumeComposition | null) => {
      if (!comp) return
      setComposition(comp)
      syncShow(prev => syncLayers(prev, comp))
    })
  }, [setShow])

  // Timeline, ki pride v ospredje, sledi Areni takoj in ne šele ob naslednjem branju kompozicije
  // (do 5 s): po ponovnem nalaganju kompozicije ima še stare id-je clipov, njegove steze
  // parametrov clipov pa do uskladitve nimajo cilja in engine zanje ne pošlje nič
  useEffect(() => {
    const comp = compositionRef.current
    if (comp) syncShow(prev => syncLayers(prev, comp))
  }, [activeId, syncShow])

  // ── Automation targets: stable ref → live Resolume parameter id ─────────────

  // Lanes the operator took over in Resolume (lane id → their value, normalized) and the REC
  // switch: when armed, operator changes become keyframes at the playhead instead
  const [overrides, setOverrides] = useState<Record<string, number>>({})
  const [recordArmed, setRecordArmed] = useState(false)
  useEffect(() => api.onOverrides((m: Record<string, number>) => setOverrides(m)), [])
  // SHOW: brez zapisovanja (gumb tam ni viden; premik v Areni je v SHOW vedno MANUAL)
  useEffect(() => { if (!REMOTE) api.setRecordArmed(recordArmed && !showMode) }, [recordArmed, showMode])
  useEffect(() => REMOTE ? undefined : api.onRecord(({ laneId, value, option, paramId, wait }: { laneId: string; value: number; option?: string; paramId?: number; wait?: boolean }) => {
    if (showModeRef.current) return
    if (wait) {
      const p = freeParamsRef.current.get(paramId ?? 0)
      if (p) infoStore.set(`AUTO-KEY: let go of ${p.info.ref.label} for a moment, then turn it again`)
      return
    }
    if (paramId !== undefined) { recordFreeRef.current(paramId, value, option); return }
    showRef.current.tracks.forEach((t, ti) => {
      if (t.type !== 'layer' && t.type !== 'group') return
      const ai = (t as LayerTrack | GroupTrack).automations.findIndex(a => a.id === laneId)
      if (ai < 0) return
      if (isLocked(t, showRef.current.tracks)) { infoStore.set(`AUTO-KEY: ${t.name} is locked, no key written`); return }
      // Parameter clipa zunaj njegovih kosov: točka tam ne bi igrala in je ne bi bilo videti
      const lane = (t as LayerTrack).automations[ai]
      if (t.type === 'layer' && followsClips(lane) && lane.ref?.scope === 'clip'
        && !cueAtFrame((t as LayerTrack).clips, frameStore.get(), showRef.current.frameRate, lane.ref.clipId)) {
        infoStore.set('AUTO-KEY: the playhead is not over this clip, no key written')
        return
      }
      handleAddKeyframe(ti, ai, frameStore.get(), value, option)
    })
  }), [])
  const recordFreeRef = useRef<(paramId: number, value: number, option?: string) => void>(() => {})
  const handleReenable = useCallback((ids?: string[]) => { api.reenableAutomation(ids) }, [])

  // Resolume layer transition per timeline layer (seconds; clip changes blend over it): drawn
  // as a ramp at each clip start. The key keeps the map stable across polls (canvas props).
  const transitionKey = useMemo(() => show.tracks.map(t => {
    if (t.type !== 'layer') return ''
    const tr = layerTransition(composition?.layers?.find(l => l?.id === (t as LayerTrack).resolumeLayerId))
    return tr ? `${t.id}=${tr.seconds}` : ''
  }).filter(Boolean).join('|'), [composition, show.tracks])
  const transitionSecs = useMemo(() => Object.fromEntries(transitionKey ? transitionKey.split('|')
    .map(kv => { const i = kv.lastIndexOf('='); return [kv.slice(0, i), Number(kv.slice(i + 1))] }) : []) as Record<string, number>, [transitionKey])

  const arenaTempo = useMemo(() => {
    const t = (composition as any)?.tempocontroller?.tempo
    return t?.id != null ? { id: t.id as number, value: Number(t.value) } : null
  }, [composition])

  // The clock as the app window sees it (it decodes LTC); tablets show the window's, published
  const localClock = useMemo<ClockStatus>(() => ({
    ltcSelected: isLtcSource(show.clock.source),
    ltcActive,
    ltcNotHere: ltcOutside && isLtcSource(show.clock.source)
      ? `incoming LTC is outside this timeline (starts at ${show.clock.offset || '00:00:00:00'})${followTc ? '' : ' · Follow TC is off'}` : null,
  }), [show.clock.source, show.clock.offset, ltcActive, ltcOutside, followTc])
  const [remoteClock, setRemoteClock] = useState<ClockStatus | null>(null)
  useEffect(() => { if (!REMOTE) api.clockPublish?.(localClock) }, [localClock])
  useEffect(() => {
    if (!REMOTE) return
    const adopt = (c: ClockStatus | null) => { if (c) setRemoteClock(c) }
    api.clockGet?.().then(adopt, () => {})
    const unsubRe = api.onReconnect(() => { api.clockGet?.().then(adopt, () => {}) })
    const unsub = api.onClock?.(adopt)
    return () => { unsub?.(); unsubRe() }
  }, [])
  // Without the window's report a tablet knows only the timeline's setting, not the signal
  const clock: ClockStatus = REMOTE ? remoteClock ?? { ltcSelected: false, ltcActive: false, ltcNotHere: null } : localClock

  // Taken-over lanes with a name an operator recognises: "Layer 2 › Rotation Y"
  const manualLanes = useMemo(() => {
    const out: { id: string; name: string }[] = []
    for (const t of show.tracks) {
      if (t.type !== 'layer' && t.type !== 'group') continue
      for (const a of (t as LayerTrack).automations) {
        if (!(a.id in overrides)) continue
        const label = a.ref?.label ?? a.name
        out.push({ id: a.id, name: `${t.name} › ${label.includes(' › ') ? label.split(' › ').pop() : label}` })
      }
    }
    return out
  }, [show.tracks, overrides])

  // Cues on an empty slot, layers / groups Arena doesn't have (stable while nothing changes)
  const missingNow = useMemo(() => missingOf(show, composition), [show, composition])
  const missingK = missingKey(missingNow)
  const missing = useMemo(() => missingNow, [missingK])
  // Clipi, v Areni prestavljeni na drug layer ali deck: vsi timelinei rundowna (ključ iz vsebine)
  const movedK = useMemo(() => JSON.stringify([...new Set(rundown.flatMap(e => e.type === 'show'
    ? movedClips((e as ShowEntry).show, composition).map(m => `${m.name}: ${m.from} → ${m.to}`) : []))]), [rundown, composition])
  const movedNames = useMemo(() => JSON.parse(movedK) as string[], [movedK])
  // The same array while the decks stay the same: a new one every composition poll (2 s)
  // repainted the whole timeline
  const decksKey = JSON.stringify(decksOf(composition))
  const decks = useMemo(() => JSON.parse(decksKey) as ReturnType<typeof decksOf>, [decksKey])
  const selectedDeck = decks.find(d => d.selected)

  // ── Showfile: name, save, autosave ─────────────────────────────────────────
  // One file holds every timeline. A new showfile is named after the Resolume composition
  // and, with autosave on, saved to Documents/Resolume Timeline as soon as it has a name.
  // Only the app window writes files (a tablet's changes reach it through the session).
  const compositionName = String(rv((composition as any)?.name, '') ?? '').trim()
  const compositionNameRef = useRef(compositionName)
  compositionNameRef.current = compositionName
  const showfileName = showfile.name || compositionName || 'Untitled showfile'
  const showfileRef = useRef(showfile)
  showfileRef.current = showfile

  useEffect(() => {
    if (!REMOTE && sessionReady && !showfile.name && compositionName) setShowfile(s => s.name ? s : { ...s, name: compositionName })
  }, [sessionReady, showfile.name, compositionName])
  useEffect(() => {
    if (REMOTE || !sessionReady || !showfile.autosave || showfile.path || !showfile.name) return
    let live = true
    api.showfileDefaultPath(showfile.name).then((p: string) => {
      if (live && p) setShowfile(s => s.path ? s : { ...s, path: p })
    }).catch(() => {})
    return () => { live = false }
  }, [sessionReady, showfile.autosave, showfile.path, showfile.name])

  // Unsaved changes: the content differs from what was last written
  useEffect(() => {
    if (REMOTE || !sessionReady) return
    const t = setTimeout(() => {
      const key = showfileKey(showfile.name, rundown, showfile.settings)
      if (savedKeyRef.current === null) savedKeyRef.current = showfileDirty ? '' : key   // first check after start
      setShowfileDirty(key !== savedKeyRef.current)
    }, 300)
    return () => clearTimeout(t)
  }, [sessionReady, rundown, showfile.name, showfile.settings])

  const writeShowfile = useCallback(async (path: string, name: string) => {
    const { rundown: rd, activeId: aid, showfile: sf } = autosaveRef.current
    const key = showfileKey(name, rd, sf.settings)
    let r: { ok: boolean; savedAt?: number; error?: string } | null = null
    const comp = compositionNameRef.current || undefined
    try {
      // Engine ima isto sejo (zadnja potisnjena, nič na poti): showfile napiše iz svoje kopije
      // (F2: brez 5 MB prek IPC). Drugače, ali če je njegova revizija drugačna, gre vsebina od tu.
      const rev = sessionRevRef.current
      if (rev != null && api.showfileWriteSession && !pushingRef.current && sameSynced({ ...autosaveRef.current }, lastSyncedRef.current)) {
        r = await api.showfileWriteSession(path, name, aid, comp, rev)
        if ((r as { stale?: boolean } | null)?.stale) r = null
      }
      if (!r) r = await api.showfileWrite(path, showfileData(sf, name, rd, aid, comp))
    } catch (e) { r = { ok: false, error: String(e) } }
    if (!r?.ok) { setShowfileError(`The showfile could not be saved: ${r?.error ?? 'unknown error'}`); return false }
    savedKeyRef.current = key
    setShowfileError(null); setShowfileSavedAt(r.savedAt ?? Date.now())
    setShowfileDirty(showfileKey(name, autosaveRef.current.rundown, autosaveRef.current.showfile.settings) !== key)
    return true
  }, [])

  /** Pred zamenjavo showfilea (New, Open): kar autosave še ni zapisal (zadnja ~1,3 s), gre na disk zdaj. */
  const flushShowfile = async (): Promise<boolean> => {
    const { showfile: sf, rundown: rd } = autosaveRef.current
    if (REMOTE || !sf.autosave || !sf.path || !sf.name || showfileKey(sf.name, rd, sf.settings) === savedKeyRef.current) return true
    if (await writeShowfile(sf.path, sf.name)) return true
    // Med predvajanjem brez okna: ustavilo bi nit okna, z njo LTC z vhoda okna in mini okno
    if (engineRef.current.playing) {
      setFileNotice({ title: 'Showfile not saved', detail: 'New and Open wait: the last changes could not be written to the file. Stop first to go on without them' })
      return false
    }
    return window.confirm(`The last changes of "${sf.name}" could not be saved to its file (disk full, read-only or unplugged?). Continue without them?`)
  }

  // Autosave: a second after the last change
  useEffect(() => {
    if (REMOTE || !sessionReady || !showfile.autosave || !showfile.path || !showfile.name || !showfileDirty) return
    const t = setTimeout(() => { writeShowfile(showfile.path!, showfile.name) }, 1000)
    return () => clearTimeout(t)
  }, [sessionReady, showfile.autosave, showfile.path, showfile.name, showfile.settings, showfileDirty, rundown, writeShowfile])

  const handleSaveShowfile = useCallback(async () => {
    if (REMOTE) return   // files live on the computer running the app
    const sf = showfileRef.current
    const name = sf.name || compositionNameRef.current || 'Untitled showfile'
    const path: string = sf.path ?? await api.showfileDefaultPath(name)
    if (sf.path !== path || sf.name !== name) setShowfile(s => ({ ...s, name, path }))
    await writeShowfile(path, name)
  }, [writeShowfile])
  const saveRef = useRef(handleSaveShowfile)
  saveRef.current = handleSaveShowfile

  const handleSaveShowfileAs = useCallback(async () => {
    if (REMOTE) return
    const path: string | null = await api.showfileSaveAs(showfileRef.current.name || compositionNameRef.current || 'Untitled showfile')
    if (!path) return
    const name = path.split(/[\\/]/).pop()!.replace(/\.rtshow$/i, '')
    setShowfile(s => ({ ...s, name, path }))
    await writeShowfile(path, name)
  }, [writeShowfile])

  // Renaming the showfile renames its file too
  const handleRenameShowfile = useCallback(async (raw: string) => {
    const name = raw.trim()
    const sf = showfileRef.current
    if (REMOTE || !name || name === sf.name) return
    let path = sf.path
    if (path) {
      const r = await api.showfileRename(path, name).catch(() => null)
      if (!r?.ok) { setFileNotice({ title: 'Showfile not renamed', detail: 'the file could not be renamed: the name stays as it was' }); return }
      path = r.path
    }
    setShowfile(s => ({ ...s, name, path }))
  }, [])

  const handleToggleAutosave = useCallback(() => {
    setShowfile(s => ({ ...s, autosave: !s.autosave }))
  }, [])

  const [laneStatus, setLaneStatus] = useState<LaneStatusMap>({})
  const laneStatusRef = useRef(laneStatus)
  laneStatusRef.current = laneStatus
  const sentTargetsRef = useRef('')
  const [clipCacheTick, setClipCacheTick] = useState(0)
  const clipFetchAtRef = useRef(new Map<number, number>())
  // Clip s skritega decka je v etru: njegove steze dobijo parametre, ki v Areni zdaj res veljajo
  useEffect(() => REMOTE ? undefined : api.onClip?.((c: any) => { rememberClip(c); setClipCacheTick(n => n + 1) }), [])
  useEffect(() => {
    const { status, targets, updates } = resolveShow(show, composition)
    if (updates.length) {
      // Migration of old lanes / refreshed ranges; the effect runs again with the new show
      syncShow(prev => {
        const tracks = [...prev.tracks]
        for (const u of updates) {
          const lt = tracks[u.trackIdx] as LayerTrack
          if (!lt || (lt.type !== 'layer' && (lt as Track).type !== 'group') || !lt.automations[u.autoIdx]) continue
          const autos = [...lt.automations]
          autos[u.autoIdx] = { ...autos[u.autoIdx], ...u.updates }
          tracks[u.trackIdx] = { ...lt, automations: autos }
        }
        return { ...prev, tracks }
      })
    }
    setLaneStatus(prev => JSON.stringify(prev) === JSON.stringify(status) ? prev : status)
    // Clips of decks Resolume isn't showing: fetch them by id (works while they play) so
    // their lanes resolve; this runs again with every composition poll until it succeeds
    const elsewhere = new Set<number>()
    for (const t of show.tracks) if (t.type === 'layer')
      for (const a of (t as LayerTrack).automations)
        if (status[a.id]?.state === 'elsewhere' && a.ref?.clipId != null) elsewhere.add(a.ref.clipId)
    // At most one attempt per clip every 2 s: this effect also runs on every edit / REC key
    const now = Date.now()
    for (const id of elsewhere) {
      if (now - (clipFetchAtRef.current.get(id) ?? 0) < 2000) continue
      clipFetchAtRef.current.set(id, now)
      api.getClipById(id).then((json: any) => {
        if (json?.id === id) { rememberClip(json); setClipCacheTick(n => n + 1) }
      }).catch(() => {})
    }
    const key = JSON.stringify(targets)
    // Ne pred sejo in kompozicijo: prazen seznam bi ob ponovnem nalaganju okna ustavil steze, ki tečejo
    if (key !== sentTargetsRef.current && !REMOTE && sessionReady && composition) {
      sentTargetsRef.current = key
      api.setTargets(targets)
    }
  }, [show, composition, setShow, clipCacheTick, sessionReady])

  // The engine gets the timeline after every edit. A drag or a REC pass edits 60 times a second,
  // and each load is a full copy over IPC that the engine re-parses: at most every 50 ms (the
  // first edit at once, the last one always)
  const engineShowRef = useRef(engineShow)
  engineShowRef.current = engineShow
  const engineLoadRef = useRef<{ at: number; timer?: ReturnType<typeof setTimeout> }>({ at: 0 })
  // Engine dobi samo spremembe od zadnjega poslanega (F2, sessionDelta.deltaShow); ne pozna ga
  // (drug timeline izbran, engine na novo, zavrnjen show): cel show
  const engineSentRef = useRef<{ show: Show; seq: number } | null>(null)
  const engineSeqRef = useRef(Math.floor(Math.random() * 1e9))   // naključen začetek: dve okni (Chrome QA) se ne zamenjata
  const sendEngineShow = useCallback((cur: Show) => {
    const prev = engineSentRef.current, seq = ++engineSeqRef.current
    engineSentRef.current = { show: cur, seq }
    const full = () => api.loadShowDirect(cur, seq)
    if (!prev || !api.loadShowDelta) { full(); return }
    api.loadShowDelta(deltaShow(cur, prev.show), prev.seq, seq).then((r: { ok?: boolean } | null) => {
      // Ni uspelo in ni prišlo nič novejšega: cel show
      if (!r?.ok && engineSentRef.current?.seq === seq) full()
    }, () => { if (engineSentRef.current?.seq === seq) full() })
  }, [])
  useEffect(() => {
    // Ne pred sejo: začetni prazen timeline okna (privzeti naslov Arene) bi šel v engine, ta pa bi
    // ob ponovnem nalaganju okna za trenutek zamenjal show, ki teče
    if (REMOTE || !sessionReady) return
    const l = engineLoadRef.current
    if (l.timer) return
    const wait = 50 - (performance.now() - l.at)
    const load = () => { l.timer = undefined; l.at = performance.now(); sendEngineShow(engineShowRef.current) }
    if (wait <= 0) load(); else l.timer = setTimeout(load, wait)
  }, [engineShow, sessionReady])
  useEffect(() => () => clearTimeout(engineLoadRef.current.timer), [])

  // Parameters go back to their Resolume default when the timeline lets go of them:
  // - an edit takes one out of automation at the playhead (its lane removed, or its keyframes
  //   deleted / moved so the playhead is no longer inside them)
  // - another timeline is selected: every parameter the previous one automated, except those
  //   the new one sets at its start (its lanes send them; resetting would flash)
  const releaseRef = useRef<{ entryId: string; show: Show } | null>(null)
  const showNowRef = useRef(show)
  showNowRef.current = show
  useEffect(() => {
    const prev = releaseRef.current
    releaseRef.current = { entryId: activeId, show }
    if (REMOTE || !prev || prev.show === show) return
    // The lanes the engine sends: a disabled lane or a muted layer / group never drove its
    // parameter, so letting go of it must not reset what the operator set by hand
    const lanes = (s: Show, sentOnly = true) => {
      const out = new Map<string, AutomationSubTrack>()
      if (!sentOnly) {
        for (const t of s.tracks) if (t.type === 'layer' || t.type === 'group')
          for (const a of (t as LayerTrack | GroupTrack).automations) out.set(a.id, a)
        return out
      }
      const mutedGroups = new Set(s.tracks.filter(t => t.type === 'group' && (t as GroupTrack).muted).map(t => (t as GroupTrack).resolumeGroupId))
      for (const t of s.tracks) {
        if (t.type !== 'layer' && t.type !== 'group') continue
        const tr = t as LayerTrack | GroupTrack
        if (tr.muted || (t.type === 'layer' && (t as LayerTrack).groupId != null && mutedGroups.has((t as LayerTrack).groupId!))) continue
        for (const a of tr.automations) if (a.enabled !== false) out.set(a.id, a)
      }
      return out
    }
    // Before: what was sent; now: every lane (one just disabled or muted is not "removed")
    const before = lanes(prev.show), now = lanes(show, false)
    // Parameters a show holds at a frame: resolved against the composition (lanes an edit has
    // just made aren't in laneStatus yet)
    const heldBy = (s: Show, frame: number) => {
      const targets = resolveShow(s, compositionRef.current).targets
      return new Set([...lanes(s).values()].filter(a => laneCovers(a, frame, s.frameRate)).map(a => targets[a.id]?.paramId))
    }
    // The previous timeline's lanes were resolved; the new one's aren't yet, resolve them here
    const status = laneStatusRef.current
    const paramOf = (id: string) => { const st = status[id]; return st?.state === 'ok' ? st.info?.id : undefined }
    if (prev.entryId !== activeId) {
      const comp = compositionRef.current
      const held = heldBy(show, 0)
      // A layer the new timeline doesn't start a clip on is cleared, and with a layer transition
      // its old clip blends out for that long: its parameters go back to default once it's gone
      // (resetting them at once would bring a faded-out clip back for the blend)
      const startsOn = (layerId: number) => show.tracks.find(t => t.type === 'layer' && (t as LayerTrack).resolumeLayerId === layerId &&
        (t as LayerTrack).clips.some(c => smpteToFrames(c.time, show.frameRate) === 0)) as LayerTrack | undefined
      // delay (ms) → parameters; id 0 = a clip parameter of a deck not shown, the engine resets it later
      const later = new Map<number, { id: number; ref: ParamRef | null }[]>()
      const reset = (id: number, ref: ParamRef | undefined, delay: number) => later.set(delay, [...(later.get(delay) ?? []), { id, ref: ref?.scope === 'clip' ? ref : null }])
      const done = new Set<number>()
      for (const t of prev.show.tracks) {
        if (t.type !== 'layer' && t.type !== 'group') continue
        const lt = t as LayerTrack
        if (!lt.automations.some(a => before.has(a.id))) continue   // muted: it sent nothing
        const layer = t.type === 'layer' ? comp?.layers?.find(l => l?.id === lt.resolumeLayerId) : null
        const blendMs = Math.round((layerTransition(layer)?.seconds ?? 0) * 1000)
        const next = t.type === 'layer' ? startsOn(lt.resolumeLayerId) : undefined
        for (const a of lt.automations) {
          if (!before.has(a.id)) continue
          const paramId = paramOf(a.id) ?? (status[a.id]?.state === 'elsewhere' && a.ref?.scope === 'clip' ? 0 : undefined)
          if (paramId === undefined || (paramId && (held.has(paramId) || done.has(paramId)))) continue
          done.add(paramId)
          // Still showing after the switch: the new timeline's clip on this layer, or the layer it starts one on
          const showing = a.ref?.scope === 'clip' ? next?.clips.some(c => c.clipId === a.ref!.clipId && smpteToFrames(c.time, show.frameRate) === 0)
            : t.type === 'group' || !!next
          reset(paramId, a.ref, showing || !blendMs ? 0 : blendMs + BLEND_SETTLE_MS)
        }
      }
      const send = (ps: { id: number; ref: ParamRef | null }[]) => api.resetParams(ps.map(p => p.id), ps.map(p => p.ref))
      for (const [delay, params] of later) {
        if (!delay) { send(params); continue }
        // After the blend: unless the timeline selected by then (the operator may have switched
        // again, even back) drives the parameter at its playhead
        setTimeout(() => {
          const keep = heldBy(showNowRef.current, frameStore.get())
          const go = params.filter(p => !p.id || !keep.has(p.id))
          if (go.length) send(go)
        }, delay)
      }
      return
    }
    const T = frameStore.get(), fr = show.frameRate
    let held: Set<number | undefined> | null = null
    for (const [id, old] of before) {
      const cur = now.get(id)
      // Removed (it had keyframes), or no longer covering the playhead after the edit
      const released = cur ? laneCovers(old, T, fr) && !laneCovers(cur, T, fr) : old.keyframes.length > 0
      const paramId = released ? paramOf(id) : undefined
      if (paramId === undefined) continue
      held ??= heldBy(show, T)   // only when something was let go (edits run at drag rate)
      if (!held.has(paramId)) api.resetParams([paramId], [old.ref?.scope === 'clip' ? old.ref : null])
    }
  }, [show, activeId])

  // ── LTC decoder lifecycle ──────────────────────────────────────────────────

  const ltcEnabledShows = rundown.filter(
    (e): e is ShowEntry => e.type === 'show' && isLtcSource(e.show.clock.source)
  )
  const ltcShouldRun = !REMOTE && ltcEnabledShows.length > 0
  const ltcShouldRunRef = useRef(ltcShouldRun); ltcShouldRunRef.current = ltcShouldRun
  // The input decoded: the selected timeline's (else the first LTC timeline's), on the device
  // and channel the project has for it
  const ltcInput = decodedLtcInput(rundown, show.clock.source)
  const ltcDeviceId = (ltcInput === 'b' ? settings.ltcB : settings.ltcA).device ?? ''
  const ltcChannelIdx = (ltcInput === 'b' ? settings.ltcB : settings.ltcA).channel
  const ltcOffset = (ltcInput === 'b' ? settings.ltcB : settings.ltcA).offset
  const ltcOffsetRef = useRef(ltcOffset); ltcOffsetRef.current = ltcOffset

  // Values the running decoder reads without restarting it (a Follow TC switch to a
  // timeline with another frame rate must not drop the signal)
  const ltcInputRef = useRef(ltcInput)
  ltcInputRef.current = ltcInput
  const fpsRef = useRef(fps)
  fpsRef.current = fps
  const freewheelRef = useRef(show.clock.freewheelFrames ?? 5)
  freewheelRef.current = show.clock.freewheelFrames ?? 5
  const ltcGenRef = useRef(0)
  const ltcWarningRef = useRef<{ text: string; raw?: string } | null>(null)   // fps signala ni fps timelinea
  // Drug fps (timeline, ✎): dekoder teče naprej, opozorilo presodi naslednja sličica
  useEffect(() => { ltcWarningRef.current = null; ltcDecoderRef.current.setFps(fps) }, [fps])

  // Vhod okna (getUserMedia), ki ga ob zagonu ni bilo ali je bil iztaknjen: ko se naprave spremenijo, signala
  // pa ni, se dekoder zažene znova. Vhod kartice (native:) to dela v enginu
  const [ltcRestart, setLtcRestart] = useState(0)
  const ltcActiveRef = useRef(ltcActive); ltcActiveRef.current = ltcActive
  useEffect(() => {
    const md = navigator.mediaDevices
    if (REMOTE || !ltcShouldRun || ltcDeviceId.startsWith('native:') || !md?.addEventListener) return
    let t: ReturnType<typeof setTimeout> | undefined
    const changed = () => { clearTimeout(t); t = setTimeout(() => { if (!ltcActiveRef.current) setLtcRestart(n => n + 1) }, 1500) }
    md.addEventListener('devicechange', changed)
    return () => { clearTimeout(t); md.removeEventListener('devicechange', changed) }
  }, [ltcShouldRun, ltcDeviceId])

  useEffect(() => {
    const decoder = ltcDecoderRef.current
    const gen = ++ltcGenRef.current
    if (REMOTE) return   // the app on the computer decodes LTC
    if (!ltcShouldRun) {
      decoder.stop().then(() => { if (ltcGenRef.current === gen) { setLtcActive(false); setLtcOutside(false); if (sessionReadyRef.current) api.sendLtcStop() } })   // ne ob nalaganju okna: show teče
      return
    }
    // "LTC live" means frames are arriving. When they stop for longer than the freewheel
    // window, the indicator goes off and the timeline runs on by its own clock. Izgubo zazna
    // worklet po zvočni uri (dolga naloga v oknu ne more sprožiti lažne); časovnik tu je samo
    // rezerva za primer, ko zvok sploh ne teče več (naprava izklopljena).
    // Vhod kartice (F5c): sličice, izgubo, Follow TC in REC ARENA vodi engine; okno samo prikaže
    const lost = () => {
      clearTimeout(lostTimer); setLtcActive(false); setLtcOutside(false)
      if (!decoder.engineApplies) api.sendLtcStop('lost')
    }
    decoder.onLost = lost
    let lostTimer: ReturnType<typeof setTimeout> | undefined
    const follower = new LtcFollower()
    decoder.onFrame = (_abs, hh, mm, ss, ff, engine, at) => {
      const tc = ltcText(shiftLtc({ hh, mm, ss, ff }, ltcOffsetRef.current, fpsRef.current))
      ltcTcStore.set(tc)
      // Sličice pobrišejo napako vhoda, opozorilo o fps pa ostane (ista vrednost: brez renderja)
      setLtcError(ltcWarningRef.current)
      setLtcActive(true)
      clearTimeout(lostTimer)
      if (engine) {
        setLtcOutside(engine.outside)
        lostTimer = setTimeout(lost, (engine.lostAfterMs ?? ltcLostAfterMs(freewheelRef.current, fpsRef.current)) + LTC_LOST_FALLBACK_MS)
        return
      }
      api.sendLtcTc?.(tc, ltcInputRef.current)
      const rec = arenaRecRef.current
      const d = follower.frame(hh, mm, ss, ff, {
        rundown: rundownRef.current, activeId: activeIdRef.current, activeShow: showRef.current,
        input: ltcInputRef.current, offset: ltcOffsetRef.current, fps: fpsRef.current, freewheelFrames: freewheelRef.current,
        followTc: followTcRef.current, detached: !!engineRef.current.detached || !!engineRef.current.ltcOff,
        recArmedIdle: rec.armed && rec.state === 'idle', now: performance.now(),
      })
      // REC ARENA: ukaz tik pred začetnim TC (Arena potrebuje ~40 ms)
      if (d.recInMs !== null) {
        setArenaRec({ state: 'starting' })
        const id = activeIdRef.current
        clearTimeout(recStartTimerRef.current)
        recStartTimerRef.current = setTimeout(() => {
          if (arenaRecRef.current.state !== 'starting') return   // preklicano (Stop, REC ARENA)
          // UNLINK ali drug timeline v tej sekundi: snemanje ne velja zanj
          if (id !== activeIdRef.current || engineRef.current.detached) { setArenaRec({ state: 'idle' }); return }
          void beginArenaRecordingRef.current()
        }, Math.max(0, d.recInMs - (at ? Math.max(0, Date.now() - at) : 0)))
      }
      if (d.follow) selectEntryRef.current(d.follow)
      if (d.frame !== null) api.sendLtcFrame(d.frame, at)
      else if (d.stop) api.sendLtcStop('outside')   // ni TC tega timelinea: ne teče (enkrat na izbrani timeline)
      setLtcOutside(d.outside)
      decoder.setLostMs(d.lostAfterMs)
      lostTimer = setTimeout(lost, d.lostAfterMs + LTC_LOST_FALLBACK_MS)
    }
    // Napaka vhoda (dovoljenje za mikrofon, kanal, ki ga ni, ni pomočnika) je vidna, ne samo v konzoli
    const ltcLabel = () => `LTC ${ltcInputRef.current.toUpperCase()}`
    decoder.onError = (msg, raw) => { console.error('[LTC]', raw); setLtcError({ text: `${ltcLabel()}: ${msg}`, raw }) }
    ltcWarningRef.current = null
    decoder.onWarning = (w) => { console.warn('[LTC]', w); ltcWarningRef.current = { text: `${ltcLabel()}: ${w}` }; setLtcError(ltcWarningRef.current) }
    setLtcError(null)   // nov zagon (naprava, kanal): staro sporočilo ne velja več
    decoder.start(ltcDeviceId || undefined, ltcChannelIdx, fpsRef.current)
    return () => {
      clearTimeout(lostTimer)
      decoder.onLost = undefined
      // A newer run of this effect owns the state by the time the old decoder has stopped.
      // Brez sendLtcStop: ob novem zagonu (druga naprava, kanal) bi ustavil show, ki teče naprej,
      // ob sesutju okna pa izgubo ugotovi enginov ltcWatch
      decoder.stop().then(() => { if (ltcGenRef.current === gen) { setLtcActive(false); setLtcOutside(false) } })
      // LTC izklopljen (ne samo druga naprava ali kanal): transport takoj, ne šele čez ~1,2 s (ltcWatch)
      if (!ltcShouldRunRef.current) api.sendLtcStop()
    }
  }, [ltcShouldRun, ltcDeviceId, ltcChannelIdx, ltcRestart])

  // ── Snap to grid (per show, like rulerMode) ────────────────────────────────

  // The stored grid is kept as is: a musical grid survives removing and re-setting the BPM
  const setSnap = useCallback((patch: { on?: boolean; grid?: SnapGrid }) => {
    syncShow(prev => ({ ...prev, snap: { on: snapOf(prev).on, grid: prev.snap?.grid ?? 'auto', ...patch } }))
  }, [setShow])
  const toggleSnapRef = useRef(() => {})
  toggleSnapRef.current = () => {
    if (activeShowEntry) syncShow(prev => ({ ...prev, snap: { on: !snapOf(prev).on, grid: prev.snap?.grid ?? 'auto' } }))
  }

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // ⌘S / Ctrl+S: save the showfile, from anywhere
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyS' && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        saveRef.current()
        return
      }
      // ⌘L: Setlist (vsi vnosi večera); tudi iz njegovega filtra (zapre ga)
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyL' && !e.shiftKey && !e.altKey) {
        e.preventDefault(); setSetlistOpen(o => !o); return
      }
      // ⌘+ / ⌘- / ⌘0: UI size (F2d, okno appa; brskalnik obdrži svoj zoom). Po znaku na tipki:
      // slovenska tipkovnica ima + in - drugje
      if (UI_SIZE_SUPPORTED && (e.metaKey || e.ctrlKey) && !e.altKey) {
        const k = e.key
        if (k === '+' || k === '=' || e.code === 'NumpadAdd') { e.preventDefault(); uiSizeStore.step(1); return }
        if (k === '-' || k === '_' || e.code === 'NumpadSubtract') { e.preventDefault(); uiSizeStore.step(-1); return }
        if ((k === '0' || e.code === 'Numpad0') && !e.shiftKey) { e.preventDefault(); uiSizeStore.set('auto'); return }
      }
      // ⌘. : UNLINK / RELINK (stikalo za silo), tudi iz besedilnega polja
      if ((e.metaKey || e.ctrlKey) && e.code === 'Period' && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        if (!e.repeat) toggleUnlinkRef.current()
        return
      }
      // Text fields keep their keys; sliders and checkboxes don't (Home/Space on a focused
      // fader would move it to its minimum and auto-key that as a keyframe)
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return
      if (e.target instanceof HTMLInputElement && !['range', 'checkbox'].includes(e.target.type)) return
      // ⌘Z / ⌘⇧Z: undo / redo the timeline edits (text fields keep their own undo)
      if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ' && !e.altKey) {
        e.preventDefault()
        if (!showModeRef.current) undoRef.current(e.shiftKey)
        return
      }
      if (e.code === 'Space') {
        e.preventDefault()
        // Auto-repeat of a held key is not a second press (it would confirm the SHOW stop)
        if (e.repeat) return
        if (engineRef.current.playing) {
          stopRef.current()
        } else {
          playRef.current()
        }
      }
      if (e.code === 'Home') { e.preventDefault(); toStartRef.current() }
      if ((e.code === 'Enter' || e.code === 'NumpadEnter') && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault()
        if (!e.repeat) confirmedGoRef.current(1)
      }
      // F: focus on the selected layer / back to all layers (an editor view, not in SHOW mode)
      if (e.code === 'KeyF' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat && !showModeRef.current) {
        e.preventDefault(); toggleFocusRef.current(); return
      }
      // U: samo animirane steze odprte; ⇧U: vse zaprte (pogled urejevalnika)
      if (e.code === 'KeyU' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && !showModeRef.current) {
        e.preventDefault()
        if (e.shiftKey) setAllExpandedRef.current(false); else showAnimatedRef.current()
        return
      }
      // A: način avtomatizacije. Kratek pritisk preklopi, držanje samo pokuka (kot v Abletonu)
      if (e.code === 'KeyA' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !showModeRef.current) {
        e.preventDefault()
        if (!e.repeat) {
          aKeyRef.current = { at: performance.now(), was: automationModeRef.current }
          setAutomationMode(true)
        }
        return
      }
      // Zoom (F5): X nazaj na prejšnji zoom, + / - okoli playheada (Z je na platnu: pozna izbiro)
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat) {
        // Po znaku na tipki (e.key), ne po mestu: slovenska tipkovnica ima + in - drugje
        if (e.key.toLowerCase() === 'x' && !e.shiftKey) { e.preventDefault(); zoomKeysRef.current.zoomBack(); return }
        if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') { e.preventDefault(); zoomKeysRef.current.zoomKey(1.5); return }
        if (e.key === '-' || e.code === 'NumpadSubtract') { e.preventDefault(); zoomKeysRef.current.zoomKey(1 / 1.5); return }
      }
      // H: Rows Auto / Fixed (F2c, orodna vrstica); ⌥H: gostota Compact / Normal (F8; ne v SHOW)
      if ((e.code === 'KeyH' || e.key.toLowerCase() === 'h') && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.repeat && !showModeRef.current) {
        e.preventDefault()
        if (e.altKey) { rowsAutoStore.set(false); rowKeysRef.current.setDensity(densityRef.current === 'compact' ? 'normal' : 'compact') }
        else rowKeysRef.current.setRowsAuto(!rowsAutoRef.current)
        return
      }
      // ⌥0 do ⌥3: zavihki desnega doka
      if (e.altKey && !e.metaKey && !e.ctrlKey && !e.repeat && ['Digit0', 'Digit1', 'Digit2', 'Digit3'].includes(e.code)) {
        e.preventDefault()
        if (e.code === 'Digit1') toggleRightPanel('clips')
        else if (e.code === 'Digit0') setRightPanel(null)
        else if (!showModeRef.current) toggleRightPanel(e.code === 'Digit2' ? 'automation' : 'inspector')
        return
      }
      // ?: the keyboard shortcuts
      if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); setShowKeys(o => !o); return }
      // N: snap to grid on / off (as in DaVinci Resolve); an edit setting, so not in SHOW mode
      if (e.code === 'KeyN' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat && !showModeRef.current) {
        e.preventDefault()
        toggleSnapRef.current()
      }
      // Delete / Backspace on clips: the timeline canvas deletes its clip selection
    }
    window.addEventListener('keydown', handler)
    const up = (e: KeyboardEvent) => {
      const k = aKeyRef.current
      if (e.code !== 'KeyA' || !k) return
      aKeyRef.current = null
      setAutomationMode(performance.now() - k.at > 350 ? k.was : !k.was)
    }
    window.addEventListener('keyup', up)
    // Okno izgubi fokus z držanim A (⌘Tab): keyup ne pride, pokukanje se konča tu
    const blur = () => { const k = aKeyRef.current; if (k) { aKeyRef.current = null; setAutomationMode(k.was) } }
    window.addEventListener('blur', blur)
    return () => { window.removeEventListener('keydown', handler); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur) }
  }, [])

  // ── Transport ──────────────────────────────────────────────────────────────

  // LTC vodi timeline: PLAY in STOP ne naredita nič (gumba sta zaklenjena; tu tipke, MIDI in mini okno)
  const ltcLocked = () => {
    if (!engineRef.current.ltcLed) return false
    infoStore.flash(LTC_LOCK_TITLE)
    return true
  }
  const handlePlay = useCallback(() => {
    if (ltcLocked()) return
    // UNLINKED: Arena je spet timelinova, na notranjo uro od tam, kjer bi pesem zdaj bila (ve engine; zvok
    // gre za tickom). Brez snemanja: to se začne na začetku timelinea
    if (engineRef.current.detached) { api.play(); return }
    if (arenaRecRef.current.armed && arenaRecRef.current.state === 'idle' && !isLtcSource(showRef.current.clock.source)) {
      // The aligned start runs where the recorder is: the app window
      if (REMOTE) api.remoteCommand('play')
      else startAlignedRecording()
      return
    }
    api.play()
    if (audioLoadedRef.current) audioEngineRef.current.play(frameStore.get())
  }, [])
  const playRef = useRef(handlePlay)
  playRef.current = handlePlay

  // ── Arena recording (Arena's Record button, over OSC) ───────────────────────
  // Armed + Play: the timeline goes to its start, Arena starts recording, and the timeline
  // starts the moment Arena has created the file (~40 ms): so the recording's first frame is
  // the timeline start. With LTC the command is sent just before the start TC instead.
  // Recording stops at the timeline end or on Stop, then the arm is released (one take).
  type ArenaRec = { armed: boolean; state: 'idle' | 'starting' | 'recording'; file: string | null; error: string | null; waiting?: boolean }
  const [arenaRec, setArenaRecState] = useState<ArenaRec>({ armed: false, state: 'idle', file: null, error: null })
  const arenaRecRef = useRef(arenaRec)
  const setArenaRec = useCallback((patch: Partial<ArenaRec>) => {
    // Vsaka sprememba stanja (začetek, konec) pobriše "čaka na clip" prejšnjega posnetka
    arenaRecRef.current = { ...arenaRecRef.current, ...(patch.state ? { waiting: false } : {}), ...patch }
    setArenaRecState(arenaRecRef.current)
  }, [])
  const recSeenPlayingRef = useRef(false)
  const recStartTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)   // LTC v oknu: ukaz tik pred začetnim TC
  const beginArenaRecordingRef = useRef<() => Promise<boolean>>(async () => false)

  // Izid ukaza za snemanje (iz okna ali iz enginea, ki ga z LTC z vhoda kartice pošlje sam)
  const arenaRecStarted = useCallback((r: { ok?: boolean; file?: string | null; dir?: string; cancelled?: boolean } | null): boolean => {
    if (r?.cancelled) return false   // Stop med začenjanjem: stanje je že postavil, kdor je preklical
    if (!r?.ok) {
      // No file within 1.5 s: don't run a take that may not be recording (or is misaligned)
      api.recordStop()
      setArenaRec({ state: 'idle', error: `Arena did not start recording (watched ${r?.dir ?? 'the recordings folder'}). Check Arena's Record panel.` })
      return false
    }
    setArenaRec({ state: 'recording', file: r.file ?? null })
    return true
  }, [setArenaRec])
  const beginArenaRecording = useCallback(async (): Promise<boolean> => {
    setArenaRec({ state: 'starting', error: null })
    recSeenPlayingRef.current = false
    return arenaRecStarted(await api.recordStart())
  }, [setArenaRec, arenaRecStarted])

  beginArenaRecordingRef.current = beginArenaRecording
  // REC ARENA na timelineu z LTC z vhoda kartice: ukaz pošlje engine ob pravem času, okno vodi stanje
  useEffect(() => REMOTE ? undefined : api.onLtcRec?.((m: { phase: string; ok?: boolean; file?: string | null; dir?: string; cancelled?: boolean }) => {
    if (m.phase === 'starting') { setArenaRec({ state: 'starting', error: null }); recSeenPlayingRef.current = false }
    else if (m.phase === 'cancelled') { if (arenaRecRef.current.state === 'starting') setArenaRec({ state: 'idle' }) }   // brez recordStop: snemanje se ni začelo
    else if (arenaRecRef.current.state === 'starting') arenaRecStarted(m)
  }), [setArenaRec, arenaRecStarted])

  // Arenina plošča Recording ima svoje trajanje in začetek, ki prevladata nad REC ARENA: brez tega je
  // gumb kazal REC do konca pesmi, posnetek pa je bil dolg 2 s. Timeline teče naprej.
  useEffect(() => REMOTE ? undefined : api.onRecWatch?.((m: { state: 'ended' | 'waiting' | 'lost'; seconds?: number; on?: boolean }) => {
    const recording = arenaRecRef.current.state === 'recording'
    if (m.state === 'waiting') { if (recording) setArenaRec({ waiting: !!m.on }) }
    else if (m.state === 'ended') {
      if (recording) setArenaRec({ state: 'idle', armed: false, error: `Arena ended the recording by itself after ${m.seconds} s. For the whole timeline set the duration to no fixed duration in Arena's Recording panel.` })
    } else if (arenaRecRef.current.state === 'idle')
      setArenaRec({ error: 'Arena saved no recording: it was waiting for the next clip. Set Arm to Immediate in Arena\'s Recording panel.' })
  }), [setArenaRec])

  const startAlignedRecording = useCallback(async () => {
    api.stop(); audioEngineRef.current.stop()
    api.locate(0); setScrollFrame(0); autoScrollRef.current = true
    if (!(await beginArenaRecording())) return
    api.play()
    if (audioLoadedRef.current) audioEngineRef.current.play(0)
  }, [beginArenaRecording])

  const stopArenaRecording = useCallback(() => {
    if (arenaRecRef.current.state === 'idle') return
    clearTimeout(recStartTimerRef.current)
    api.recordStop()
    setArenaRec({ state: 'idle', armed: false })
  }, [setArenaRec])

  // REC ARENA button: arm / disarm, or stop a take (timeline na LTC teče naprej, tudi ko je signal izgubljen). On a tablet or phone the app window does it
  const toggleArenaRec = useCallback(() => {
    if (REMOTE) { api.remoteCommand('arenaRec'); return }
    if (arenaRecRef.current.state !== 'idle') { stopArenaRecording(); if (!isLtcSource(showRef.current.clock.source)) { api.stop(); audioEngineRef.current.stop() } return }
    setArenaRec({ armed: !arenaRecRef.current.armed, error: null })
  }, [stopArenaRecording, setArenaRec])
  const toggleArenaRecRef = useRef(toggleArenaRec)
  toggleArenaRecRef.current = toggleArenaRec

  // The app window reports its recording state to tablets and phones and takes their requests;
  // they show the window's state as their own
  // Okno, naloženo znova sredi snemanja, stanje prevzame od enginea: sicer bi javilo, da ne snema,
  // Arena pa bi snemala čez konec pesmi. Začetka, ki ga je vodilo prejšnje okno, ne more dokončati: prekliče ga
  const [recKnown, setRecKnown] = useState(REMOTE)
  useEffect(() => {
    if (REMOTE) return
    api.arenaRecGet().then((r: ArenaRec | null) => {
      if (!r || arenaRecRef.current.state !== 'idle' || arenaRecRef.current.armed) return
      if (r.state === 'starting') api.recordStop()
      else setArenaRec(r)
    }, () => {}).finally(() => setRecKnown(true))
  }, [setArenaRec])
  useEffect(() => {
    if (!REMOTE && recKnown) api.arenaRecPublish?.(arenaRec)
  }, [arenaRec, recKnown])
  useEffect(() => {
    if (REMOTE) {
      const adopt = (r: ArenaRec | null) => { if (r) setArenaRec(r) }
      api.arenaRecGet?.().then(adopt, () => {})
      const unsubRe = api.onReconnect(() => { api.arenaRecGet?.().then(adopt, () => {}) })
      const unsub = api.onArenaRec?.(adopt)
      return () => { unsub?.(); unsubRe() }
    }
    return api.onRemoteCmd?.(({ cmd }: { cmd: string }) => {
      if (cmd === 'arenaRec') toggleArenaRecRef.current()
      else if (cmd === 'play' && !engineRef.current.playing) playRef.current()
      // The mini show window (it asked for the second tap itself, SHOW-mode rules included)
      else if (cmd === 'stop') stopNowRef.current()
      else if (cmd === 'go') goRef.current(1)
      else if (cmd === 'back') goRef.current(-1)
      // To the timeline's start, as Home does; not while a SHOW runs (the playhead is locked)
      else if (cmd === 'start') toStartRef.current()
    })
  }, [setArenaRec])

  const handleStop = useCallback(() => {
    if (ltcLocked()) return
    // Stop, medtem ko Arena snemanje šele začenja: velja tudi zanj, sicer bi se timeline takoj zatem pognal
    if (!REMOTE && arenaRecRef.current.state === 'starting') stopArenaRecording()
    api.stop(); autoScrollRef.current = true; audioEngineRef.current.stop()
  }, [stopArenaRecording])
  const stopNowRef = useRef(handleStop)   // a stop already confirmed (the mini window's second tap)
  stopNowRef.current = handleStop

  // SHOW mode while playing: stopping takes a second press within STOP_CONFIRM_MS (a stray
  // Space must not stop a running show) and the playhead can't be moved by clicks
  // The same confirmation guards switching timelines from the rundown while the show runs
  const [stopArmed, setStopArmed] = useState<string | null>(null)   // 'stop' or the entry id clicked
  const stopArmedRef = useRef<string | null>(null)
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const disarm = useCallback(() => {
    clearTimeout(stopTimerRef.current)
    stopArmedRef.current = null; setStopArmed(null)
  }, [])
  const armedAtRef = useRef(0)
  /** SHOW mode while playing: true the first time (armed, do nothing), true again only after
   *  the confirmation window; false = go ahead. */
  const needsConfirm = useCallback((what: string) => {
    // Unlinked (the emergency switch) counts as running: Arena still plays the show
    const running = engineRef.current.playing || !!engineRef.current.detached
    if (!showModeRef.current || !running) { disarm(); return false }
    if (stopArmedRef.current === what) {
      // A double-click's second click: still armed, the real confirmation comes later
      if (performance.now() - armedAtRef.current < CONFIRM_MIN_MS) return true
      disarm(); return false
    }
    armedAtRef.current = performance.now()
    clearTimeout(stopTimerRef.current)
    stopArmedRef.current = what; setStopArmed(what)
    stopTimerRef.current = setTimeout(disarm, STOP_CONFIRM_MS)
    return true
  }, [disarm])
  const requestStop = useCallback(() => {
    if (ltcLocked()) return
    if (needsConfirm('stop')) return
    handleStop()
  }, [handleStop, needsConfirm])
  // The emergency switch (timecode gone wrong): UNLINK stops this timeline and lets go of Arena,
  // whose clips play on; the same button again (RELINK) puts it back on its clock (with LTC running
  // it jumps to the timecode). One press each way (user's choice 2026-12-07). GO / another
  // timeline works as usual and ends it too (engine-host setDetached).
  const requestUnlink = useCallback((on: boolean) => {
    // Gumbi so takrat onemogočeni: tu ⌘., MIDI (engine zavrne tudi sam)
    if (!on && engineRef.current.relinkWaits) { infoStore.flash(RELINK_WAITS_TITLE); return }
    disarm()
    api.setDetached(on)
  }, [disarm])
  // A transport that stopped or started by itself (LTC lost / back) drops a pending confirmation
  useEffect(() => { disarm() }, [engineState.playing, disarm])
  useEffect(() => () => clearTimeout(stopTimerRef.current), [])
  const stopRef = useRef(requestStop)
  stopRef.current = requestStop
  // To the timeline's start (Home, the mini window's ⏮); not while a SHOW plays (the playhead is
  // locked). The audio track follows: this window's own locate doesn't come back to it.
  const toStart = useCallback(() => {
    if (showLockedRef()) return
    api.locate(0); setScrollFrame(0); autoScrollRef.current = true
    if (engineRef.current.playing && audioLoadedRef.current) audioEngineRef.current.play(0)
    else audioEngineRef.current.stop()
  }, [])
  const toStartRef = useRef(toStart)
  toStartRef.current = toStart

  const handleLocate = useCallback((frame: number) => {
    if (showLockedRef()) return
    api.locate(frame); setScrollFrame(Math.max(0, frame - 50))
    if (engineRef.current.playing && audioLoadedRef.current) audioEngineRef.current.play(frame)
    else audioEngineRef.current.stop()
  }, [])

  const handleSeek = useCallback((frame: number) => {
    if (showLockedRef()) return
    autoScrollRef.current = false; api.locate(frame)
    if (engineRef.current.playing && audioLoadedRef.current) audioEngineRef.current.play(frame)
    else audioEngineRef.current.stop()
  }, [])

  // ── Rundown management ─────────────────────────────────────────────────────

  // Nov vnos gre za aktivnega (ali za izbranega iz menija), ne na konec (F4: pri 30 pesmih je bil
  // nov zavihek izven zaslona). Kot Insert Scene v Abletonu.
  const insertAfter = (list: RundownEntry[], entry: RundownEntry, afterId?: string) => {
    const at = list.findIndex(e => e.id === (afterId ?? activeIdRef.current))
    const i = at < 0 ? list.length : at + 1
    return [...list.slice(0, i), entry, ...list.slice(i)]
  }
  const handleAddShow = useCallback((afterId?: string) => {
    const idx = rundown.length
    const timelines = rundown.filter(e => e.type === 'show').length
    const entry = makeShowEntry({ ...EMPTY_SHOW, name: `Timeline ${timelines + 1}` }, null, idx)
    recordRundown()
    setRundown(prev => insertAfter(prev, entry, afterId))
    setActiveId(entry.id)
    selectInEngine(entry, entry.id); audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0)
  }, [rundown.length])

  // Kopija timelinea ali premora takoj za njim (kontekstni meni zavihka, Setlist)
  const handleDuplicateEntry = useCallback((id: string) => {
    const src = rundownRef.current.find(e => e.id === id)
    if (!src) return
    const copy: RundownEntry = src.type === 'show'
      ? { ...(src as ShowEntry), id: newEntryId(), dirty: true, show: { ...withNewIds(structuredClone((src as ShowEntry).show)), name: `${(src as ShowEntry).show.name || 'Timeline'} copy` } }
      : { ...(src as BreakEntry), id: newEntryId(), label: `${(src as BreakEntry).label || 'Break'} copy` }
    recordRundown()
    setRundown(prev => insertAfter(prev, copy, id))
  }, [recordRundown])

  // Import a timeline exported as a file: it becomes part of this showfile
  const handleImportTimeline = useCallback(async () => {
    if (REMOTE) return   // files live on the computer running the app
    const result = await api.openShowFile()
    if (!result) return
    if ('error' in result) { setFileNotice({ title: 'Timeline not imported', detail: result.error }); return }
    setFileNotice(null)
    const idx = rundown.length
    const entry = makeShowEntry(result.show, null, idx)
    recordRundown()
    setRundown(prev => insertAfter(prev, entry))
    setActiveId(entry.id)
    selectInEngine(entry, entry.id); audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0)
  }, [rundown.length])

  const handleAddBreak = useCallback((afterId?: string) => {
    const entry = makeBreakEntry()
    recordRundown()
    setRundown(prev => insertAfter(prev, entry, afterId))
  }, [recordRundown])

  const rundownRef = useRef(rundown)
  rundownRef.current = rundown
  // engineSelected: engine je timeline že izbral sam (Follow TC z vhoda kartice, F5c); okno samo prevzame izbiro
  const handleSelectEntry = useCallback((id: string, engineSelected = false) => {
    if (id === activeId) return
    // The new timeline starts at 0, stopped. An LTC timeline runs as soon as its own
    // timecode arrives (never on the internal clock from the old timeline's position).
    // The engine loads it and locates in one step: a plain locate would still recall the old one.
    const entry = rundownRef.current.find(e => e.id === id)
    if (engineSelected && !entry) return
    if (!engineSelected) selectInEngine(entry, id)
    else { clearTimeout(engineLoadRef.current.timer); engineLoadRef.current.timer = undefined; engineSentRef.current = null }
    audioEngineRef.current.stop()
    setActiveId(id)
    clearSelection(); setScrollFrame(0)
    autoScrollRef.current = true
  }, [activeId])

  // GO: step through the rundown. Ignores repeats within 300 ms so a double press
  // cannot skip an entry.
  const selectEntryRef = useRef(handleSelectEntry)
  selectEntryRef.current = handleSelectEntry
  // Follow TC z vhoda kartice ali GO s tablice: engine je timeline že naložil in ustavil, okno ga samo izbere
  useEffect(() => REMOTE ? undefined : api.onLtcFollow?.(({ id, from }: { id: string; from?: string }) => {
    if (typeof id === 'string' && (!from || from !== api.clientId)) selectEntryRef.current(id, true)
  }), [])
  const lastGoRef = useRef(0)
  const handleGo = useCallback((direction: 1 | -1) => {
    const now = performance.now()
    if (now - lastGoRef.current < 300) return
    lastGoRef.current = now
    const idx = rundown.findIndex(e => e.id === activeId)
    const target = rundown[idx + direction]
    if (target) handleSelectEntry(target.id)
  }, [rundown, activeId, handleSelectEntry])
  const goRef = useRef(handleGo)
  goRef.current = handleGo
  // GO / BACK from a button or Enter: while a SHOW plays it takes a second press, like a card
  // (one stray Enter would load the next timeline and stop the show)
  const confirmedGo = useCallback((direction: 1 | -1) => {
    const target = rundown[rundown.findIndex(e => e.id === activeId) + direction]
    if (target && !needsConfirm(target.id)) handleGo(direction)
  }, [rundown, activeId, needsConfirm, handleGo])
  const confirmedGoRef = useRef(confirmedGo)
  confirmedGoRef.current = confirmedGo

  // ── UNLINK s tipke (⌘.) in ukazi z MIDI kontrolerja ──────────────────────────
  // Kot gumb UNLINK: velja v SHOW, med predvajanjem in ko je že odklopljeno (RELINK)
  const toggleUnlinkRef = useRef(() => {})
  toggleUnlinkRef.current = () => {
    const e = engineRef.current
    const on = unlinkSwitch(e).relink
    if (!showModeRef.current && !e.playing && !on) return
    requestUnlink(!on)
  }
  const [midiOpen, setMidiOpen] = useState(false)
  const [midiMap, setMidiMap] = useState<MidiMap>(() => REMOTE ? {} : loadMidiMap())
  const [midiStatus, setMidiStatus] = useState<MidiStatus | null>(null)
  const [midiLearn, setMidiLearn] = useState<MidiAction | null>(null)
  const midiRouter = useMemo(() => new MidiRouter(REMOTE ? {} : loadMidiMap(), a => {
    if (a === 'unlink') toggleUnlinkRef.current()
    else if (a === 'go') confirmedGoRef.current(1)
    else if (engineRef.current.playing) stopRef.current()
    else playRef.current()
  }, () => { setMidiLearn(null); setMidiMap({ ...midiRouter.map }); saveMidiMap(midiRouter.map) }),
  [])
  // Postavitve (F7, VIEW › Layout): pripravljena razporeditev panelov za delo
  useEffect(() => {
    const onLayout = (e: Event) => {
      const name = (e as CustomEvent<string>).detail
      if (name === 'zoom-fit') { zoomTo(null); return }
      if (name === 'zoom-back') { zoomKeysRef.current.zoomBack(); return }
      if (name === 'rows-auto' || name === 'rows-fixed') { rowsAutoStore.set(name === 'rows-auto'); return }
      if (name === 'edit') { setRightPanel('clips'); setAutomationMode(false) }
      else if (name === 'automation') { setRightPanel('automation'); setAutomationMode(true); handleShowAnimatedRef.current() }
      else if (name === 'preshow') { setRightPanel(null); setAutomationMode(false); handleSetAllExpandedRef.current(false); zoomTo(null) }
      else if (name === 'reset') {
        setRightPanel('clips'); setAutomationMode(false); setWidth('dock', DOCK_DEFAULT_W); setWidth('headers', HEADERS_DEFAULT_W); zoomTo(null)
      }
    }
    window.addEventListener(LAYOUT_EVENT, onLayout)
    return () => window.removeEventListener(LAYOUT_EVENT, onLayout)
  }, [])
  useEffect(() => {
    const open = () => setMidiOpen(true)
    window.addEventListener(MIDI_EVENT, open)
    return () => window.removeEventListener(MIDI_EVENT, open)
  }, [])
  // MIDI se odpre šele, ko je kaj dodeljeno ali je okno MIDI odprto (brskalnik vpraša za dovoljenje)
  const midiOn = !REMOTE && (midiOpen || Object.keys(midiMap).length > 0)
  useEffect(() => { if (midiOn) return startMidi(midiRouter, setMidiStatus) }, [midiOn, midiRouter])
  useEffect(() => {
    midiRouter.monitor = midiOpen
    if (!midiOpen) { midiRouter.learn = null; setMidiLearn(null) }
  }, [midiOpen, midiRouter])

  const handleReconnect = useCallback(() => {
    const r = settingsRef.current.resolume
    api.connectResolume(r.host, r.oscPort, r.restPort)
  }, [])

  const handleDeleteEntry = useCallback((id: string) => {
    if (rundown.length <= 1) return  // always keep at least one
    recordRundown()   // ⌘Z brings a deleted timeline back, with everything on it
    const next = rundown.filter(e => e.id !== id)
    if (id === activeIdRef.current) {
      // The running show is going away: stop before switching to another one. Izbere se soseda
      // (naslednji na istem mestu, na koncu prejšnji), ne prvi v seznamu (F4)
      const neighbour = next[Math.min(rundown.findIndex(e => e.id === id), next.length - 1)]
      selectInEngine(neighbour, neighbour.id); audioEngineRef.current.stop()
      clearSelection(); setScrollFrame(0)
      setActiveId(neighbour.id)
    }
    setRundown(next)
  }, [rundown, clearSelection])

  // ── Clip v Areni na drugem layerju: cuei in steze gredo za njim (followLayer.ts) ──
  // Vsi timelinei hkrati, en undo korak. Načrt se ob potrditvi izračuna znova (Arena se je vmes lahko spremenila).
  const [followPlan, setFollowPlan] = useState<FollowPlanEntry[] | null>(null)
  const followPlanRef = useRef(followPlan)
  followPlanRef.current = followPlan
  const planFollow = useCallback(() => {
    const comp = compositionRef.current
    if (!comp) return []
    return rundownRef.current.flatMap(e => {
      if (e.type !== 'show' || !movedClips((e as ShowEntry).show, comp).length) return []
      const show = (e as ShowEntry).show
      const r = followMoved(syncLayers(show, comp), comp, p => `${p}${Date.now()}-${uid++}`)
      return r.moved.length ? [{ id: e.id, name: show.name, r }] : []
    })
  }, [])
  const openFollow = useCallback(() => { const p = planFollow(); setFollowPlan(p.length ? p : null) }, [planFollow])
  const applyFollow = useCallback(() => {
    if (engineRef.current.playing || showModeRef.current) return   // okno medtem pove, zakaj ne
    const plan = planFollow()
    // Arena ali timeline se je med odprtim oknom spremenil: najprej pokaže, kaj bi naredil zdaj
    const key = (p: FollowPlanEntry[]) => JSON.stringify(p.map(({ id, r: { show: _s, ...r } }) => [id, r]))
    if (plan.length && key(plan) !== key(followPlanRef.current ?? [])) { setFollowPlan(plan); return }
    setFollowPlan(null)
    if (!plan.length || plan.some(p => p.r.locked.length)) return
    recordRundown(plan.map(p => p.id))
    lastEditRef.current = 0   // naslednje urejanje je svoj undo korak
    clearSelection()
    setRundown(prev => prev.map(e => {
      const p = e.type === 'show' ? plan.find(x => x.id === e.id) : undefined
      return p ? { ...(e as ShowEntry), show: p.r.show, dirty: true } : e
    }))
  }, [planFollow, recordRundown, clearSelection])

  const handleReorder = useCallback((newOrder: RundownEntry[]) => {
    recordRundown()
    setRundown(newOrder)
  }, [recordRundown])

  const handleEditEntry = useCallback((id: string, updates: Partial<Pick<BreakEntry, 'color' | 'notes' | 'label' | 'duration'>> & {
    name?: string; clock?: { source: Show['clock']['source']; offset: string; freewheelFrames: number }; frameRate?: number
    tempo?: Pick<Show, 'bpm' | 'beatsPerBar' | 'downbeat' | 'tempoResync'>   // undefined fields = none / default
  }) => {
    const edited = (before: Show): Show => {
      const refps = updates.frameRate !== undefined && updates.frameRate !== before.frameRate
      // Najprej vsi časi v novi fps (ista sekunda), potem polja okna (ta so že v novi)
      const show = refps ? withFrameRate(before, updates.frameRate!) : before
      const renamed = updates.name !== undefined && updates.name !== show.name
      const reclocked = !!updates.clock && (updates.clock.source !== show.clock.source || updates.clock.offset !== show.clock.offset
        || updates.clock.freewheelFrames !== show.clock.freewheelFrames)
      const t = updates.tempo
      const retimed = !!t && (t.bpm !== show.bpm || (t.beatsPerBar ?? 4) !== (show.beatsPerBar ?? 4)
        || (t.downbeat || '00:00:00:00') !== (show.downbeat || '00:00:00:00') || (t.tempoResync ?? 'off') !== (show.tempoResync ?? 'off'))
      return renamed || reclocked || retimed ? {
        ...show,
        ...(renamed ? { name: updates.name! } : {}),
        ...(reclocked ? { clock: { ...show.clock, ...updates.clock } } : {}),
        ...(retimed ? { bpm: t!.bpm, beatsPerBar: t!.beatsPerBar, downbeat: t!.downbeat, tempoResync: t!.tempoResync } : {}),
        // BPM v ✎ je začetni tempo: prva točka mape mu sledi; brez BPM ni mape tempa
        ...(retimed && show.tempoMap ? { tempoMap: t!.bpm ? show.tempoMap.map((p, i) => i === 0 ? { ...p, bpm: t!.bpm! } : p) : undefined } : {}),
      } : show
    }
    // The running timeline's name, clock and tempo are an undo step like any edit (else ⌘Z
    // would quietly take them back together with the edit before)
    const active = id === activeIdRef.current
    if (active && edited(showRef.current) !== showRef.current) setShow(edited)
    // The rest (colour, notes, a break, another timeline's clock and tempo) is a rundown step
    const entry = rundownRef.current.find(e => e.id === id)
    const touches = !!entry && (updates.color !== undefined && updates.color !== entry.color || updates.notes !== undefined && updates.notes !== entry.notes
      || entry.type === 'break' || (!active && entry.type === 'show' && edited((entry as ShowEntry).show) !== (entry as ShowEntry).show))
    if (touches) recordRundown(active ? undefined : [id])
    setRundown(prev => prev.map(e => {
      if (e.id !== id) return e
      if (e.type === 'show') {
        const show = active ? e.show : edited(e.show)
        return {
          ...e, color: updates.color ?? e.color, notes: updates.notes ?? e.notes,
          ...(show !== e.show ? { show, dirty: true } : {}),
        }
      }
      return { ...e, ...updates }
    }))
  }, [setShow, recordRundown])

  // Export the active timeline as its own file (a copy; the showfile keeps it too)
  const handleExportTimeline = useCallback(async () => {
    if (REMOTE || !activeShowEntry) return   // files live on the computer running the app
    const r = await api.saveShow(activeShowEntry.show)
    if (r) setFileNotice(typeof r === 'object' ? { title: 'Timeline not exported', detail: r.error } : null)
  }, [activeShowEntry])

  const handleOpenShowfile = useCallback(async () => {
    if (REMOTE) return
    const result = await api.showfileOpen()
    if (!result) return
    if ('error' in result || !isShowfile(result.data)) {
      setFileNotice({ title: 'Showfile not opened', detail: 'error' in result ? result.error : 'the file has no timelines' })
      return
    }
    const d: ShowfileData = result.data
    if (!(await flushShowfile())) return   // zadnje spremembe prejšnjega showfilea
    const entries = d.entries.map(e => e.type === 'show' ? { ...e, filePath: null, dirty: false } : e)
    audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0); resetHistory()
    const active = entries.some(e => e.id === d.activeId) ? d.activeId : entries[0].id
    // A converted .concert.json (or a file picked in a browser) has no showfile path yet:
    // it is saved as a new showfile, the file it came from stays untouched
    // Its own settings; an older showfile's come from its timeline (and are saved with it)
    const activeShow = (entries.find(e => e.id === active && e.type === 'show') as ShowEntry | undefined)?.show
    const settings = completeSettings(d.settings) ?? settingsFromShow(activeShow, followTcRef.current)
    savedKeyRef.current = result.path ? showfileKey(d.name, entries, d.settings) : ''
    activeIdRef.current = active
    selectInEngine(entries.find(e => e.id === active), active, settings)
    setRundown(entries); setActiveId(active)
    setShowfile({ name: d.name, path: result.path, autosave: d.autosave !== false, settings })
    setShowfileDirty(!result.path)
    setShowfileError(null); setFileNotice(null); setRestoredAt(null)
  }, [clearSelection])

  // The app menu (File, Edit): the same commands as the top bar and the keys. Edit › Undo in a
  // text field is the field's own undo; File › New / Open wait in SHOW mode, like the top bar
  // Prvi ⌘Q: opozorilo nad vsem (tudi v SHOW in na odmoru, kjer spodnje vrstice ni), 3 s
  const [quitHint, setQuitHint] = useState(false)
  const quitHintTimer = useRef<number | null>(null)
  const showQuitHint = () => {
    setQuitHint(true)
    if (quitHintTimer.current) clearTimeout(quitHintTimer.current)
    quitHintTimer.current = window.setTimeout(() => setQuitHint(false), 3000)
  }
  const menuRef = useRef({ handleNewShowfile, handleOpenShowfile, handleSaveShowfileAs, handleExportTimeline })
  menuRef.current = { handleNewShowfile, handleOpenShowfile, handleSaveShowfileAs, handleExportTimeline }
  useEffect(() => api.onMenuCmd?.((cmd: string) => {
    const el = document.activeElement
    const text = el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
      || (el instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(el.type))
    const m = menuRef.current
    if (cmd === 'undo' || cmd === 'redo') {
      if (text) api.nativeEdit(cmd)
      else if (!showModeRef.current) undoRef.current(cmd === 'redo')
    } else if (cmd === 'ui-bigger') uiSizeStore.step(1)
    else if (cmd === 'ui-smaller') uiSizeStore.step(-1)
    else if (cmd === 'ui-auto') uiSizeStore.set('auto')
    else if (cmd === 'quit-hint') showQuitHint()
    else if (cmd === 'save') saveRef.current()
    else if (cmd === 'saveAs') m.handleSaveShowfileAs()
    else if (cmd === 'export') m.handleExportTimeline()
    // Nov / odpri ustavi predvajanje in zamenja rundown: ne v SHOW in ne med predvajanjem (F6)
    else if ((cmd === 'new' || cmd === 'open') && !showModeRef.current && !engineRef.current.playing) {
      const sf = showfileRef.current
      if (autosaveRef.current.showfileDirty && !(sf.autosave && sf.path) && !window.confirm('The showfile has unsaved changes. Discard them?')) return
      if (cmd === 'new') m.handleNewShowfile(); else m.handleOpenShowfile()
    }
  }), [])

  // ⚙ Project settings: the showfile's (saved with it, the same for every timeline)
  const updateSettings = useCallback((patch: Partial<ProjectSettings>) => {
    setShowfile(sf => ({ ...sf, settings: { ...(sf.settings ?? settingsRef.current), ...patch } }))
  }, [])
  // A showfile from before the settings were per showfile keeps what its timeline had
  useEffect(() => {
    if (!REMOTE && sessionReady && !showfile.settings) setShowfile(sf => sf.settings ? sf : { ...sf, settings: settingsRef.current })
  }, [sessionReady, showfile.settings])

  // ── Audio track ────────────────────────────────────────────────────────────

  // The engine holds one decoded file; this is the path it holds for the current show
  const loadedAudioPathRef = useRef<string | null>(null)
  const audioLoadGenRef = useRef(0)

  const unloadAudio = useCallback(() => {
    audioLoadGenRef.current++  // abandons any load still in flight
    audioEngineRef.current.cancelLoads()   // tudi dekodiranje v Workerju, ki se konča kasneje
    audioEngineRef.current.stop()
    loadedAudioPathRef.current = null
    setAudioLoaded(false); setWaveformInfo(null)
  }, [])

  // Ključ predpomnilnika dekodiranega zvoka: pot + velikost + čas spremembe (datoteka, zamenjana na
  // disku, se naloži znova); brez poti (spust v brskalniku: samo ime) se ne shranjuje
  const audioCacheKey = async (path: string): Promise<string | null> => {
    if (!/[\\/]/.test(path) || !api.audioFileStat) return null
    const st: { size: number; mtimeMs: number } | null = await api.audioFileStat(path).catch(() => null)
    return st ? `${path}|${st.size}|${st.mtimeMs}` : null
  }
  // data null = že dekodiran v predpomnilniku AudioEngine (F2: GO ne bere in ne dekodira znova)
  const loadAudioIntoEngine = useCallback(async (filePath: string, data: Uint8Array | null, s: Show, cacheKey?: string | null) => {
    unloadAudio()
    const gen = audioLoadGenRef.current
    const engine = audioEngineRef.current
    const offset = smpteToFrames(s.audioTrack?.startOffset ?? '00:00:00:00', s.frameRate)
    let ok = false
    try {
      if (!data) ok = !!cacheKey && engine.useCached(cacheKey, s.frameRate, offset)
      else {
        const copy = () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
        ok = await engine.load(copy(), s.frameRate, offset, cacheKey ?? undefined, copy)
      }
    } catch {}
    // null = med tem se je začelo drugo nalaganje (ni napaka datoteke)
    if (gen !== audioLoadGenRef.current) return null
    if (!ok) return false
    engine.setGain(s.audioTrack?.gain ?? 0.8)
    const out = settingsRef.current.audioOut
    if (out.device) await engine.setOutputDevice(out.device)
    engine.setOutputChannels(out.left, out.right)
    if (gen !== audioLoadGenRef.current) return null
    loadedAudioPathRef.current = filePath
    setAudioLoaded(true)
    setAudioDuration(engine.duration)
    return true
  }, [unloadAudio])

  // Views without the audio (tablets, the mini window) end the timeline with the file's length
  useEffect(() => {
    if (REMOTE || !audioLoaded || !show.audioTrack || !(audioDuration > 0)) return
    const d = Math.round(audioDuration * 1000) / 1000
    if (show.audioTrack.duration !== d)
      syncShow(prev => prev.audioTrack ? { ...prev, audioTrack: { ...prev.audioTrack, duration: d } } : prev)
  }, [audioLoaded, audioDuration, show.audioTrack, syncShow])

  // Prebran zvok postane zvok timelinea (zamenja prejšnjega, gain in začetek ostaneta)
  // forId: timeline, za katerega je bil zvok izbran; med branjem in dekodiranjem je operater lahko izbral drugega
  const applyAudioFile = useCallback(async (result: { filePath: string; data: Uint8Array } | null, forId: string) => {
    if (!result || activeIdRef.current !== forId) return false
    // Varnost showa: med predvajanjem se zvok ne menja (zamenjava ga najprej ustavi)
    if (engineRef.current.playing) { console.warn('[audio] not replaced while playing'); return false }
    const prevPath = loadedAudioPathRef.current
    const ok = await loadAudioIntoEngine(result.filePath, result.data, showRef.current)
    if (ok !== true) {
      // null: novejše nalaganje (drug timeline) je prevzelo, prejšnji zvok se NE vrača (bi ga preklical)
      if (ok !== false) return false
      // Nova datoteka se ni dekodirala: prejšnji zvok nazaj (sicer bi timeline ostal tiho)
      if (prevPath) api.readAudioFile(prevPath).then((res: { data: Uint8Array } | null) => {
        if (res && !loadedAudioPathRef.current) loadAudioIntoEngine(prevPath, res.data, showRef.current)
      })
      return false
    }
    if (activeIdRef.current !== forId) return false
    setAudioMissing(null)
    const name = result.filePath.split('/').pop() ?? 'audio'
    setShow(prev => ({
      ...prev, audioTrack: {
        id: prev.audioTrack?.id ?? newId(), type: 'audio', name,
        filePath: result.filePath, gain: prev.audioTrack?.gain ?? 0.8,
        color: prev.audioTrack?.color ?? '#1ABC9C', startOffset: prev.audioTrack?.startOffset ?? '00:00:00:00',
      },
    }))
    return true
  }, [loadAudioIntoEngine, setShow])

  const handleLoadAudioTrack = useCallback(async () => {
    if (REMOTE) return   // files live on the computer running the app
    const id = activeIdRef.current
    await applyAudioFile(await api.openAudioFile(), id)
  }, [applyAudioFile])

  // Zvok, spuščen iz Finderja: v appu se bere kot ob izbiri (tudi pretvorba MP3 ipd.)
  const handleDropAudioFile = useCallback(async (file: File) => {
    if (REMOTE) return
    const id = activeIdRef.current
    // V appu prava pot (webUtils v preloadu); v brskalniku samo ime
    const path = api.filePathOf?.(file) || undefined
    const result = path
      ? await api.readAudioFile(path)
      : { filePath: file.name, data: new Uint8Array(await file.arrayBuffer()) }
    await applyAudioFile(result, id)
  }, [applyAudioFile])

  const handleRemoveAudioTrack = useCallback(() => {
    // Kot zamenjava: med predvajanjem se zvok ne odstrani
    if (engineRef.current.playing) { console.warn('[audio] not removed while playing'); return }
    unloadAudio()
    setAudioMissing(null)
    setShow(prev => prev.audioTrack ? { ...prev, audioTrack: undefined } : prev)
  }, [unloadAudio, setShow])

  // Each show has its own audio track: load it when switching shows or after a restore
  const wantedAudioPath = show.audioTrack?.filePath ?? null
  useEffect(() => {
    // Brez zvoka vedno: zvok prejšnjega timelinea se morda še nalaga in bi pristal na tem
    if (wantedAudioPath && wantedAudioPath === loadedAudioPathRef.current) return
    unloadAudio()
    setAudioMissing(null)
    // A tablet doesn't play the audio track: no need to pull the whole file over Wi-Fi
    if (!wantedAudioPath || REMOTE) return
    const gen = audioLoadGenRef.current
    const done = (ok: boolean | null) => { if (ok === false) setAudioMissing(wantedAudioPath); else if (ok) setAudioMissing(null) }
    audioCacheKey(wantedAudioPath).then(key => {
      if (gen !== audioLoadGenRef.current) return
      if (key && audioEngineRef.current.hasCached(key)) { loadAudioIntoEngine(wantedAudioPath, null, showRef.current, key).then(done); return }
      api.readAudioFile(wantedAudioPath).then((res: { data: Uint8Array } | null) => {
        if (gen !== audioLoadGenRef.current) return
        if (!res) { console.warn('[audio] cannot read', wantedAudioPath); setAudioMissing(wantedAudioPath); return }
        loadAudioIntoEngine(wantedAudioPath, res.data, showRef.current, key).then(done)
      })
    })
  }, [activeId, wantedAudioPath, unloadAudio, loadAudioIntoEngine])

  // Zvok naslednjega timelinea (NEXT) se dekodira vnaprej, v prostem času (F2): GO ga samo vzame
  const nextAudioPath = useMemo(() => {
    const i = rundown.findIndex(e => e.id === activeId)
    for (let j = i + 1; j < rundown.length; j++) {
      const e = rundown[j]
      if (e.type === 'show') return (e as ShowEntry).show.audioTrack?.filePath ?? null
    }
    return null
  }, [rundown, activeId])
  const prefetchPlaying = engineState.playing
  useEffect(() => {
    // Ne med predvajanjem: branje 50-90 MB gre prek glavnega procesa, kjer teče tick enginea
    if (REMOTE || prefetchPlaying || !nextAudioPath || nextAudioPath === wantedAudioPath || !audioLoaded) return
    let idle: number | undefined
    const t = setTimeout(() => {
      const run = () => { audioCacheKey(nextAudioPath).then(key => {
        if (!key) return
        audioEngineRef.current.prefetch(key, async () => {
          const res: { data: Uint8Array } | null = await api.readAudioFile(nextAudioPath).catch(() => null)
          return res ? res.data.buffer.slice(res.data.byteOffset, res.data.byteOffset + res.data.byteLength) as ArrayBuffer : null
        })
      }) }
      const ric = (window as any).requestIdleCallback as ((cb: () => void, o: { timeout: number }) => number) | undefined
      if (ric) idle = ric(run, { timeout: 5000 }); else run()
    }, 1500)
    return () => { clearTimeout(t); if (idle !== undefined) (window as any).cancelIdleCallback?.(idle) }
  }, [nextAudioPath, wantedAudioPath, audioLoaded, prefetchPlaying])

  // Gain and start offset are per show too
  useEffect(() => {
    audioEngineRef.current.setGain(show.audioTrack?.gain ?? 0.8)
    audioEngineRef.current.setStartOffsetFrames(
      smpteToFrames(show.audioTrack?.startOffset ?? '00:00:00:00', show.frameRate))
  }, [activeId, show.audioTrack?.gain, show.audioTrack?.startOffset, show.frameRate])

  const handleUpdateAudioTrack = useCallback((updates: Partial<NonNullable<Show['audioTrack']>>) => {
    setShow(prev => {
      if (!prev.audioTrack) return prev
      return { ...prev, audioTrack: { ...prev.audioTrack, ...updates } }
    })
    if (updates.gain !== undefined) audioEngineRef.current.setGain(updates.gain)
    if (updates.startOffset !== undefined)
      audioEngineRef.current.setStartOffsetFrames(smpteToFrames(updates.startOffset, show.frameRate))
  }, [setShow, show.frameRate])

  useEffect(() => { audioEngineRef.current.setFps(show.frameRate) }, [show.frameRate])

  // Audio that finishes loading while the transport runs joins in at the current frame
  useEffect(() => {
    if (audioLoaded && engineRef.current.playing)
      audioEngineRef.current.play(frameStore.get())
  }, [audioLoaded])

  // Utišan zvok: "No output" v nastavitvah projekta, ali SHOW način (razen s "Play in SHOW mode").
  // Ob preklopu nazaj v SETUP med predvajanjem se zvok pridruži na playheadu.
  const audioMuted = !!settings.audioOut.off || (showMode && !settings.audioOut.playInShow)
  useEffect(() => {
    const audio = audioEngineRef.current
    audio.muted = audioMuted
    if (audioMuted) audio.stop()
    else if (engineRef.current.playing && audioLoadedRef.current) audio.play(frameStore.get())
  }, [audioMuted])

  useEffect(() => {
    if (!audioLoaded) return
    audioEngineRef.current.setOutputDevice(settings.audioOut.device ?? '')   // '' = privzeta naprava
  }, [settings.audioOut.device, audioLoaded])

  useEffect(() => {
    audioEngineRef.current.setOutputChannels(settings.audioOut.left, settings.audioOut.right)
  }, [settings.audioOut.left, settings.audioOut.right])

  // ── Clip operations ────────────────────────────────────────────────────────

  // Clips dropped from the browser: each one as long as its media (read from Resolume); several
  // go one after another from the drop point, without gaps (one undo step). A clip whose length
  // can't be read is trigger-only when dropped alone, DROP_FALLBACK_S long in a row.
  const handleDropClip = useCallback(async (trackIdx: number, frame: number, clips: DragClipData[]) => {
    const durations = await Promise.all(clips.map(async c => {
      try {
        // Med nalaganjem decka je v reži lahko še clip drugega: dolžina mora biti od pravega
        const raw = await api.getClipRaw(c.layerIndex, c.clipIndex)
        return Math.round(resolveClipDuration(raw?.id === c.clipId ? raw : await api.getClipById(c.clipId)) * fps)
      } catch { return 0 }
    }))
    setShow(prev => {
      const tracks = [...prev.tracks]
      const track = tracks[trackIdx]
      if (!track || track.type !== 'layer') return prev
      const lt = track as LayerTrack
      let at = frame
      const cues: ClipCue[] = []
      clips.forEach((data, i) => {
        if (lt.resolumeLayerId !== data.layerId) return
        const durF = durations[i] > 0 ? durations[i] : clips.length > 1 ? DROP_FALLBACK_S * prev.frameRate : 0
        cues.push({
          id: newId(), time: framesToSmpte(at, prev.frameRate),
          duration: framesToSmpte(durF, prev.frameRate), clipIndex: data.clipIndex, clipId: data.clipId,
          clipName: data.clipName, release: true,
          // Nov clip se obnaša kot v montaži (Edit): rez začetka premakne medij, desni rob se
          // ustavi na koncu medija. Stari clipi brez polja ostanejo Loop.
          trim: 'edit', ...(durations[i] > 0 ? { mediaLength: durations[i] } : {}),
          ...(data.deckId !== undefined ? { deckId: data.deckId, deckIndex: data.deckIndex, deckName: data.deckName } : {}),
        })
        at += durF
      })
      if (!cues.length) return prev
      // Prepis kot v DaVinci Resolve (material.ts): clipi, na katere pade spust, so tam odrezani,
      // razdeljeni ali odstranjeni; pod novim clipom nič ne ostane skrito
      const ctx = { fps: prev.frameRate, lockEnvelopes: !!prev.lockEnvelopes, newId: (p: string) => `${p}${Date.now()}-${uid++}` }
      return { ...prev, tracks: pruneAddedKeys(insertCues(prev.tracks, lt.id, cues, ctx), prev.frameRate) }
    })
  }, [fps, setShow])

  // cueId: clip po id-ju (Inspector), ker se indeks po premiku spremeni, preden se panel znova
  // nariše (puščice v polju Start)
  const handleUpdateCue = useCallback((trackIdx: number, cueIdx: number, updates: Partial<ClipCue>, cueId?: string) => {
    setShow(prev => {
      let tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      if (!lt || lt.type !== 'layer') return prev
      const oldClip = cueId !== undefined ? lt.clips.find(c => c.id === cueId) : lt.clips[cueIdx]
      if (!oldClip) return prev
      const fps = prev.frameRate
      const { time, ...rest } = updates
      if (time && time !== oldClip.time) {
        // Nov začetek = premik clipa, kot vlečenje (F3a): z njim gredo samo točke pod njim
        // (steze, ki mu sledijo, in brez LOCK steze layerja), ne vse točke layerja
        const f0 = smpteToFrames(oldClip.time, fps), f1 = smpteToFrames(time, fps)
        const ctx = { fps, lockEnvelopes: !!prev.lockEnvelopes, newId: (p: string) => `${p}${Date.now()}-${uid++}` }
        const mat = extractCues(tracks, [oldClip.id], ctx)
        tracks = pruneAddedKeys(pasteMaterial(deleteCues(tracks, [oldClip.id], ctx, { keepLanes: true }), mat, f1, ctx, { keepIds: true, moveFrom: f0 }).tracks, fps)
      }
      const now = rest.duration !== undefined ? (tracks[trackIdx] as LayerTrack).clips.find(c => c.id === oldClip.id) : undefined
      if (now && rest.duration !== now.duration) {
        // Nova dolžina (desni rob, Inspector): sosedje, čez katere se clip raztegne, odstopijo
        // prostor (prepis kot v DaVinci Resolve, material.ts resizeCue)
        const ctx = { fps, lockEnvelopes: !!prev.lockEnvelopes, newId: (p: string) => `${p}${Date.now()}-${uid++}` }
        tracks = pruneAddedKeys(resizeCue(tracks, now.id, smpteToFrames(now.time, fps), smpteToFrames(rest.duration!, fps), ctx), fps)
      }
      if (Object.keys(rest).length) {
        const cur = tracks[trackIdx] as LayerTrack
        tracks[trackIdx] = { ...cur, clips: cur.clips.map(c => c.id === oldClip.id ? { ...c, ...rest } : c) }
      }
      return { ...prev, tracks }
    })
  }, [setShow])

  // Brisanje clipa (F3a, kot Delete na platnu): točke pod njim gredo iz stez, ki mu sledijo (in
  // brez LOCK iz stez layerja); steza parametra clipa brez kosov odpade (brez clipa ne igra)
  const handleDeleteCues = useCallback((cueIds: string[]) => {
    const gone = new Set(cueIds)
    setShow(prev => {
      if (!prev.tracks.some(t => t.type === 'layer' && (t as LayerTrack).clips.some(c => gone.has(c.id)))) return prev
      const ctx = { fps: prev.frameRate, lockEnvelopes: !!prev.lockEnvelopes, newId: (p: string) => `${p}${Date.now()}-${uid++}` }
      return { ...prev, tracks: pruneAddedKeys(deleteCues(prev.tracks, cueIds, ctx), prev.frameRate) }
    })
    setSelection(sel => (sel.cueId && gone.has(sel.cueId) ? { ...sel, cueId: null } : sel))
  }, [setShow])

  // Selection edits from the timeline (move, copy, paste, delete, split…): one change
  const handleEditTracks = useCallback((edit: (tracks: Track[]) => Track[]) => {
    setShow(prev => {
      const tracks = edit(prev.tracks)
      return tracks === prev.tracks ? prev : { ...prev, tracks }
    })
  }, [setShow])

  const handleDeleteCue = useCallback((trackIdx: number, cueIdx: number) => {
    const id = (showRef.current.tracks[trackIdx] as LayerTrack | undefined)?.clips?.[cueIdx]?.id
    if (id) handleDeleteCues([id])
  }, [handleDeleteCues])

  const updateAutomation = useCallback((trackIdx: number, autoIdx: number, updates: Partial<AutomationSubTrack>) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      if (!lt?.automations[autoIdx]) return prev
      const autos = [...lt.automations]
      autos[autoIdx] = { ...autos[autoIdx], ...updates }
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  // New lane for a Resolume parameter. Picking a parameter that already has a lane on this
  // layer just unfolds the layer instead of creating a second lane that would fight the first.
  const handleAddParam = useCallback((
    trackIdx: number, info: ParamInfo, binding: 'layer' | 'follow' | { cueId: string },
    firstKey?: { frame: number; value: number; option?: string },
    newLane = false,   // F1: nova steza kosa pod playheadom, tudi ko ima drug kos istega clipa že svojo
    laneId?: string,   // F2e: id nove steze vnaprej (panel jo takoj izbere in pokaže)
  ) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      if (!lt || (lt.type !== 'layer' && (lt as Track).type !== 'group')) return prev
      if (!newLane && lt.automations.some(a => sameRef(a.ref, info.ref))) {
        // A hidden lane comes back into view instead of being duplicated
        const automations = lt.automations.map(a => sameRef(a.ref, info.ref) && a.visible === false ? { ...a, visible: true } : a)
        // F3b: izbrani parameter postane krivulja načina A tega layerja
        const pick = automations.find(a => sameRef(a.ref, info.ref))
        tracks[trackIdx] = { ...lt, expanded: true, automations, ...(pick ? { aLane: pick.id } : {}) }
        return { ...prev, tracks }
      }
      const slot = info.ref.scope === 'clip' ? lt.clips?.find(c => c.clipId === info.ref.clipId)?.clipIndex : undefined
      const ownerIndex = (lt as Track).type === 'group' ? (lt as unknown as GroupTrack).resolumeGroupIndex : lt.resolumeLayerIndex
      const palette = SCOPE_COLORS[info.ref.scope]
      const sameScope = lt.automations.filter(a => (a.ref?.scope ?? 'layer') === info.ref.scope).length
      const keyframes: Keyframe[] = firstKey ? [{
        time: framesToSmpte(firstKey.frame, prev.frameRate), value: firstKey.value,
        ease: info.kind === 'range' ? 'linear' : 'hold',
        ...(firstKey.option !== undefined ? { option: firstKey.option } : {}),
      }] : []
      const lane: AutomationSubTrack = {
        id: laneId ?? `auto-${Date.now()}-${uid++}`, keyframes, enabled: true,
        // Nova steza drži vrednost pred prvo in za zadnjo točko (prva točka = cela črta, kot v
        // Ableton Live). Obstoječe steze ostanejo, kot so ('release'). Druga steza istega
        // parametra (newLane) ostane 'release': tam odloča izbira steze po času (F1)
        ...(newLane ? {} : { outside: 'hold' as const }),
        color: palette[sameScope % palette.length],
        // F3a: parameter clipa sledi svojim kosom sam od sebe; parameter layerja ob clipu dobi followsClips
        ...(binding === 'layer' ? { layerBound: true } : info.ref.scope === 'clip' ? {} : { followsClips: true }),
        ...laneFieldsFor(info, ownerIndex, slot),
      } as AutomationSubTrack
      tracks[trackIdx] = { ...lt, expanded: true, aLane: lane.id, automations: [...lt.automations, lane] }
      return { ...prev, tracks }
    })
  }, [setShow])

  // F3b: krivulja, ki jo način A riše čez vrstico layerja / skupine (izbira v glavi ali ⌥-klik v
  // panelu Automation). Pogled: syncShow, ni undo korak in ne Unsaved (showfileKey jo preskoči).
  const handleChooseALane = useCallback((trackIdx: number, laneId: string) => {
    syncShow(prev => {
      const t = prev.tracks[trackIdx] as LayerTrack | undefined
      if (!t || (t.type !== 'layer' && (t as Track).type !== 'group') || t.aLane === laneId) return prev
      if (!t.automations.some(a => a.id === laneId)) return prev
      const tracks = [...prev.tracks]
      tracks[trackIdx] = { ...t, aLane: laneId }
      return { ...prev, tracks }
    })
  }, [syncShow])

  // Način A: izbran clip pokaže svojo krivuljo (21. 12.: izbira clipa krivulje ni spremenila, zato je
  // A način kazal stezo drugega clipa in clip je bil videti brez avtomatizacije). Ostane izbrana
  // krivulja layerja, če sledi temu clipu; sicer steza tega clipa s točkami v kosu, s točkami, prva.
  // Pogled (aLane, syncShow), ne urejanje.
  useEffect(() => {
    if (!automationMode || !selection.cueId) return
    const ti = showRef.current.tracks.findIndex(t => t.id === selection.trackId)
    const lt = showRef.current.tracks[ti] as LayerTrack | undefined
    const cue = lt?.type === 'layer' ? lt.clips.find(c => c.id === selection.cueId) : undefined
    if (!lt || !cue) return
    const usable = (a: AutomationSubTrack) => followsCue(a, cue) && a.visible !== false && a.enabled !== false
    const cur = lt.automations[aLaneIndex(lt)]
    if (cur && usable(cur)) return
    const fps = showRef.current.frameRate
    const s = smpteToFrames(cue.time, fps), e = s + Math.max(1, smpteToFrames(cue.duration, fps))
    const own = lt.automations.filter(usable)
    const pick = own.find(a => a.keyframes.some(k => { const f = smpteToFrames(k.time, fps); return f >= s && f <= e }))
      ?? own.find(a => a.keyframes.length) ?? own[0]
    if (pick) handleChooseALane(ti, pick.id)
  }, [automationMode, selection.cueId, selection.trackId, handleChooseALane])

  // ── Clip automation templates (clip right-click) ─────────────────────────────
  // Resolume JSON of a cue's clip: the live composition, else the last copy seen (clips of a
  // deck Resolume isn't showing). null = Resolume hasn't shown this clip.
  const clipJsonOf = useCallback((lt: LayerTrack | undefined, cue: ClipCue | undefined): any => {
    if (lt?.type !== 'layer' || !cue) return null
    const layer = composition?.layers?.find(l => l?.id === lt.resolumeLayerId) as any
    return (layer?.clips ?? []).find((c: any) => c?.id === cue.clipId) ?? knownClip(cue.clipId)
  }, [composition])
  const clipJsonOfRef = useRef(clipJsonOf)
  clipJsonOfRef.current = clipJsonOf

  // ── AUTO-KEY na parametru brez steze: prvi premik v Areni naredi stezo ───────
  // Engine posluša parametre layerjev, skupin in clipov pod playheadom, ki steze še nimajo. Seznam
  // se osveži, ko playhead ustavljen obmiruje (med predvajanjem se steze ne delajo).
  const freeParamsRef = useRef(new Map<number, { trackId: string; info: ParamInfo; cueId?: string }>())
  const freeSentRef = useRef('')
  const freeCreatingRef = useRef(new Set<number>())   // steza narejena, okno je še ni izrisalo
  const freePendingRef = useRef(new Map<number, { value: number; option?: string }>())
  const autoLane = recordArmed && !showMode && !REMOTE
  const syncFreeParams = () => {
    const found: { trackId: string; info: ParamInfo; cueId?: string }[] = []
    const targets: FreeTarget[] = []
    const cur = showRef.current, f = frameStore.get()
    const target = (i: ParamInfo): FreeTarget => ({ paramId: i.id, kind: i.kind, min: i.min, max: i.max, options: i.options })
    const add = (t: LayerTrack | GroupTrack, json: any, scope: 'layer' | 'group' | 'clip', cue?: ClipCue) => {
      if (!json) return
      const all = listParams(json, scope, cue?.clipId)
      for (const info of all) {
        const path = info.ref.path, link = path[0] === 'dashboard'
        if (NO_AUTO_LANE.has(String(path[0]))) continue
        if (t.automations.some(a => sameRef(a.ref, info.ref))) {
          // Izklopljena steza Linka: engine je ne posluša, povezani parametri pa steze ne smejo dobiti
          if (link) targets.push({ ...target(info), block: true })
          continue
        }
        const last = path[path.length - 1]
        const twin = last === 'Position X' ? 'Position Y' : last === 'Position Y' ? 'Position X' : null
        const pair = twin && all.find(x => sameRef(x.ref, { ...info.ref, path: [...path.slice(0, -1), twin] }))
        found.push({ trackId: t.id, info, cueId: cue?.id })
        targets.push({ ...target(info), ...(link ? { lead: true } : {}), ...(pair ? { pairWith: pair.id } : {}) })
      }
    }
    // Dashboard kompozicije steze ne more imeti, premika pa parametre povsod
    const compDash = (composition as any)?.dashboard
    if (compDash) for (const info of listParams({ dashboard: compDash }, 'layer')) targets.push({ ...target(info), block: true })
    const mutedGroups = new Set(cur.tracks.flatMap(t => t.type === 'group' && t.muted ? [t.resolumeGroupId] : []))
    for (const t of cur.tracks) {
      if (t.type === 'group') { if (!t.muted) add(t, composition?.layergroups?.find((g: any) => g?.id === t.resolumeGroupId), 'group'); continue }
      if (t.type !== 'layer' || isLocked(t, cur.tracks) || t.muted || (t.groupId !== undefined && mutedGroups.has(t.groupId))) continue
      add(t, composition?.layers?.find(l => l?.id === t.resolumeLayerId), 'layer')
      // Clip, ki ga engine kaže: pri starih prekritih clipih tisti, ki se je začel zadnji
      // (kot clipAt v scheduler.ts)
      let top: ClipCue | undefined, topF = -1
      for (const c of t.clips) { const s = smpteToFrames(c.time, cur.frameRate); if (s <= f && s > topF) { top = c; topF = s } }
      const cue = top && cueAtFrame([top], f, cur.frameRate)
      if (!cue || cue.clipId == null) continue
      const json = clipJsonOf(t, cue), now = Date.now()
      if (json) add(t, json, 'clip', cue)
      else if (now - (clipFetchAtRef.current.get(cue.clipId) ?? 0) > 2000) {
        const id = cue.clipId
        clipFetchAtRef.current.set(id, now)
        api.getClipById(id).then((j: any) => { if (j?.id === id) { rememberClip(j); setClipCacheTick(n => n + 1) } }).catch(() => {})
      }
    }
    freeCreatingRef.current.clear(); freePendingRef.current.clear()
    for (const p of found) freeParamsRef.current.set(p.info.id, p)
    const key = JSON.stringify(targets)
    if (key !== freeSentRef.current) { freeSentRef.current = key; api.setRecordParams?.(targets) }
  }
  const syncFreeRef = useRef(syncFreeParams)
  syncFreeRef.current = syncFreeParams
  useEffect(() => {
    if (!autoLane) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => { clearTimeout(timer); if (!engineRef.current.playing) timer = setTimeout(() => syncFreeRef.current(), 200) }
    later()
    const unsub = frameStore.subscribe(later)
    return () => { clearTimeout(timer); unsub() }
  }, [autoLane, show, composition, clipCacheTick, engineState.playing])
  useEffect(() => {
    if (autoLane) return
    freeParamsRef.current.clear(); freePendingRef.current.clear(); freeCreatingRef.current.clear()
    if (freeSentRef.current) { freeSentRef.current = ''; if (!REMOTE) api.setRecordParams?.([]) }
  }, [autoLane])
  recordFreeRef.current = (paramId, value, option) => {
    const p = freeParamsRef.current.get(paramId)
    const cur = showRef.current, f = frameStore.get()
    const ti = p ? cur.tracks.findIndex(t => t.id === p.trackId) : -1
    if (!p || ti < 0) return
    const t = cur.tracks[ti] as LayerTrack
    if (isLocked(t, cur.tracks) || (p.cueId && !cueAtFrame(t.clips, f, cur.frameRate, p.info.ref.clipId))) return
    const ai = t.automations.findIndex(a => sameRef(a.ref, p.info.ref))
    if (ai >= 0) { handleAddKeyframe(ti, ai, f, value, option); return }
    // Steza je narejena, a je v tem izrisu še ni: vrednost počaka nanjo
    if (freeCreatingRef.current.has(paramId)) { freePendingRef.current.set(paramId, { value, option }); return }
    freeCreatingRef.current.add(paramId)
    handleAddParam(ti, p.info, p.cueId ? { cueId: p.cueId } : 'layer', { frame: f, value, option })
    infoStore.set(`AUTO-KEY: new lane ${t.name} \u203a ${p.info.ref.label}`)
  }
  useEffect(() => {
    if (!freePendingRef.current.size) return
    const waiting = [...freePendingRef.current]
    freePendingRef.current.clear()
    for (const [id, v] of waiting) recordFreeRef.current(id, v.value, v.option)
  }, [show])

  const clipOpacityInfo = useCallback((trackIdx: number, cueIdx: number): ParamInfo | null => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.clips?.[cueIdx]
    const json = clipJsonOf(lt, cue)
    return json && cue
      ? resolveRef(json, { scope: 'clip', clipId: cue.clipId, path: CLIP_OPACITY_PATH, label: 'Opacity' })
      : null
  }, [clipJsonOf])

  /** Why the opacity fade can't be made for a cue (menu tooltip), or null when it can. */
  // Stabilna funkcija (F9 review): platno jo kliče med risanjem; nova ob vsakem pollu kompozicije
  // (vsaki 2 s) je na novo narisala celo platno in obšla React.memo
  const fadeDepsRef = useRef({ clipOpacityInfo, clipJsonOf, composition })
  fadeDepsRef.current = { clipOpacityInfo, clipJsonOf, composition }
  const clipFadeUnavailable = useCallback((trackIdx: number, cueIdx: number): string | null => {
    const { clipOpacityInfo, clipJsonOf, composition } = fadeDepsRef.current
    const lt = showRef.current.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.clips?.[cueIdx]
    if (!cue) return 'No clip'
    if (clipOpacityInfo(trackIdx, cueIdx)) return null
    if (clipJsonOf(lt, cue)) return 'This clip has no video opacity parameter'
    return composition
      ? 'Clip is not in the deck Resolume is showing: show its deck in Resolume once, then try again'
      : 'Resolume is offline: the clip\'s opacity parameter can\'t be read'
  }, [])

  // Fade in / out on the clip's video opacity: a clip lane bound to the cue (reused when the
  // cue already has one), keyframes inside the fade ranges replaced, others kept
  // endFrame: vidni konec clipa, ki ga naslednji clip na isti stezi odreže; fade-out se konča tam,
  // ne na skritem koncu (sicer bi bil daljši od predogleda in clip ob rezu še viden)
  const handleClipFade = useCallback((trackIdx: number, cueIdx: number, mode: 'in' | 'out' | 'inout', seconds: number, endFrame?: number) => {
    if (showModeRef.current) return
    const info = clipOpacityInfo(trackIdx, cueIdx)
    if (!info) return
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const cue = lt?.type === 'layer' && !isLocked(lt, prev.tracks) ? lt.clips[cueIdx] : undefined
      if (!cue) return prev
      const fps = prev.frameRate
      const s = smpteToFrames(cue.time, fps), fullDur = smpteToFrames(cue.duration, fps)
      if (mode !== 'in' && fullDur <= 0) return prev  // trigger-only cue: no end to fade out to
      let e = fullDur > 0 && endFrame !== undefined ? Math.min(s + fullDur, Math.max(s + 1, endFrame)) : s + fullDur
      // F3a: sosednji kos istega clipa se začne na e (ena steza za oba): fade-out konča sličico
      // prej, sicer bi njegova zadnja točka (0) zamenjala prvo točko naslednjega kosa
      if (fullDur > 0 && e - 1 > s && lt.clips.some(c => c.id !== cue.id && c.clipId === cue.clipId && smpteToFrames(c.time, fps) === e)) e -= 1
      const dur = fullDur > 0 ? e - s : fullDur
      const maxLen = dur > 0 ? (mode === 'inout' ? Math.floor(dur / 2) : dur) : Infinity
      const len = Math.max(1, Math.min(Math.round(seconds * fps), maxLen))
      const keys: CueKey[] = [], ranges: [number, number][] = []
      if (mode !== 'out') {
        ranges.push([s, s + len])
        keys.push({ frame: s, value: 0, ease: 'sineInOut' }, { frame: s + len, value: 1, ease: 'linear' })
      }
      if (mode !== 'in') {
        ranges.push([e - len, e])
        keys.push({ frame: e - len, value: 1, ease: 'sineInOut' }, { frame: e, value: 0, ease: 'linear' })
        // A lane sends nothing before its first key: without a start key a clip faded out
        // once (opacity left at 0 in Resolume) would play black until the fade on the next run
        const existing = lt.automations.find(a => followsClips(a) && sameRef(a.ref, info.ref))
        const hasEarlier = existing?.keyframes.some(k => { const f = smpteToFrames(k.time, fps); return f >= s && f < e - len })
        if (mode === 'out' && !hasEarlier && e - len > s) { ranges.push([s, s]); keys.push({ frame: s, value: 1, ease: 'linear' }) }
      }
      const fresh = (): AutomationSubTrack => {
        const palette = SCOPE_COLORS.clip
        const sameScope = lt.automations.filter(a => (a.ref?.scope ?? 'layer') === 'clip').length
        return {
          id: `auto-${Date.now()}-${uid++}`, keyframes: [], enabled: true,
          color: palette[sameScope % palette.length],
          ...laneFieldsFor(info, lt.resolumeLayerIndex, cue.clipIndex),
        } as AutomationSubTrack
      }
      tracks[trackIdx] = mergeCueLane(lt, info.ref, fresh, keys, ranges, fps)
      return { ...prev, tracks }
    })
  }, [clipOpacityInfo, setShow])

  // Crossfade two overlapping clips on different layers: an opacity fade on the top clip
  // over the overlap (material.ts crossfadeFade), as editable keyframes like any clip fade
  const handleCrossfade = useCallback((idA: string, idB: string) => {
    if (showModeRef.current) return
    const cur = showRef.current
    const xf = crossfadeFade(cur.tracks, idA, idB, cur.frameRate)
    if (!xf) return
    const ti = cur.tracks.findIndex(t => t.type === 'layer' && (t as LayerTrack).clips.some(c => c.id === xf.cueId))
    const ci = ti >= 0 ? (cur.tracks[ti] as LayerTrack).clips.findIndex(c => c.id === xf.cueId) : -1
    if (ci >= 0) handleClipFade(ti, ci, xf.mode, xf.frames / cur.frameRate)
  }, [handleClipFade])

  // Copy / paste every lane bound to a cue, keyframes relative to the cue start
  const clipAutoClipboardRef = useRef<ClipAutoClipboard | null>(null)
  const [canPasteClipAutomation, setCanPasteClipAutomation] = useState(false)

  const handleCopyClipAutomation = useCallback((trackIdx: number, cueIdx: number) => {
    const cur = showRef.current
    const lt = cur.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.type === 'layer' ? lt.clips[cueIdx] : undefined
    if (!lt || !cue) return
    const fps = cur.frameRate, s = smpteToFrames(cue.time, fps)
    // F3a: steze, ki sledijo cueu, samo njihove točke pod njim (natančni robovi)
    const lanes = cueLaneKeys(lt, cue, fps).map(({ lane, keys }) => ({
      lane,
      keys: keys.map(({ f, kf }) => ({
        offset: f - s, value: kf.value, ease: kf.ease,
        ...(kf.option !== undefined ? { option: kf.option } : {}), ...(kf.bend ? { bend: kf.bend } : {}), ...(kf.seg ? { seg: kf.seg } : {}),
      })),
    }))
    clipAutoClipboardRef.current = lanes.length ? { fps, layerId: lt.resolumeLayerId, cueName: cue.clipName, lanes } : null
    setCanPasteClipAutomation(lanes.length > 0)
    console.info(`[clip automation] copied ${lanes.length} lane(s) from "${cue.clipName}"`)
  }, [])

  const handlePasteClipAutomation = useCallback((trackIdx: number, cueIdx: number) => {
    const clip = clipAutoClipboardRef.current
    if (showModeRef.current || !clip) return
    const cur = showRef.current
    const lt = cur.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.type === 'layer' && !isLocked(lt, cur.tracks) ? lt.clips[cueIdx] : undefined
    if (!lt || !cue) return
    const fps = cur.frameRate, start = smpteToFrames(cue.time, fps)
    const sameLayer = lt.resolumeLayerId === clip.layerId
    const clipJson = clipJsonOf(lt, cue)
    const layerJson = composition?.layers?.find(l => l?.id === lt.resolumeLayerId)
    const skipped: string[] = []
    const plan: { lane: AutomationSubTrack; ref: ParamRef; fields: Partial<AutomationSubTrack>; keys: CueKey[] }[] = []
    for (const { lane, keys } of clip.lanes) {
      const ref = lane.ref
      const label = ref?.label ?? lane.name
      let fields: Partial<AutomationSubTrack>
      if (!ref || ref.scope === 'group') { skipped.push(`${label} (no parameter reference)`); continue }
      if (ref.scope === 'clip') {
        // Re-point at the target clip; resolve there when Resolume has shown it
        const target: ParamRef = { ...ref, clipId: cue.clipId }
        if (clipJson) {
          const info = resolveRef(clipJson, target)
          if (!info) { skipped.push(`${label} (not on clip "${cue.clipName}")`); continue }
          fields = laneFieldsFor(info, lt.resolumeLayerIndex, cue.clipIndex)
        } else {
          fields = { ref: target, target: oscAddress(target, lt.resolumeLayerIndex, cue.clipIndex) }
        }
      } else if (sameLayer) {
        fields = {}
      } else {
        // Layer parameter following the cue, pasted onto another layer: same path there
        const info = layerJson ? resolveRef(layerJson, ref) : null
        if (!info) { skipped.push(`${label} (not on layer "${lt.name}"${layerJson ? '' : ', Resolume offline'})`); continue }
        fields = laneFieldsFor(info, lt.resolumeLayerIndex)
      }
      plan.push({
        lane, ref: fields.ref ?? ref, fields,
        keys: keys.map(k => ({ ...k, frame: start + Math.round(k.offset * fps / clip.fps) })).filter(k => k.frame >= 0),
      })
    }
    if (plan.length) setShow(prev => {
      const tracks = [...prev.tracks]
      let t = tracks[trackIdx] as LayerTrack
      const target = t?.type === 'layer' ? t.clips.find(c => c.id === cue.id) : undefined
      if (!target) return prev
      for (const p of plan) {
        const frames = p.keys.map(k => k.frame)
        const ranges: [number, number][] = frames.length ? [[frames.reduce((a, b) => Math.min(a, b)), frames.reduce((a, b) => Math.max(a, b))]] : []
        const fresh = (): AutomationSubTrack => {
          const { clipId: _c, layerBound: _b, followsClips: _f, visible: _v, paramId: _p, ...rest } = { ...p.lane, ...p.fields }
          return { ...rest, id: `auto-${Date.now()}-${uid++}`, keyframes: [], ...(p.ref.scope === 'clip' ? {} : { followsClips: true as const }) }
        }
        t = mergeCueLane(t, p.ref, fresh, p.keys, ranges, prev.frameRate)
      }
      tracks[trackIdx] = t
      return { ...prev, tracks }
    })
    console.info(`[clip automation] pasted ${plan.length} lane(s) from "${clip.cueName}" onto "${cue.clipName}"`
      + (skipped.length ? `; skipped ${skipped.length}: ${skipped.join(', ')}` : ''))
  }, [clipJsonOf, composition, setShow])

  // ── One lane copied whole (lane header right-click › Copy lane) ──
  // Pasted onto a layer / group: the same parameter there, at the same times. Onto a clip: the
  // same parameter following that clip, from its start. Onto another lane: its curve.
  // cueKeys: samo točke pod clipom, po katerem je steza merjena (od njegovega začetka). Steza je
  // skupna vsem kosom (F3a): cela bi na drugem clipu povozila točke njegovih sosedov
  const laneClipboardRef = useRef<{ lane: AutomationSubTrack; keys: CueKey[]; cueKeys: CueKey[] | null } | null>(null)
  const [laneClipboard, setLaneClipboard] = useState<string | null>(null)

  const handleCopyLane = useCallback((trackIdx: number, autoIdx: number) => {
    const cur = showRef.current
    const t = cur.tracks[trackIdx] as LayerTrack | undefined
    const lane = t?.automations?.[autoIdx]
    if (!lane) return
    const fr = cur.frameRate
    // A lane that follows a clip keeps its timing relative to the clip (F3a: clip pod prvo točko)
    const f0 = lane.keyframes.length ? Math.min(...lane.keyframes.map(k => smpteToFrames(k.time, fr))) : -1
    const cue = followsClips(lane) ? t!.clips?.find(c => {
      const s = smpteToFrames(c.time, fr), d = smpteToFrames(c.duration, fr)
      return followsCue(lane, c) && f0 >= s && f0 < s + Math.max(1, d)
    }) : undefined
    // Clip brez dolžine ali v celoti skrit nima točk pod seboj: njegove so do začetka naslednjega clipa
    const from = cue ? smpteToFrames(cue.time, fr) : 0
    const next = cue ? t!.clips.reduce((m, c) => { const s = smpteToFrames(c.time, fr); return s > from && s < m ? s : m }, Infinity) : 0
    const exact = cue ? cueLaneKeys(t!, cue, fr).filter(x => x.lane.id === lane.id).flatMap(x => x.keys) : []
    const under = exact.length || !cue ? exact
      : lane.keyframes.map(kf => ({ f: smpteToFrames(kf.time, fr), kf })).filter(k => k.f >= from && k.f < next)
    laneClipboardRef.current = {
      lane,
      keys: lane.keyframes.map(k => ({ frame: smpteToFrames(k.time, fr), value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}),
        ...(k.bend ? { bend: k.bend } : {}), ...(k.seg ? { seg: k.seg } : {}) })),
      cueKeys: under.length ? under.map(({ f, kf }) => ({ ...kf, frame: f - from })) : null,
    }
    setLaneClipboard(lane.ref?.label ?? lane.name)
  }, [])

  const handlePasteLaneOnCue = useCallback((ti: number, ci: number) => handlePasteLaneRef.current(ti, ci), [])
  /** Why the copied lane can't go there (null = it can): the menus show it, disabled. */
  const pasteLaneUnavailable = useCallback((trackIdx: number, cueIdx?: number): string | null => {
    const ref = laneClipboardRef.current?.lane.ref
    if (!ref) return laneClipboardRef.current ? 'The copied lane has no Resolume parameter' : 'Copy a lane first: right-click its header › Copy lane'
    const t = showRef.current.tracks[trackIdx] as LayerTrack | GroupTrack | undefined
    if (!t || (t.type !== 'layer' && t.type !== 'group')) return 'Not a layer'
    if (isLocked(t, showRef.current.tracks)) return 'The layer is locked'
    const isGroup = t.type === 'group'
    if ((ref.scope === 'group') !== isGroup) return isGroup ? 'Layer and clip parameters go onto layers' : 'Group parameters go onto groups'
    const cue = cueIdx != null && !isGroup ? (t as LayerTrack).clips[cueIdx] : undefined
    if (ref.scope === 'clip' && !cue) return 'A clip parameter goes onto a clip: right-click a clip › Paste lane'
    const comp = compositionRef.current
    let json: any = null
    if (ref.scope === 'clip' && cue) json = clipJsonOfRef.current(t as LayerTrack, cue)
    else if (isGroup) json = comp?.layergroups?.[(t as GroupTrack).resolumeGroupIndex - 1]
    else json = comp?.layers?.find(l => l?.id === (t as LayerTrack).resolumeLayerId)
    if (json && !resolveRef(json, ref.scope === 'clip' && cue ? { ...ref, clipId: cue.clipId } : ref))
      return `${ref.label} is not on ${cue ? `clip "${cue.clipName}"` : `"${t.name}"`}`
    return null
  }, [])

  const handlePasteLaneRef = useRef<(ti: number, ci?: number) => void>(() => {})
  const handlePasteLane = useCallback((trackIdx: number, cueIdx?: number) => {
    const cb = laneClipboardRef.current
    if (showModeRef.current || !cb) return
    const cur = showRef.current
    const fr = cur.frameRate
    const t = cur.tracks[trackIdx] as LayerTrack | GroupTrack | undefined
    if (!t || (t.type !== 'layer' && t.type !== 'group') || isLocked(t, cur.tracks)) return
    const ref = cb.lane.ref
    if (!ref) { console.warn('[lane paste] the lane has no parameter reference'); return }
    const isGroup = t.type === 'group'
    if ((ref.scope === 'group') !== isGroup) { console.warn('[lane paste] group parameters go onto groups, layer and clip parameters onto layers'); return }
    const lt = t as LayerTrack
    const cue = cueIdx != null && !isGroup ? lt.clips[cueIdx] : undefined
    if (ref.scope === 'clip' && !cue) { console.warn('[lane paste] a clip parameter needs a clip: right-click a clip › Paste lane'); return }
    const index = isGroup ? (t as GroupTrack).resolumeGroupIndex : lt.resolumeLayerIndex
    // The same parameter on the target, resolved now when Resolume shows it (else on the next sync)
    let target: ParamRef = ref
    let json: any = null
    if (ref.scope === 'clip' && cue) { target = { ...ref, clipId: cue.clipId }; json = clipJsonOf(lt, cue) }
    else if (isGroup) json = composition?.layergroups?.[index - 1]
    else json = composition?.layers?.find(l => l?.id === lt.resolumeLayerId)
    const info = json ? resolveRef(json, target) : null
    if (json && !info) { console.warn(`[lane paste] ${ref.label} is not on ${cue ? `clip "${cue.clipName}"` : `"${t.name}"`}`); return }
    const fields: Partial<AutomationSubTrack> = info
      ? laneFieldsFor(info, index, cue?.clipIndex)
      : { ref: target, target: oscAddress(target, index, cue?.clipIndex) }
    const src = cue ? cb.cueKeys ?? cb.keys : cb.keys
    const shift = cue ? smpteToFrames(cue.time, fr) - (cb.cueKeys ? 0 : Math.min(...cb.keys.map(k => k.frame))) : 0
    const keys = src.map(k => ({ ...k, frame: k.frame + shift })).filter(k => k.frame >= 0)
    const frames = keys.map(k => k.frame)
    const ranges: [number, number][] = frames.length ? [[frames.reduce((a, b) => Math.min(a, b)), frames.reduce((a, b) => Math.max(a, b))]] : []
    const fresh = (): AutomationSubTrack => {
      const { clipId: _c, layerBound: _b, followsClips: _f, visible: _v, paramId: _p, ...rest } = { ...cb.lane, ...fields }
      // Na clip: steza, ki sledi clipom (parameter clipa sam od sebe); na layer: fiksna
      return { ...rest, id: `auto-${Date.now()}-${uid++}`, keyframes: [],
        ...(cue ? ((fields.ref ?? target).scope === 'clip' ? {} : { followsClips: true as const }) : { layerBound: true }) }
    }
    setShow(prev => {
      const tracks = [...prev.tracks]
      const cur = tracks[trackIdx] as LayerTrack
      if (!cur || cur.id !== t.id) return prev
      if (cue) {
        const c = cur.clips.find(x => x.id === cue.id)
        if (!c) return prev
        tracks[trackIdx] = mergeCueLane(cur, fields.ref ?? target, fresh, keys, ranges, fr)
      } else {
        // Onto a layer / group: the lane fixed on the timeline with this parameter (its keys in
        // the pasted range are replaced), or a new one
        const idx = cur.automations.findIndex(a => sameRef(a.ref, fields.ref ?? target) && a.layerBound)
        const base = idx >= 0 ? cur.automations[idx] : fresh()
        const inRange = (f: number) => ranges.some(([a, b]) => f >= a && f <= b)
        // Točke zunaj razpona ostanejo, prilepljene pridejo v razpon. Brez ključa po času: par
        // (dve točki na isti sličici = skok) v kopirani stezi mora ostati par
        const kept = base.keyframes.filter(k => !inRange(smpteToFrames(k.time, fr)))
        const pasted: Keyframe[] = keys.map(k => ({ ...cueKeyframe(k), time: framesToSmpte(k.frame, fr) }))
        const lane = { ...base, keyframes: [...kept, ...pasted].sort((a, b) => smpteToFrames(a.time, fr) - smpteToFrames(b.time, fr)), ...(base.visible === false ? { visible: true } : {}) }
        tracks[trackIdx] = { ...cur, expanded: true, automations: idx >= 0 ? cur.automations.map((a, i) => (i === idx ? lane : a)) : [...cur.automations, lane] }
      }
      return { ...prev, tracks }
    })
  }, [clipJsonOf, composition, setShow])
  handlePasteLaneRef.current = handlePasteLane

  // The copied lane's curve onto another lane (any parameter), at the same times
  const handlePasteCurve = useCallback((trackIdx: number, autoIdx: number) => {
    const cb = laneClipboardRef.current
    if (showModeRef.current || !cb) return
    const lane = (showRef.current.tracks[trackIdx] as LayerTrack | undefined)?.automations?.[autoIdx]
    if (!lane || !cb.keys.length) return
    const at = Math.min(...cb.keys.map(k => k.frame))
    const opts = laneStatus[lane.id]?.info?.options ?? lane.options ?? []
    const items = convertItems(cb.keys.map(({ frame, ...k }) => ({ ...k, offsetFrames: frame - at })),
      cb.lane.kind ?? 'range', lane.kind ?? 'range', opts)
    handlePasteKeyframes(trackIdx, autoIdx, at, items)
  }, [laneStatus])

  // ◇/◆ in the inspector (After Effects stopwatch + Resolve keyframe button): start
  // animating with a keyframe at the playhead, or toggle the keyframe at the playhead
  const handleToggleKey = useCallback((trackIdx: number, info: ParamInfo, real: number | string | boolean, binding: 'layer' | { cueId: string }) => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const fps = showRef.current.frameRate
    let frame = frameStore.get()
    // Parameter izbranega clipa, playhead pa ni na njem: key na začetek clipa (prej je šel k
    // playheadu, zunaj clipa: bled, nikoli poslan, in clip je bil videti brez avtomatizacije)
    const bcue = binding !== 'layer' && info.ref.scope === 'clip' ? lt?.clips.find(c => c.id === binding.cueId) : undefined
    if (bcue) {
      const s = smpteToFrames(bcue.time, fps), d = smpteToFrames(bcue.duration, fps)
      if (d > 0 && (frame < s || frame >= s + d)) {
        frame = s
        infoStore.set(`Key at the start of ${bcue.clipName}: the playhead is not over this clip`)
      }
    }
    const value = normalize(info, real)
    const option = info.kind === 'choice' ? String(real) : undefined
    const autoIdx = lt ? laneIndexAt(lt, info.ref, frame, fps) : -1
    if (autoIdx < 0) {
      const has = lt?.automations.some(a => sameRef(a.ref, info.ref))
      if (!has) { handleAddParam(trackIdx, info, binding, { frame, value, option }); return }
      // Parameter clipa, ki ima steze na drugih kosih: nova steza za kos pod playheadom (brez kosa ni cilja)
      const cue = cueAtFrame(lt.clips, frame, fps, info.ref.clipId)
      if (cue) handleAddParam(trackIdx, info, { cueId: cue.id }, { frame, value, option }, true)
      return
    }
    const time = framesToSmpte(frame, fps)
    // Par na playheadu (dve točki na isti sličici): ◆ odstrani obe v enem koraku, sicer bi po
    // prvem kliku ostal prižgan
    const at = lt.automations[autoIdx].keyframes.flatMap((k, i) => (k.time === time ? [i] : []))
    if (at.length > 1) handleDeleteKeyframes(at.map(kfIdx => ({ trackIdx, autoIdx, kfIdx })))
    else if (at.length) handleDeleteKeyframe(trackIdx, autoIdx, at[0])
    else handleAddKeyframe(trackIdx, autoIdx, frame, value, option)
  }, [handleAddParam])

  // Moving the fader of an animated parameter writes a keyframe at the playhead
  const handleParamEdit = useCallback((trackIdx: number, info: ParamInfo, real: number | string | boolean) => {
    if (showModeRef.current) return
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const frame = frameStore.get(), fps = showRef.current.frameRate
    const option = info.kind === 'choice' ? String(real) : undefined
    const autoIdx = lt ? laneIndexAt(lt, info.ref, frame, fps) : -1
    if (autoIdx < 0) {
      // Animiran parameter clipa, a kos pod playheadom še nima steze: nova steza za ta kos
      const cue = lt?.automations.some(a => sameRef(a.ref, info.ref)) ? cueAtFrame(lt.clips, frame, fps, info.ref.clipId) : undefined
      if (cue) handleAddParam(trackIdx, info, { cueId: cue.id }, { frame, value: normalize(info, real), option }, true)
      return
    }
    handleAddKeyframe(trackIdx, autoIdx, frame, normalize(info, real), option)
  }, [handleAddParam])

  const handleRetarget = useCallback((trackIdx: number, autoIdx: number, info: ParamInfo) => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const cue = info.ref.scope === 'clip' ? lt?.clips.find(c => c.clipId === info.ref.clipId) : undefined
    // Binding follows the new target: a clip parameter moves with its cue, a layer one stays put
    const binding = info.ref.scope === 'clip'
      ? { clipId: undefined, layerBound: false, followsClips: undefined }
      : { clipId: undefined, layerBound: true, followsClips: undefined }
    updateAutomation(trackIdx, autoIdx, {
      ...laneFieldsFor(info, lt?.resolumeLayerIndex ?? 0, cue?.clipIndex), ...binding, paramId: undefined,
    })
  }, [updateAutomation])

  // Write the parameter's current Resolume value as a keyframe at the playhead (Pixera-style
  // "store", REAPER latch preview): the quickest way to program a look.
  const handleSnapshot = useCallback(async (trackIdx: number, autoIdx: number) => {
    const auto = (showRef.current.tracks[trackIdx] as LayerTrack)?.automations[autoIdx]
    const info = auto && laneStatusRef.current[auto.id]?.info
    if (!info) return
    const p = await api.getParamById(info.id)
    if (!p) return
    const v = normalize(info, p.value)
    handleAddKeyframe(trackIdx, autoIdx, frameStore.get(), v, info.kind === 'choice' ? String(p.value) : undefined)
  }, [])

  // Odpiranje in zapiranje stez je pogled, ne urejanje: ni undo korak (syncShow)
  const handleSetAllExpanded = useCallback((expanded: boolean) => {
    syncShow(prev => ({
      ...prev,
      tracks: prev.tracks.map(t => (t.type === 'layer' || t.type === 'group') && (t as LayerTrack).automations.length
        ? { ...t, expanded } : t),
    }))
  }, [syncShow])

  const handleToggleGroupCollapsed = useCallback((trackIdx: number) => {
    syncShow(prev => {
      const tracks = [...prev.tracks]
      const gt = tracks[trackIdx] as GroupTrack
      if (gt?.type !== 'group') return prev
      tracks[trackIdx] = { ...gt, collapsed: !gt.collapsed }
      return { ...prev, tracks }
    })
  }, [syncShow])

  const handleToggleExpand = useCallback((trackIdx: number) => {
    syncShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      tracks[trackIdx] = { ...lt, expanded: !lt.expanded }
      return { ...prev, tracks }
    })
  }, [syncShow])

  // U: odpri steze layerjev, ki imajo točke, zapri ostale; ⇧U: zapri vse (pogled, ne undo)
  const handleShowAnimated = useCallback(() => {
    syncShow(prev => ({
      ...prev,
      tracks: prev.tracks.map(t => {
        if (t.type !== 'layer' && t.type !== 'group') return t
        const lt = t as LayerTrack
        const want = lt.automations.some(a => a.keyframes.length > 0 && a.visible !== false)
        return lt.expanded === want ? t : { ...lt, expanded: want }
      }),
    }))
  }, [syncShow])
  const handleShowAnimatedRef = useRef(handleShowAnimated); handleShowAnimatedRef.current = handleShowAnimated
  const handleSetAllExpandedRef = useRef(handleSetAllExpanded); handleSetAllExpandedRef.current = handleSetAllExpanded

  setAllExpandedRef.current = handleSetAllExpanded
  showAnimatedRef.current = handleShowAnimated

  // Pokaži stezo s panela: odpre layer, pokaže skrito stezo in se pomakne do nje
  // select = false (panel parametrov, F2e): izbira layerja / clipa ostane, izbere se samo steza
  const handleRevealLane = useCallback((ti: number, ai: number, select = true) => {
    syncShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[ti] as LayerTrack
      if (!lt?.automations?.[ai]) return prev
      const automations = lt.automations[ai].visible === false
        ? lt.automations.map((a, k) => k === ai ? { ...a, visible: true } : a) : lt.automations
      tracks[ti] = { ...lt, expanded: true, automations }
      // Član zložene skupine: skupino odpri, sicer steze ni videti
      const gi = lt.groupId !== undefined ? tracks.findIndex(t => t.type === 'group' && (t as GroupTrack).resolumeGroupId === lt.groupId) : -1
      if (gi >= 0 && (tracks[gi] as GroupTrack).collapsed) tracks[gi] = { ...(tracks[gi] as GroupTrack), collapsed: false }
      return { ...prev, tracks }
    })
    // Focus kaže samo en layer: za stezo drugega layerja nazaj na vse
    if (focusOnRef.current && focusIdRef.current !== showRef.current.tracks[ti]?.id) setFocusId(null)
    if (select) selectTrack(ti)
    const targetGroup = (showRef.current.tracks[ti] as LayerTrack)?.groupId
    // Višina vsebine nad stezo, v vrstnem redu prikaza
    const tracks = showRef.current.tracks
    const collapsedGroups = new Set(tracks.filter(t => t.type === 'group' && (t as GroupTrack).collapsed).map(t => (t as GroupTrack).resolumeGroupId))
    // Po pogledu (F8): v načinu Focus so ostali layerji zloženi (pogled, ne podatki); združene
    // steze clipov nimajo svoje vrstice. Po naslednjem renderju, ko ima pogled odprto stezo.
    requestAnimationFrame(() => {
      const view = viewTracksRef.current
      let y = 0
      for (const i of displayOrder(tracks)) {
        const t = (view[i] ?? tracks[i]) as LayerTrack
        if ((t as { hidden?: boolean }).hidden) continue
        if (t.type === 'layer' && t.groupId !== undefined && t.groupId !== targetGroup && collapsedGroups.has(t.groupId)) continue
        y += viewRowHeightsRef.current[t.id] ?? DEFAULT_LANE_H
        const lanes = (t.type === 'layer' || t.type === 'group') ? t.automations : []
        const counts = (a: AutomationSubTrack) => a.visible !== false && !(t.type === 'layer' && isMergedFollower(t, a.id))
        if (i === ti) { for (let k = 0; k < ai; k++) if (counts(lanes[k])) y += autoLaneHeightsRef.current[lanes[k].id] ?? DEFAULT_AUTO_H; break }
        if (t.expanded) for (const a of lanes) if (counts(a)) y += autoLaneHeightsRef.current[a.id] ?? DEFAULT_AUTO_H
        if (hasEmptyAutoRow(t)) y += EMPTY_AUTO_ROW_H
      }
      setScrollY(Math.max(0, y - 80))
    })
  }, [syncShow, selectTrack])

  // Desni klik na parameter v panelu (F2e): takoj njegova steza. Obstoječa (kos pod playheadom ali
  // prikazani clip, sicer prva) se pokaže in izbere; brez steze se naredi nova (parameter clipa
  // vezan na prikazani kos, parameter layerja / skupine fiksen) in se pokaže.
  const handleOpenParamLane = useCallback((trackIdx: number, info: ParamInfo, binding: 'layer' | { cueId: string }) => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack | undefined
    if (!lt || (lt.type !== 'layer' && (lt as Track).type !== 'group')) return
    const fps = showRef.current.frameRate, frame = frameStore.get()
    let ai = binding !== 'layer' ? lt.automations.findIndex(a => followsClips(a) && sameRef(a.ref, info.ref)) : -1
    if (ai < 0) ai = laneIndexAt(lt, info.ref, frame, fps)
    if (ai < 0) ai = lt.automations.findIndex(a => sameRef(a.ref, info.ref))
    if (ai >= 0) {
      setSelectedLaneId(lt.automations[ai].id)
      handleRevealLane(trackIdx, ai, false)
      return
    }
    if (showModeRef.current || isLocked(lt, showRef.current.tracks)) return
    const id = `auto-${Date.now()}-${uid++}`
    handleAddParam(trackIdx, info, binding, undefined, false, id)
    setSelectedLaneId(id)
    // Nova steza je zadnja; reveal teče za dodajanjem (isti setRundown, vrstni red ostane)
    handleRevealLane(trackIdx, lt.automations.length, false)
  }, [handleAddParam, handleRevealLane])

  const toggleTrackFlag = useCallback((trackIdx: number, flag: 'muted' | 'locked') => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      tracks[trackIdx] = { ...lt, [flag]: !lt[flag] }
      return { ...prev, tracks }
    })
  }, [setShow])
  const handleToggleMute = useCallback((i: number) => toggleTrackFlag(i, 'muted'), [toggleTrackFlag])
  const handleToggleLock = useCallback((i: number) => toggleTrackFlag(i, 'locked'), [toggleTrackFlag])

  // Ročna višina vrstice v Auto: najprej se zapišejo trenutne samodejne višine (nič ne skoči), nato
  // Fixed (F2c). Fixed potem pokaže te shranjene višine.
  const freezeAutoRows = useCallback(() => {
    if (!rowsAutoRef.current) return
    const a = autoRowsRef.current
    if (a) { setLayerRowHeights(prev => ({ ...prev, ...a.layers })); setAutoLaneHeights(prev => ({ ...prev, ...a.lanes })) }
    rowsAutoStore.set(false)
  }, [])

  const handleResizeAutoLane = useCallback((autoId: string, height: number) => {
    freezeAutoRows()
    setAutoLaneHeights(prev => ({ ...prev, [autoId]: height }))
  }, [freezeAutoRows])

  const handleResizeLayer = useCallback((id: string, height: number) => {
    freezeAutoRows()
    setLayerRowHeights(prev => ({ ...prev, [id]: height }))
  }, [freezeAutoRows])

  // Every layer row and lane taller / shorter at once (touch toolbar: no wheel, small handles)
  const handleScaleRows = useCallback((factor: number) => {
    freezeAutoRows()
    const fit = (h: number, min: number) => Math.round(Math.max(min, Math.min(MAX_ROW_H, h * factor)))
    const tracks = showRef.current.tracks
    setLayerRowHeights(prev => {
      const next = { ...prev }
      for (const t of tracks) if (t.type === 'layer') next[t.id] = fit(prev[t.id] ?? DEFAULT_LANE_H, MIN_LANE_H)
      return next
    })
    setAutoLaneHeights(prev => {
      const next = { ...prev }
      for (const t of tracks) if (t.type === 'layer' || t.type === 'group')
        for (const a of (t as LayerTrack | GroupTrack).automations) next[a.id] = fit(prev[a.id] ?? DEFAULT_AUTO_H, MIN_AUTO_H)
      return next
    })
  }, [freezeAutoRows])

  // Višine vseh vrstic naenkrat (F8): H prilagodi oknu (kot v Live), Compact / Normal gostota
  const setAllRowHeights = useCallback((layerH: number | null, laneH: number | null) => {
    const tracks = showRef.current.tracks
    if (layerH == null) { setLayerRowHeights({}); setAutoLaneHeights({}); return }
    setLayerRowHeights(() => Object.fromEntries(tracks.filter(t => t.type === 'layer').map(t => [t.id, Math.round(layerH)])))
    setAutoLaneHeights(() => Object.fromEntries(tracks.flatMap(t => t.type === 'layer' || t.type === 'group'
      ? (t as LayerTrack | GroupTrack).automations.map(a => [a.id, Math.round(laneH!)]) : [])))
  }, [])
  const densityRef = useRef<'normal' | 'compact'>('normal')
  const setDensity = useCallback((d: 'normal' | 'compact') => {
    densityRef.current = d
    if (d === 'compact') setAllRowHeights(40, 56); else setAllRowHeights(null, null)
  }, [setAllRowHeights])
  // Rows Auto / Fixed (orodna vrstica, H, VIEW meni): Fixed = shranjene višine (ročne ali privzete)
  const setRowsAuto = useCallback((auto: boolean) => { rowsAutoStore.set(auto) }, [])
  const rowKeysRef = useRef({ setDensity, setRowsAuto })
  rowKeysRef.current = { setDensity, setRowsAuto }

  // pair (platno: dvojni klik, klik na črto, "Add key"): na sličici, kjer je že ena točka, nova
  // postane druga točka para (dve točki na isti sličici = skok, kot v Ableton Live; prva konča
  // odsek do sličice, druga velja na njej). Brez pair (Inspector, fader, REC, snapshot) nova
  // vrednost zamenja tisto, ki na sličici velja. Na sličici nikoli tri točke.
  function handleAddKeyframe(trackIdx: number, autoIdx: number, frame: number, value: number, option?: string, pair = false) {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      const auto = { ...autos[autoIdx] }
      const time = framesToSmpte(frame, prev.frameRate)
      const range = (auto.kind ?? 'range') === 'range'
      const kf: Keyframe = {
        time, value, ease: range ? 'linear' : 'hold',
        ...(option !== undefined ? { option } : {}),
      }
      const there = auto.keyframes.flatMap((k, i) => (k.time === time ? [i] : []))
      const same = (k: Keyframe) => Math.abs(k.value - value) < 1e-6 && (k.option ?? '') === (option ?? '')
      if (there.length >= 2) {
        // Par: platno zamenja vrednost bližnje od obeh točk, ostali drugo (ta velja na sličici)
        const first = there[0], last = there[there.length - 1]
        const hit = pair && Math.abs(auto.keyframes[first].value - value) < Math.abs(auto.keyframes[last].value - value) ? first : last
        if (same(auto.keyframes[hit])) return prev
        auto.keyframes = auto.keyframes.map((k, i) => (i === hit ? { ...k, value, ...(option !== undefined ? { option } : {}) } : k))
      } else if (pair && range && there.length === 1) {
        // Ista vrednost: par brez skoka bi bil samo skrita dvojna točka
        if (same(auto.keyframes[there[0]])) return prev
        auto.keyframes = [...auto.keyframes.slice(0, there[0] + 1), kf, ...auto.keyframes.slice(there[0] + 1)]
      } else {
        // A keyframe already at this frame takes the new value and keeps its curve
        const old = there.length ? auto.keyframes[there[0]] : undefined
        if (old && same(old)) return prev
        const next = old ? withKeyUpdates(old, { value, ...(option !== undefined ? { option } : {}) }) : kf
        auto.keyframes = [...auto.keyframes.filter(k => k.time !== time), next].sort(
          (a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate)
        )
      }
      autos[autoIdx] = auto
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }

  const handleUpdateKeyframe = useCallback((trackIdx: number, autoIdx: number, kfIdx: number, updates: Partial<Keyframe>) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      const auto = { ...autos[autoIdx] }
      const kfs = [...auto.keyframes]
      kfs[kfIdx] = withKeyUpdates(kfs[kfIdx], updates)
      if (updates.time) kfs.sort((a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate))
      auto.keyframes = kfs
      autos[autoIdx] = auto
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  // Batch keyframe edits from the canvas (multi-selection): applied in one show update so a
  // drag of several keyframes is one change, indices refer to the lanes before the update
  const editLanes = useCallback((
    fn: (lane: AutomationSubTrack, trackIdx: number, autoIdx: number, fps: number) => AutomationSubTrack | null,
    lanes: { trackIdx: number; autoIdx: number }[],
    undoable = true,
  ) => {
    (undoable ? setShow : syncShow)(prev => {
      const tracks = [...prev.tracks]
      const seen = new Set<string>()
      for (const { trackIdx, autoIdx } of lanes) {
        const key = `${trackIdx}:${autoIdx}`
        if (seen.has(key)) continue
        seen.add(key)
        const lt = tracks[trackIdx] as LayerTrack
        const lane = lt?.automations?.[autoIdx]
        if (!lane) continue
        const next = fn(lane, trackIdx, autoIdx, prev.frameRate)
        if (!next) continue
        const autos = [...lt.automations]
        autos[autoIdx] = {
          ...next,
          keyframes: [...next.keyframes].sort((a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate)),
        }
        tracks[trackIdx] = { ...lt, automations: autos }
      }
      return { ...prev, tracks }
    })
  }, [setShow, syncShow])

  // revert: putting back what an open menu changed (its Cancel) is no undo step of its own, or
  // ⌘Z would bring the cancelled change back
  const handleUpdateKeyframes = useCallback((items: { trackIdx: number; autoIdx: number; kfIdx: number; updates: Partial<Keyframe> }[], revert = false) => {
    editLanes((lane, ti, ai) => {
      const mine = items.filter(i => i.trackIdx === ti && i.autoIdx === ai)
      const kfs = lane.keyframes.map((k, ki) => {
        const u = mine.find(m => m.kfIdx === ki)
        return u ? withKeyUpdates(k, u.updates) : k
      })
      return { ...lane, keyframes: kfs }
    }, items, !revert)
  }, [editLanes])

  const handleDeleteKeyframes = useCallback((items: { trackIdx: number; autoIdx: number; kfIdx: number }[]) => {
    editLanes((lane, ti, ai) => {
      const drop = new Set(items.filter(i => i.trackIdx === ti && i.autoIdx === ai).map(i => i.kfIdx))
      return { ...lane, keyframes: lane.keyframes.filter((_, ki) => !drop.has(ki)) }
    }, items)
  }, [editLanes])

  // Pasted keyframes start at atFrame and replace ones at the same time
  const handlePasteKeyframes = useCallback((trackIdx: number, autoIdx: number, atFrame: number,
    items: KeyframePasteItem[]) => {
    editLanes((lane, _ti, _ai, fr) => {
      const pasted: Keyframe[] = items.map(({ offsetFrames, ...k }) =>
        ({ ...cueKeyframe({ ...k, frame: 0 }), time: framesToSmpte(Math.max(0, atFrame + offsetFrames), fr) }))
      const times = new Set(pasted.map(k => k.time))
      return { ...lane, keyframes: [...lane.keyframes.filter(k => !times.has(k.time)), ...pasted] }
    }, [{ trackIdx, autoIdx }])
  }, [editLanes])

  const handleDeleteKeyframe = useCallback((trackIdx: number, autoIdx: number, kfIdx: number) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      const auto = { ...autos[autoIdx] }
      auto.keyframes = auto.keyframes.filter((_, i) => i !== kfIdx)
      autos[autoIdx] = auto
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  const handleToggleLayerBound = useCallback((trackIdx: number, autoIdx: number) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      // F3a: sledi clipom <-> na časovnici (parameter layerja: followsClips, fiksna: layerBound)
      const { clipId: _c, layerBound: _b, followsClips: _f, ...a } = autos[autoIdx]
      autos[autoIdx] = followsClips(autos[autoIdx]) ? { ...a, layerBound: true }
        : a.ref?.scope === 'clip' ? a : { ...a, followsClips: true }
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  const handleDeleteAutomation = useCallback((trackIdx: number, autoIdx: number) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      tracks[trackIdx] = { ...lt, automations: lt.automations.filter((_, i) => i !== autoIdx) }
      return { ...prev, tracks }
    })
  }, [setShow])

  // Vrstica steze gor / dol v levem stolpcu (vlečenje, Move up / Move down)
  const handleMoveLane = useCallback((trackId: string, row: string, before: string | null) => {
    if (showModeRef.current) return
    const move = (t: Track): Track => t.id !== trackId || (t.type !== 'layer' && t.type !== 'group') || isLocked(t, showRef.current.tracks) ? t
      : moveLaneRow(t as LayerTrack, row, before)
    if (showRef.current.tracks.every(t => move(t) === t)) return   // nič ne spremeni: brez koraka undo
    setShow(prev => ({ ...prev, tracks: prev.tracks.map(move) }))
  }, [setShow])

  const handleEditAutomationTarget = useCallback((trackIdx: number, autoIdx: number, newTarget: string) => {
    if (!newTarget) return
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      autos[autoIdx] = { ...autos[autoIdx], target: newTarget }
      tracks[trackIdx] = { ...lt, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  const selectedTrackRaw = selectedTrackIdx != null ? show.tracks[selectedTrackIdx] : null
  const selectedTrack: LayerTrack | null =
    selectedTrackRaw && selectedTrackRaw.type === 'layer' ? (selectedTrackRaw as LayerTrack) : null
  const selectedCue = selectedTrack && selectedCueIdx != null
    ? selectedTrack.clips[selectedCueIdx] ?? null : null

  // Last frame with content, for the transport's "time to end" countdown
  const endFrame = useMemo(() => {
    let end = 0
    for (const t of show.tracks) {
      if (t.type !== 'layer') continue
      for (const c of (t as LayerTrack).clips)
        end = Math.max(end, smpteToFrames(c.time, fps) + smpteToFrames(c.duration, fps))
    }
    // The file's own length where it is loaded, else the length it had there (tablets)
    const audioSecs = audioLoaded ? audioEngineRef.current.duration : show.audioTrack?.duration ?? 0
    if (show.audioTrack && audioSecs > 0)
      end = Math.max(end, smpteToFrames(show.audioTrack.startOffset, fps) + Math.round(audioSecs * fps))
    return end
  }, [show.tracks, show.audioTrack, audioLoaded, waveformInfo, fps])  // waveformInfo: a new audio file
  endFrameRef.current = endFrame
  const addMarkerAtPlayhead = useCallback(() => window.dispatchEvent(new Event(ADD_MARKER_EVENT)), [])

  // Pogled timelinea (F5): timeline se odpre s celo pesmijo (F2d), razen če shranjeni pogled še
  // velja: okno je podobno široko (± 20 %) in pogled ne kaže več kot pesem + 5 %. Dolžina pesmi
  // je znana šele, ko se zvok naloži; do takrat je na zaslonu shranjeni pogled (če je širina prava).
  const pendingViewRef = useRef<TimelineView | null>(null)
  useEffect(() => {
    if (REMOTE) return
    zoomBackRef.current = []
    const v = viewsRef.current[activeId]
    const w = canvasW()
    const widthOk = !!v?.w && Math.abs(w - v.w) <= v.w * 0.2
    if (v && widthOk) { setPxPerFrame(v.ppf); setScrollFrame(v.sf) }
    pendingViewRef.current = v && widthOk ? v : null
    viewOwnerRef.current = null; fitPendingRef.current = activeId
  }, [activeId])
  // Zvok tega timelinea (ne še prejšnjega, ki je naložen prvi render po preklopu)
  const audioSettled = !show.audioTrack || (audioLoaded && loadedAudioPathRef.current === show.audioTrack.filePath) || !!audioMissing
  useEffect(() => {
    if (REMOTE || fitPendingRef.current !== activeId || !audioSettled) return
    const v = pendingViewRef.current
    // Velja samo pogled, ki kaže pesem (F6, N2): ne preveč oddaljen in ne odmaknjen čez konec;
    // vsaj pol okna (ali vsa pesem, če je krajša) mora biti znotraj 0 … konec
    const vis = v ? canvasW() / v.ppf : 0
    const inSong = !!v && Math.min(endFrame, v.sf + vis) - v.sf >= Math.min(vis * 0.5, endFrame)
    const keep = !!v && (endFrame <= 0 || (vis <= endFrame * 1.05 + 1 && inSong))
    if (!keep && endFrame > 0) fitWhole()
    pendingViewRef.current = null
    fitPendingRef.current = null; viewOwnerRef.current = activeId
  }, [endFrame, activeId, audioSettled])
  useEffect(() => {
    if (REMOTE || viewOwnerRef.current !== activeId) return
    const t = setTimeout(() => { delete viewsRef.current[activeId]; viewsRef.current[activeId] = { ppf: pxPerFrame, sf: scrollFrame, w: canvasW() }; saveViews(viewsRef.current) }, 600)
    return () => clearTimeout(t)
  }, [pxPerFrame, scrollFrame, activeId])

  // End of the take: the timeline end, or the transport stopped (Stop, another timeline's LTC)
  useEffect(() => {
    if (REMOTE || arenaRec.state !== 'recording') return   // the app window ends the take
    const check = () => {
      if (engineState.playing) { recSeenPlayingRef.current = true }
      const atEnd = endFrame > 0 && frameStore.get() >= endFrame
      if (atEnd || (recSeenPlayingRef.current && !engineState.playing)) stopArenaRecording()
    }
    check()
    return frameStore.subscribe(check)
  }, [engineState.playing, arenaRec.state, endFrame, stopArenaRecording])


  const editingEntry = editingEntryId ? rundown.find(e => e.id === editingEntryId) ?? null : null

  // A pending confirmation that is a rundown entry (GO / ◀ / a card), not Stop or the show view's buttons
  const entryArmed = stopArmed && !['stop', 'manual', 'setup'].includes(stopArmed) ? stopArmed : null

  // One set of alarms for the health bar and the show view
  const brokenLanes = show.tracks.flatMap(t => t.type === 'layer' || t.type === 'group'
    ? (t as LayerTrack | GroupTrack).automations.filter(a => laneStatus[a.id]?.state === 'broken')
      .map(a => `${t.type === 'layer' ? `L${(t as LayerTrack).resolumeLayerIndex}` : `G${(t as GroupTrack).resolumeGroupIndex}`} ${a.name}`)
    : [])
  const detached = !!engineState.detached, ltcOff = !!engineState.ltcOff, ltcLed = !!engineState.ltcLed, relinkWaits = !!engineState.relinkWaits
  const health = {
    ...clock, detached, ltcOff, active: showMode || engineState.playing || detached, resolumeConnected: engineState.resolumeConnected,
    brokenLanes, missingClips: missing.clips, movedClips: movedNames, changedClips: missing.changed, missingTracks: missing.tracks, foreignComposition: missing.foreign, manual: manualLanes, arenaRec,
  }
  const alarms = alarmsOf(health)

  // Funkcije za TimelineCanvas (React.memo): isti objekti med upodobitvami, kličejo zadnjo različico
  // (F2: composition poll, scroll in stanje enginea ne rišejo več vsega platna)
  const canvasHandlers = useStableHandlers({
    onSetTempoMap: handleSetTempoMap,
    onSetDownbeat: (f: number) => setShow(prev => ({ ...prev, downbeat: f > 0 ? framesToSmpte(f, prev.frameRate) : undefined })),
    onSetMarkers: (markers: Show['markers']) => setShow(prev => ({ ...prev, markers })),
    onDropAudio: showMode || REMOTE ? undefined : handleDropAudioFile,
    onScrollY: handleScrollY, onScrollYTo: handleScrollYTo, onScrollFrame: setScrollFrame, onSeek: handleSeek,
    onZoom: zoomKey, onZoomTo: zoomTo,
    onSelectCue: selectCue, onSelectLane: selectLane, onClearSelection: clearSelection, onDropClip: handleDropClip, onPlaced: () => setPlacing(null), onUndo: undo,
    onScaleRows: handleScaleRows, onUpdateCue: handleUpdateCue, onEditTracks: handleEditTracks,
    onAddKeyframe: handleAddKeyframe, onUpdateKeyframe: handleUpdateKeyframe, onDeleteKeyframe: handleDeleteKeyframe,
    onUpdateKeyframes: handleUpdateKeyframes, onDeleteKeyframes: handleDeleteKeyframes,
    onClipFade: handleClipFade, onCrossfade: handleCrossfade,
    onCopyClipAutomation: handleCopyClipAutomation, onPasteClipAutomation: handlePasteClipAutomation,
    onPasteLaneOnCue: handlePasteLaneOnCue, onResizeAutoLane: handleResizeAutoLane,
  })

  // Zgornja vrstica (F2a): stanje opreme za pilulo Rig in širina stolpca doka, s katerim se
  // poravnajo gumbi vrstice kartic (levi rob panela doka; panel + 1 px reža + trak 30 px)
  const rigPorts = useMemo(() => ({ osc: settings.resolume.oscPort, rest: settings.resolume.restPort }), [settings.resolume.oscPort, settings.resolume.restPort])
  const ltcUsedA = ltcEnabledShows.some(e => ltcInputOf(e.show.clock.source) === 'a')
  const ltcUsedB = ltcEnabledShows.some(e => ltcInputOf(e.show.clock.source) === 'b')
  const rigLtc = useMemo(() => ({
    a: settings.ltcA, b: settings.ltcB, input: ltcInput, active: clock.ltcActive, used: { a: ltcUsedA, b: ltcUsedB },
  }), [settings.ltcA, settings.ltcB, ltcInput, clock.ltcActive, ltcUsedA, ltcUsedB])
  // Stolpec doka (F2c): vrstica zavihkov + panel, širok widths.dock, od desnega roba okna; zaprt dok
  // (samo trak 28 px) = 0, takrat je Health 360 in gumbi vrstice kartic 16 px od roba
  const dockColumnW = rightPanel && !activeIsBreak ? widths.dock : 0
  // Odprt dok: zavihek, ki ga ta način pozna (SHOW ima samo Clips), in ne med odmorom
  const dockOpen = !!rightPanel && !activeIsBreak && (rightPanel === 'clips' || !showMode)

  // Orodna vrstica časovnice (F2c): kateri gumb Lanes ustreza stanju (samo layerji s stezami)
  const lanesState = useMemo<LanesState>(() => {
    const ls = show.tracks.filter(t => (t.type === 'layer' || t.type === 'group') && (t as LayerTrack).automations.length) as LayerTrack[]
    return {
      all: ls.length > 0 && ls.every(t => t.expanded),
      none: ls.length > 0 && ls.every(t => !t.expanded),
      animated: ls.length > 0 && ls.every(t => !!t.expanded === t.automations.some(a => a.keyframes.length > 0 && a.visible !== false)),
    }
  }, [show.tracks])
  const snapAutoText = formatSnapStep(gridSnapOf({ on: true, grid: 'auto' }, tempo, rulerMode, pxPerFrame, fps)!, fps)

  // Celica Health v transportu SETUP (F2b): alarmi, MANUAL, napaka vhoda LTC, autosave in opombe
  // (obnovljena seja) z vsemi dejanji, ki so jih imeli pasovi nad platnom
  const healthExtras = useMemo<HealthExtra[]>(() => [
    ...(ltcError && !REMOTE ? [{ key: 'ltc-input', level: 'warn' as const, title: ltcError.text, hint: ltcError.raw, onDismiss: () => setLtcError(null) }] : []),
    ...(autosaveFailed ? [{ key: 'autosave', level: 'warn' as const, title: 'Autosave failed', detail: 'not enough storage: save the timeline manually (⌘S)', onDismiss: () => setAutosaveFailed(false) }] : []),
    ...(sessionUnsaved ? [{ key: 'session', level: 'danger' as const, title: 'Session not saved', detail: 'the disk is full or not writable: a crash would lose the last changes', hint: sessionUnsaved }] : []),
    ...(fileNotice ? [{ key: 'file', level: 'warn' as const, title: fileNotice.title, detail: fileNotice.detail, onDismiss: () => setFileNotice(null) }] : []),
  ], [ltcError, autosaveFailed, sessionUnsaved, fileNotice])
  const healthNotes = useMemo<HealthNote[]>(() => restoredAt && !autosaveFailed ? [{
    key: `restored-${restoredAt}`, title: 'Restored unsaved changes',
    detail: `from the last session (${new Date(restoredAt).toLocaleString('en-GB')}). Autosave is off: save with ⌘S.`,
    // Brez gumba New showfile (F6, P0): z enim klikom je ustavil predvajanje in zamenjal rundown,
    // brez razveljavitve; obvestilo pride ravno po sesutju, torej lahko na večer showa. Nov showfile
    // je v meniju datoteke (dva klika).
    onDismiss: () => setRestoredAt(null),
  }] : [], [restoredAt, autosaveFailed])
  const reenableGuarded = useCallback((ids?: string[]) => { if (!needsConfirm('manual')) handleReenable(ids) }, [needsConfirm, handleReenable])
  // Konec snemanja v Areni ustavi show: v SHOW drugi pritisk, kot ■ (meni VIEW, čip v vrstici zdravja)
  const toggleArenaRecGuarded = useCallback(() => {
    if (arenaRecRef.current.state !== 'idle' && needsConfirm('stop')) return
    toggleArenaRec()
  }, [needsConfirm, toggleArenaRec])
  // SHOW (F4a): napaka vhoda LTC, autosave in obnovljena seja kot čipi v vrstici zdravja (nič ne potisne slike)
  const showNotices = useMemo<HealthNotice[]>(() => [
    ...(ltcError && !REMOTE ? [{ key: 'ltc-input', level: 'warn' as const, text: ltcError.text, hint: ltcError.raw, onDismiss: () => setLtcError(null) }] : []),
    ...(autosaveFailed ? [{ key: 'autosave', level: 'warn' as const, text: 'Autosave failed', detail: 'not enough storage: save the timeline manually (⌘S)', onDismiss: () => setAutosaveFailed(false) }] : []),
    ...(restoredAt && !autosaveFailed ? [{
      key: 'restored', level: 'note' as const, text: 'Restored unsaved changes',
      detail: `from the last session (${new Date(restoredAt).toLocaleString('en-GB')}). Autosave is off: save with ⌘S.`,
      onDismiss: () => setRestoredAt(null),   // brez New showfile (F6, P0)
    }] : []),
    ...(sessionUnsaved ? [{ key: 'session', level: 'warn' as const, text: 'Session not saved', detail: 'the disk is full or not writable: a crash would lose the last changes', hint: sessionUnsaved, onDismiss: () => setSessionUnsaved(null) }] : []),
    ...(fileNotice ? [{ key: 'file', level: 'warn' as const, text: fileNotice.title, detail: fileNotice.detail, onDismiss: () => setFileNotice(null) }] : []),
  ], [ltcError, autosaveFailed, restoredAt, sessionUnsaved, fileNotice])
  const relink = useCallback(() => requestUnlink(false), [requestUnlink])
  const dismissRecError = useCallback(() => setArenaRec({ error: null }), [setArenaRec])
  const moveBlocked = showMode ? 'leave SHOW to move them' : engineState.playing ? 'stop to move them'
    : !engineState.resolumeConnected ? 'Arena is offline' : null
  const moveClips = useMemo(() => ({ run: openFollow, blocked: moveBlocked }), [openFollow, moveBlocked])
  const healthCell = useMemo(() => (
    <HealthCell alarms={alarms} manual={manualLanes} extras={healthExtras} notes={healthNotes}
      ltcName={show.clock.source === 'ltc-b' ? 'LTC B' : 'LTC A'} fps={fps}
      onReenable={reenableGuarded} onReconnect={handleReconnect} onRelink={relink} relinkWaits={relinkWaits} onDismissRecError={dismissRecError} moveClips={moveClips} />
  // alarms je nov seznam ob vsakem renderju App: ključ iz vsebine, da celica ne riše z vsakim
  ), [JSON.stringify(alarms), manualLanes, healthExtras, healthNotes, show.clock.source, fps, reenableGuarded, handleReconnect, relink, relinkWaits, dismissRecError, moveClips])

  if (phoneRemote) return (
    <MissingCues.Provider value={missing.cues}>
    <PanelBoundary name="Show view" resetKey={activeId}>
    <ShowView
      awake={awake} show={show} laneStatus={laneStatus}
      rundown={rundown} activeId={activeId}
      playing={engineState.playing} fps={fps} offsetFrames={offsetFrames} endFrame={endFrame}
      tempo={tempo}
      clockLabel={show.clock.source === 'ltc-b' ? 'LTC B' : isLtcSource(show.clock.source) ? 'LTC A' : 'INT'}
      clockOk={isLtcSource(show.clock.source) ? clock.ltcActive : null}
      resolumeConnected={engineState.resolumeConnected}
      showMode={showMode}
      stopArmed={stopArmed === 'stop'}
      goArmed={entryArmed}
      manualArmed={stopArmed === 'manual'}
      setupArmed={stopArmed === 'setup'}
      detached={detached} ltcLed={ltcLed} ltcOff={ltcOff} relinkWaits={relinkWaits} onUnlink={requestUnlink}
      onSetup={() => {
        // Leaving SHOW mode is for every device: while it plays, it takes a second tap
        if (needsConfirm('setup')) return
        clearForcedView(); setShowMode(false)
      }}
      alarms={alarms} manual={manualLanes}
      onReenable={ids => { if (!needsConfirm('manual')) handleReenable(ids) }}
      arenaRec={arenaRec}
      onPlay={handlePlay} onStop={requestStop}
      onLocate={handleLocate} onSeek={handleSeek}
      onGo={confirmedGo}
      onToggleArenaRec={() => {
        // Stopping a take stops the show: in SHOW mode it takes a second tap, like ■
        if (arenaRecRef.current.state !== 'idle' && needsConfirm('stop')) return
        toggleArenaRec()
      }}
    />
    </PanelBoundary>
    </MissingCues.Provider>
  )

  return (
    <MissingCues.Provider value={missing.cues}>
    <div className={`app${showMode ? ' show-mode' : ''}${showMode && detached ? ' unlinked' : ''}${recordArmed && !showMode ? ' rec-armed' : ''}`}
      style={TOUCH ? undefined : { ['--headers-w' as any]: `${widths.headers}px` }}>
      {/* A panel that fails must not take App with it (App runs LTC, GO, STOP): each in its own boundary */}
      <PanelBoundary name="Rundown" resetKey={activeId}>
      <RundownStrip
        rundown={rundown}
        activeId={activeId}
        playing={engineState.playing}
        showMode={showMode}
        showfileName={showfileName}
        showfilePath={showfile.path}
        showfileDirty={showfileDirty}
        autosave={showfile.autosave}
        savedAt={showfileSavedAt}
        saveError={showfileError}
        resolumeConnected={engineState.resolumeConnected}
        resolumeHost={settings.resolume.host}
        resolumePorts={rigPorts}
        currentDeck={selectedDeck ? { index: selectedDeck.index, name: selectedDeck.name, color: selectedDeck.color, count: decks.length } : null}
        ltc={rigLtc}
        dockWidth={dockColumnW}
        onSelect={id => { if (id !== activeId && !needsConfirm(id)) handleSelectEntry(id) }}
        confirmEntryId={entryArmed}
        onReorder={handleReorder}
        onAddShow={handleAddShow}
        onAddBreak={handleAddBreak}
        onEdit={setEditingEntryId}
        onDelete={handleDeleteEntry}
        onDuplicate={handleDuplicateEntry}
        onOpenSetlist={() => setSetlistOpen(true)}
        onNewShowfile={handleNewShowfile}
        onOpenShowfile={handleOpenShowfile}
        onSaveShowfile={handleSaveShowfile}
        onSaveShowfileAs={api.__web ? null : handleSaveShowfileAs}
        onRenameShowfile={handleRenameShowfile}
        onToggleAutosave={handleToggleAutosave}
        onImportTimeline={handleImportTimeline}
        onExportTimeline={handleExportTimeline}
        onSettings={() => setShowSettings(true)}
        setupArmed={stopArmed === 'setup'}
        viewMenuExtra={showMode && !REMOTE ? (
          <button className="dropdown-item" disabled={arenaRec.state === 'starting'}
            onClick={toggleArenaRecGuarded}
            title="Record this timeline in Arena: arm, then Play. In SHOW it lives here, away from GO (the health row shows it only while armed or recording)">
            {arenaRec.state === 'recording' ? '● Stop the Arena recording' : arenaRec.armed ? '● Disarm REC ARENA' : '● REC ARENA: arm recording'}
          </button>
        ) : undefined}
        onToggleShowMode={() => {
          // Iz SHOW med predvajanjem samo z drugim pritiskom (kot SETUP v pasu SHOW); v SHOW gre takoj
          if (showModeRef.current && needsConfirm('setup')) return
          setShowMode(m => !m)
        }}
        onReconnect={handleReconnect}
      />
      </PanelBoundary>

      {!showMode && <PanelBoundary name="Transport bar" resetKey={activeId}>
      <TransportBar
        engineState={engineState}
        show={show}
        offsetFrames={offsetFrames}
        endFrame={endFrame}
        ltcActive={ltcActive}
        ltcOutside={ltcOutside} ltcOffset={ltcOffset}
        followTc={followTc}
        onToggleFollowTc={() => updateSettings({ followTc: !followTc })}
        anyLtcTimeline={ltcShouldRun}
        recordArmed={recordArmed}
        onToggleRecord={() => setRecordArmed(r => !r)}
        arenaRec={arenaRec}
        onToggleArenaRec={toggleArenaRec}
        readOnly={showMode}
        onPlay={handlePlay}
        onStop={requestStop}
        stopArmed={stopArmed === 'stop'}
        detached={detached} onUnlink={requestUnlink}
        onLocate={handleLocate}
        onSetBpm={bpm => setShow(prev => {
          // Brez BPM tudi brez mape tempa
          if (bpm === undefined || !prev.tempoMap || prev.tempoMap.length < 2) { const next: Show = { ...prev, bpm }; if (bpm === undefined) delete next.tempoMap; return next }
          // Z mapo: vpis (ali TAP) spremeni točko, ki velja na playheadu
          const f = frameStore.get(), toF = (t: string) => smpteToFrames(t, prev.frameRate)
          let at = 0
          prev.tempoMap.forEach((p, i) => { if (toF(p.time) <= f) at = i })
          const n = normalizeTempoMap(prev.tempoMap.map((p, i) => i === at ? { ...p, bpm } : p), toF, '00:00:00:00')
          return n ? { ...prev, bpm: n.bpm, tempoMap: n.tempoMap } : prev
        })}
        entryId={activeId}
        arenaBpm={arenaTempo ? arenaTempo.value : null}
        onToggleLinkTempo={() => setShow(prev => ({ ...prev, linkTempo: prev.linkTempo === false ? undefined : false }))}
        onPushTempo={bpm => { if (arenaTempo) api.setParamById(arenaTempo.id, bpm) }}
        dockWidth={dockColumnW}
        ltcError={ltcError?.text ?? null}
        health={healthCell}
      />
      </PanelBoundary>}

      {/* SHOW (Desktop, F4a): en kontrolni pas namesto kartic in show bara, pod njim fiksna vrstica zdravja */}
      {showMode && <PanelBoundary name="Show band" resetKey={activeId}>
      <ShowBand rundown={rundown} activeId={activeId} show={show} playing={engineState.playing} detached={detached} ltcLed={ltcLed} ltcOff={ltcOff} relinkWaits={relinkWaits}
        fps={fps} offsetFrames={offsetFrames} endFrame={endFrame} tempo={tempo}
        stopArmed={stopArmed === 'stop'} goArmed={entryArmed} confirmMs={STOP_CONFIRM_MS} arenaRec={arenaRec}
        onUnlink={requestUnlink} onPlay={handlePlay} onStop={requestStop} onGo={confirmedGo} />
      </PanelBoundary>}
      {showMode && <PanelBoundary name="Health row" resetKey={activeId}>
      <ShowHealth alarms={alarms} manual={manualLanes} manualArmed={stopArmed === 'manual'} show={show}
        nextShow={(() => { const n = rundown[rundown.findIndex(e => e.id === activeId) + 1] ?? null; return n?.type === 'show' ? n.show : null })()}
        isBreak={activeIsBreak} detached={detached} ltcOff={ltcOff}
        ltcActive={ltcActive} ltcOutside={ltcOutside} ltcOffset={ltcOffset}
        followTc={followTc} anyLtcTimeline={ltcShouldRun} onToggleFollowTc={() => updateSettings({ followTc: !followTc })}
        arenaRec={arenaRec} stopArmed={stopArmed === 'stop'} fps={fps} notices={showNotices}
        onToggleArenaRec={toggleArenaRecGuarded} onReenable={reenableGuarded} onReconnect={handleReconnect}
        onDismissRecError={dismissRecError} />
      </PanelBoundary>}

      {/* SHOW mode (Desktop style): the show view's minimal picture instead of the lanes */}
      {showMode ? (
        <PanelBoundary name="Show picture" resetKey={activeId}>
        <ShowMain show={show} rundown={rundown} activeId={activeId} entry={activeEntry} next={rundown[rundown.findIndex(e => e.id === activeId) + 1] ?? null}
          isBreak={activeIsBreak} playing={engineState.playing} detached={detached} relinkWaits={relinkWaits} endFrame={endFrame} offsetFrames={offsetFrames} laneStatus={laneStatus}
          onSeek={handleSeek} onLocate={handleLocate} />
        </PanelBoundary>
      ) : (
      <div className="main-area">
        {activeIsBreak ? (
          <div className="break-panel">
            <div className="break-panel-icon">⏸</div>
            <div className="break-panel-label">{(activeEntry as BreakEntry).label}</div>
            <div className="break-panel-duration">{(activeEntry as BreakEntry).duration}</div>
            {(activeEntry as BreakEntry).notes && (
              <div className="break-panel-notes">{(activeEntry as BreakEntry).notes}</div>
            )}
          </div>
        ) : (
          <PanelBoundary name="Timeline" resetKey={activeId}>
          <div className="timeline-column">
          <TimelineToolbar
            layerCount={show.tracks.filter(t => t.type === 'layer').length}
            focusName={focusOn ? (show.tracks.find(t => t.id === focusId)?.name ?? null) : null}
            onExitFocus={() => setFocusId(null)}
            automationMode={automationMode} onToggleAutomation={() => setAutomationMode(m => !m)}
            lanes={lanesState}
            onLanesAll={() => handleSetAllExpanded(true)} onLanesAnimated={handleShowAnimated} onLanesNone={() => handleSetAllExpanded(false)}
            rulerMode={rulerMode} hasTempo={!!tempo}
            onSetRulerMode={m => { if (m !== rulerMode) syncShow(prev => ({ ...prev, rulerMode: m })) }}
            snap={snap} snapAuto={snapAutoText} grids={snapGridsFor(show)} onSetSnap={setSnap}
            lockEnvelopes={!!show.lockEnvelopes}
            onToggleLockEnvelopes={() => syncShow(prev => ({ ...prev, lockEnvelopes: prev.lockEnvelopes ? undefined : true }))}
            onZoomOut={() => zoomKey(1 / 1.5)} onFit={() => zoomTo(null)} onZoomIn={() => zoomKey(1.5)}
            rowsAuto={rowsAuto} onSetRowsAuto={setRowsAuto}
          />
          {/* Touch: the edit toolbar's row (TimelineCanvas renders the buttons into it) */}
          {TOUCH && <div className="touch-edit-row" id="touch-edit-slot" />}
          {/* Pregled (24 px) je vedno viden (22. 12.: skrivanje pri celi pesmi je motilo) */}
          <OverviewBar
            tracks={show.tracks} markers={show.markers} fps={fps} decks={decks}
            endFrame={endFrame} scrollFrame={scrollFrame} pxPerFrame={pxPerFrame}
            onScrollFrame={f => { autoScrollRef.current = false; setScrollFrame(f) }}
            onPxPerFrame={setPxPerFrame} onFit={() => zoomTo(null)}
          />
          <div className="timeline-section">
            <LaneHeaders
              tracks={viewTracks} selectedIdx={selectedTrackIdx}
              selectedLaneId={selectedLaneId} onSelectLane={selectLane} selectedCueId={selection.cueId}
              layerRowHeights={viewRowHeights} autoLaneHeights={effAutoLaneHeights}
              scrollY={scrollY} onViewportH={setLanesViewH}
              rulerStart={show.clock.offset || '00:00:00:00'} rulerLength={endFrame > 0 ? shortDuration(endFrame, fps) : '\u2014'}
              markerCount={show.markers.length} onAddMarker={addMarkerAtPlayhead}
              audioTrack={show.audioTrack}
              readOnly={showMode}
              onSelect={selectTrack}
              onToggleMute={handleToggleMute}
              onToggleLock={handleToggleLock}
              onToggleExpand={handleToggleExpand}
              onResizeLayer={handleResizeLayer}
              onResizeAutoLane={handleResizeAutoLane}
              onDeleteAutomation={handleDeleteAutomation} onMoveLane={handleMoveLane}
              onToggleLayerBound={handleToggleLayerBound}
              onEditAutomationTarget={handleEditAutomationTarget}
              composition={composition}
              fps={fps}
              laneStatus={laneStatus}
              overrides={overrides}
              onReenable={handleReenable}
              onToggleGroupCollapsed={handleToggleGroupCollapsed}
              onAddParam={handleAddParam}
              onRetarget={handleRetarget}
              onUpdateAutomation={updateAutomation}
              onSnapshot={handleSnapshot}
              onScrollY={handleScrollY}
              onLoadAudio={handleLoadAudioTrack}
              onUpdateAudio={handleUpdateAudioTrack}
              onDropAudio={handleDropAudioFile} onRemoveAudio={handleRemoveAudioTrack}
              audioMissing={!!audioMissing} audioLoaded={audioLoaded} audioOff={!!settings.audioOut.off}
              onAudioStartAtPlayhead={() => handleUpdateAudioTrack({ startOffset: framesToSmpte(frameStore.get(), show.frameRate) })}
              hasTempo={!!tempo}
              tempo={tempo} tempoLaneOpen={tempoLaneOpen} tempoChanges={Math.max(0, (show.tempoMap?.length ?? 1) - 1)}
              onToggleTempoLane={() => setTempoLaneOpenById(m => ({ ...m, [activeId]: !tempoLaneOpen }))}
              onSetTransition={(paramId, seconds) => { api.setParamById(paramId, seconds) }}
              laneClipboard={laneClipboard} onCopyLane={handleCopyLane}
              onPasteLane={ti => handlePasteLane(ti)} pasteLaneUnavailable={pasteLaneUnavailable} onPasteCurve={handlePasteCurve}
              automationMode={aModeView} onChooseALane={handleChooseALane}
            />
            <Splitter onDrag={(dx, start) => { if (start) dragStartW.current = widthsRef.current.headers; setWidth('headers', dragStartW.current + dx) }} onReset={() => setWidth('headers', HEADERS_DEFAULT_W)} title="Header column width: drag · double-click: default" />
            <TimelineCanvas
              tracks={viewTracks} markers={show.markers} fps={fps} tempo={tempo} rulerMode={rulerMode} snap={snap}
              tempoPoints={tempoPoints}
              readOnly={showMode} laneStatus={laneStatus} overrides={overrides} decks={decks} missingCues={missing.cues} tcOffset={offsetFrames}
              pxPerFrame={pxPerFrame} scrollFrame={scrollFrame}
              draggingClip={draggingClip} autoLaneHeights={effAutoLaneHeights}
              layerRowHeights={viewRowHeights}
              audioTrack={show.audioTrack}
              audioDuration={audioLoaded ? audioEngineRef.current.duration : 0}
              waveformInfo={waveformInfo}
              audioMissing={!!audioMissing}
              automationMode={automationMode && !showMode}
              scrollY={scrollY} placing={placing} historyTick={historyTick}
              canUndo={!!historyRef.current.get(activeId)?.past.length || !!rundownHistoryRef.current.past.length}
              canRedo={!!historyRef.current.get(activeId)?.future.length || !!rundownHistoryRef.current.future.length} lockEnvelopes={!!show.lockEnvelopes} playing={engineState.playing}
              transitionSecs={transitionSecs}
              canPasteClipAutomation={canPasteClipAutomation}
              laneClipboard={laneClipboard}
              selectedTrackIdx={selectedTrackIdx} selectedCueIdx={selectedCueIdx} selectedLaneId={selectedLaneId}
              clipFadeUnavailable={clipFadeUnavailable} pasteLaneUnavailable={pasteLaneUnavailable}
              fadeKey={`${engineState.resolumeConnected ? 1 : 0}|${decksKey}|${clipCacheTick}`}
              {...canvasHandlers}
            />
          </div>
          </div>
          </PanelBoundary>
        )}

        {/* Delilnik doka: vlečenje spremeni širino odprtega panela (zapomni se na napravi) */}
        {dockOpen && (
          <Splitter onDrag={(dx, start) => { if (start) dragStartW.current = widthsRef.current.dock; setWidth('dock', dragStartW.current - dx) }} onReset={() => setWidth('dock', DOCK_DEFAULT_W)} title="Panel width: drag · double-click: default" />
        )}
        {/* Dok (F2c): vrstica zavihkov 32 px v isti vrsti kot orodna vrstica, pod njo odprti panel */}
        {dockOpen && rightPanel && (
          <div className="dock-col" style={{ width: widths.dock }}>
            <DockTabBar open={rightPanel} onSelect={selectRightPanel} onClose={() => setRightPanel(null)} showMode={showMode}
              clipsOffline={!engineState.resolumeConnected} inspectorHint={hasSelection && rightPanel !== 'inspector'} />
            {showAutoPanel && (
              <PanelBoundary name="Automation" resetKey={activeId}>
              <div className="dock-panel">
              <AutomationPanel
                tracks={show.tracks} fps={fps} endFrame={endFrame}
                laneStatus={laneStatus} overrides={overrides} readOnly={showMode}
                onReveal={handleRevealLane}
                selectedLaneId={selectedLaneId} onSelectLane={selectLane} onChooseALane={handleChooseALane}
                onReenable={ids => { if (!needsConfirm('manual')) handleReenable(ids) }}
                onClose={() => setRightPanel(null)}
              />
              </div>
              </PanelBoundary>
            )}
            {showBrowser && (
              <PanelBoundary name="Clip browser" resetKey={activeId}>
              <div className="dock-panel">
              <ClipBrowser
                tracks={show.tracks}
                liveComposition={composition}
                onDragStart={setDraggingClip}
                onDragEnd={() => setDraggingClip(null)}
                onPlace={setPlacing}
              />
              </div>
              </PanelBoundary>
            )}
            {showInspector && (
              <PanelBoundary name="Inspector" resetKey={activeId}>
              <div className="dock-panel">
              <BottomPanel
                show={show}
                track={selectedTrack} cue={selectedCue} readOnly={showMode}
                group={selectedTrackRaw?.type === 'group' ? selectedTrackRaw as GroupTrack : null}
                decks={decks} missingCues={missing.cues} tcOffset={offsetFrames}
                onToggleKey={handleToggleKey} onParamEdit={handleParamEdit}
                trackIdx={selectedTrackIdx} fps={fps}
                selectedLaneId={selectedLaneId} overrides={overrides} transitionSecs={transitionSecs}
                onOpenLane={handleOpenParamLane}
                onReenable={ids => { if (!needsConfirm('manual')) handleReenable(ids) }}
                onUpdateCue={handleUpdateCue} onDeleteCue={handleDeleteCue}
                onClose={clearSelection}
              />
              </div>
              </PanelBoundary>
            )}
          </div>
        )}
        {!activeIsBreak && !dockOpen && (
          <DockRail onOpen={selectRightPanel} showMode={showMode}
            clipsOffline={!engineState.resolumeConnected}
            inspectorHint={hasSelection} />
        )}
      </div>
      )}

      {/* Spodaj ostane samo vrstica z namigom; inšpektor je v desnem doku (F6) */}
      {!activeIsBreak && !showMode && <InfoBar />}
      {showMode && <ShowNotice />}
      {quitHint && <div className="quit-hint" role="status">Press ⌘Q again to quit Resolume Timeline</div>}

      {showSettings && (
        <ClockSettingsModal
          settings={settings} showfileName={showfileName} fps={fps}
          onSave={updateSettings}
          onClose={() => setShowSettings(false)}
        />
      )}

      {editingEntry && (
        <RundownEditModal
          entry={editingEntry}
          onSave={handleEditEntry}
          isActive={editingEntry.id === activeShowEntry?.id}
          otherTimelines={rundown.filter((e): e is ShowEntry => e.type === 'show' && e.id !== editingEntry.id)
            .map(e => ({ name: e.show.name, source: e.show.clock.source, offset: e.show.clock.offset || '00:00:00:00' }))}
          onClose={() => setEditingEntryId(null)}
        />
      )}
      {showKeys && <ShortcutSheet onClose={() => setShowKeys(false)} />}
      {setlistOpen && (
        <PanelBoundary name="Setlist" resetKey={activeId}>
        <Setlist rundown={rundown} activeId={activeId} showMode={showMode} confirmEntryId={entryArmed}
          onSelect={id => {
            if (id === activeId) return
            // SETUP: seznam ostane odprt (dvojni klik ureja); SHOW: zapre se šele po preklopu (drugi pritisk)
            if (!showMode) { handleSelectEntry(id); return }
            if (!needsConfirm(id)) { handleSelectEntry(id); setSetlistOpen(false) }
          }}
          onEdit={id => { setSetlistOpen(false); setEditingEntryId(id) }}
          onReorder={handleReorder} onClose={closeSetlist} />
        </PanelBoundary>
      )}
      {midiOpen && (
        <PanelBoundary name="MIDI" resetKey={activeId}>
        <MidiSheet map={midiMap} status={midiStatus} learning={midiLearn} onClose={() => setMidiOpen(false)}
          onLearn={a => { midiRouter.learn = a; setMidiLearn(a) }}
          onClear={a => { delete midiRouter.map[a]; saveMidiMap(midiRouter.map); setMidiMap({ ...midiRouter.map }) }} />
        </PanelBoundary>
      )}
      {followPlan && <FollowDialog plan={followPlan} blocked={moveBlocked} onConfirm={applyFollow} onCancel={() => setFollowPlan(null)} />}
    </div>
    </MissingCues.Provider>
  )
}
