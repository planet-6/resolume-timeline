import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import type { Show, Track, LayerTrack, GroupTrack, AutomationSubTrack, ClipCue, EngineState, Keyframe, ParamRef, TempoPoint } from '../../shared/show'
import { normalizeTempoMap } from '../../shared/tempo'
import type { ResolumeComposition } from '../../shared/resolume'
import { isValidRundown, type RundownEntry, type ShowEntry, type BreakEntry } from '../../shared/concert'
import { showfileData, showfileKey, isShowfile, settingsFromShow, withProject, type ShowfileMeta, type ShowfileData, type ProjectSettings } from '../../shared/showfile'
import { rv, layerDisplayName, resolumeColor, layerTransition } from '../../shared/resolume'
import { TransportBar } from './components/TransportBar'
import { LaneHeaders } from './components/LaneHeaders'
import { TimelineCanvas } from './components/TimelineCanvas'
import { convertItems, crossfadeFade } from './material'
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
import { AudioEngine } from './audio-engine'
import type { WaveformInfo } from './audio-engine'
import { loadAutosave, writeAutosave, clearAutosave } from './autosave'
import { TAG_COLORS } from './theme'
import { resolveShow, laneFieldsFor, rememberClip, knownClip } from './resolver'
import type { LaneStatusMap } from './laneStatus'
import { decksOf, deckOfCue } from './decks'
import { HealthBar } from './components/HealthBar'
import { alarmsOf, type ClockStatus } from './alarms'
import { MissingCues, missingKey, missingOf } from './missing'
import { SHORTCUTS_EVENT, ShortcutSheet } from './components/ShortcutSheet'
import { applyDelta, deltaRundown } from '../../shared/sessionDelta'
import { ShowView } from './components/show/ShowView'
import { ShowMain } from './components/show/ShowMain'
import { useShowViewActive, clearForcedView } from './components/show/view'
import { useKeepAwake } from './wakeLock'
import { frameStore, ltcTcStore } from './frameStore'
import { remoteTick } from './remoteClock'
import { PanelBoundary } from './ErrorBoundary'
import { frameKeyframes } from '../../shared/automation'
import { PPF_MIN, PPF_MAX, DEFAULT_LANE_H, DEFAULT_AUTO_H, MIN_LANE_H, MIN_AUTO_H } from './layout'
import { TOUCH } from './touch'
import { tempoOf, rulerModeOf, snapOf, gridSnapOf, formatSnapStep, type SnapGrid } from './grid'
import { sameRef, normalize, resolveRef, oscAddress, CLIP_OPACITY_PATH, type ParamInfo } from '../../shared/paramTree'

const api = (window as any).timeline
// A browser on the app's tablet server: edits the same session, but LTC, the audio track,
// recording and the engine's show/targets stay with the app on the computer
const REMOTE: boolean = !!api.__remote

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

// Mirrors the Resolume layer list into the show. Tracks whose layer is gone from the
// composition are kept (they hold cues/automation). Returns `show` unchanged when
// nothing differs, so a periodic sync does not mark the show dirty.
// Colour shown for a track: Resolume's colour tag wins while one is set; clearing the tag in
// Resolume restores the colour the app had assigned
function withTagColor<T extends { color?: string; appColor?: string }>(t: T, tag: string | undefined): T {
  if (tag) return t.color === tag ? t : { ...t, color: tag, appColor: t.appColor ?? t.color }
  if (t.appColor === undefined) return t
  const { appColor, ...rest } = t
  return { ...rest, color: appColor } as T
}

const shallowSame = (a: object, b: object) =>
  Object.keys({ ...a, ...b }).every(k => (a as any)[k] === (b as any)[k])

// Mirrors the Resolume layer list (and Arena layer groups) into the show, in Resolume's
// order with each group track placed directly before its member layers. Tracks whose layer is
// gone are kept (they hold cues/automation). Returns `show` unchanged when nothing differs, so
// the periodic sync does not mark the show dirty.
const FOLLOW_TC_KEY = 'resolume-timeline:followTc'
// Follow TC was a per-machine setting before it was per showfile: it seeds the first one
const LEGACY_FOLLOW_TC = (() => { try { return localStorage.getItem(FOLLOW_TC_KEY) === '1' } catch { return false } })()
const ARENA_REC_LATENCY_MS = 40   // Arena starts writing ~38 ms after the record command (measured, 7.24)
const isLtcSource = (src: string) => src === 'ltc' || src === 'ltc-a' || src === 'ltc-b'
const STOP_CONFIRM_MS = 2500   // SHOW mode: second Space / ■ within this stops (a finger on a tablet needs the time)
// ...but not sooner than this: the second click of a double-click is not a confirmation
// (measured 2026-12-07: a double-click on a card or GO switched timelines while a SHOW played)
const CONFIRM_MIN_MS = 400

/** LTC input a clock source listens to ('ltc' = legacy A). */
const ltcInputOf = (src: string): 'a' | 'b' | null => src === 'ltc-b' ? 'b' : src === 'ltc-a' || src === 'ltc' ? 'a' : null

/** The timeline an incoming LTC time (seconds) belongs to, among timelines on that input:
 *  each owns the range from its start TC up to the next greater start TC (like timecode shows
 *  on a lighting desk). Timelines sharing a start TC: the selected one wins. */
function ltcOwner(rundown: RundownEntry[], tcSec: number, input: 'a' | 'b', activeId: string): string | null {
  let best: string | null = null, bestStart = -1
  for (const e of rundown) {
    if (e.type !== 'show' || ltcInputOf(e.show.clock.source) !== input) continue
    const fr = e.show.frameRate
    const start = smpteToFrames(e.show.clock.offset || '00:00:00:00', fr) / fr
    if (start > tcSec + 1e-6) continue
    if (start > bestStart + 1e-6 || (Math.abs(start - bestStart) <= 1e-6 && e.id === activeId)) { best = e.id; bestStart = start }
  }
  return best
}

/** Project frame of a decoded LTC frame. It is decoded when its sync word ends, i.e. as the
 *  next frame starts (+1); 50/60 fps projects get 25/30 fps LTC (one LTC frame = 2 frames). */
const ltcToFrames = (hh: number, mm: number, ss: number, ff: number, fps: number) => {
  const per = fps > 30 ? 2 : 1
  return (hh * 3600 + mm * 60 + ss) * fps + (ff + 1) * per
}

function syncLayers(show: Show, comp: ResolumeComposition): Show {
  const layers = (comp.layers ?? []).filter(Boolean)
  const shownDecks = decksOf(comp)
  const groups = (comp.layergroups ?? []).filter(Boolean)
  const groupOf = new Map<number, number>()   // layer id → group index in comp.layergroups
  groups.forEach((g, gi) => (g.layers ?? []).forEach(l => l && groupOf.set(l.id, gi)))
  const matched = new Set<string>()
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
    const clipById = new Map((layer.clips ?? []).map((c, ci) => [c?.id, { slot: ci + 1, tag: resolumeColor(c?.colorid) }]))
    let clipsChanged = false
    const clips = existing.clips.map(c => {
      const rc = clipById.get(c.clipId)
      if (!rc) {
        // Arena gives every clip a new id when it loads the composition again: the same clip
        // (same name) still in the cue's slot of the deck shown is the cue's clip under a new id
        const deck = deckOfCue(shownDecks, c)
        const slot = layer.clips?.[c.clipIndex - 1]
        if ((deck && !deck.selected) || !slot || rv(slot.connected as any, '') === 'Empty' || rv(slot.name, '') !== c.clipName) return c
        clipsChanged = true
        return { ...c, clipId: slot.id, resolumeColor: resolumeColor(slot.colorid) }
      }
      if (rc.slot === c.clipIndex && rc.tag === c.resolumeColor) return c
      clipsChanged = true
      return { ...c, clipIndex: rc.slot, resolumeColor: rc.tag }
    })
    const next = withTagColor({ ...existing, name, resolumeLayerIndex: li + 1, groupId, clips: clipsChanged ? clips : existing.clips }, tag)
    out.push(shallowSame(existing, next) ? existing : next)
  })
  // Gone from Resolume: index 0 = offline, so the scheduler stops firing into a wrong layer/group
  const unmatched = show.tracks
    .filter(t => !matched.has(t.id) && !out.some(s => s.id === t.id))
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
type CueKey = { frame: number; value: number; ease: string; option?: string }
// Lanes bound to a cue, keyframe times relative to the cue start (frames at `fps`)
interface ClipAutoClipboard {
  fps: number; layerId: number; cueName: string
  lanes: { lane: AutomationSubTrack; keys: (Omit<CueKey, 'frame'> & { offset: number })[] }[]
}

/** Puts `keys` onto the lane of `ref` bound to `cue` (a new lane from `fresh` when the cue
 *  has none): existing keyframes inside `ranges` are replaced, the others are kept. */
function mergeCueLane(
  lt: LayerTrack, cue: ClipCue, ref: ParamRef, fresh: () => AutomationSubTrack,
  keys: CueKey[], ranges: [number, number][], fps: number,
): LayerTrack {
  const inRange = (f: number) => ranges.some(([a, b]) => f >= a && f <= b)
  const idx = lt.automations.findIndex(a => sameRef(a.ref, ref) && a.clipId === cue.id && !a.layerBound)
  const base = idx >= 0 ? lt.automations[idx] : fresh()
  const byTime = new Map<string, Keyframe>()
  for (const k of base.keyframes) if (!inRange(smpteToFrames(k.time, fps))) byTime.set(k.time, k)
  for (const k of keys) {
    const time = framesToSmpte(k.frame, fps)
    byTime.set(time, { time, value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}) })
  }
  const keyframes = [...byTime.values()].sort((a, b) => smpteToFrames(a.time, fps) - smpteToFrames(b.time, fps))
  const lane: AutomationSubTrack = { ...base, keyframes, ...(base.visible === false ? { visible: true } : {}) }
  const automations = idx >= 0 ? lt.automations.map((a, i) => (i === idx ? lane : a)) : [...lt.automations, lane]
  return { ...lt, expanded: true, automations }
}
let entryUid = 1
const newEntryId = () => `e${Date.now()}-${entryUid++}`

function makeShowEntry(show: Show, filePath: string | null = null, colorIdx = 0): ShowEntry {
  return {
    id: newEntryId(), type: 'show', show, filePath, dirty: false,
    color: ENTRY_COLORS[colorIdx % ENTRY_COLORS.length], notes: '',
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
interface RundownStep { rundown: RundownEntry[]; activeId: string; at: number; whole?: string }

/** Engine states that differ only in the frame (the frame store has that). */
const sameEngineState = (a: EngineState, b: EngineState) =>
  a.playing === b.playing && a.fps === b.fps && a.showName === b.showName && a.resolumeConnected === b.resolumeConnected
  && !!a.detached === !!b.detached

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
  const [autosaveFailed, setAutosaveFailed] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showKeys, setShowKeys] = useState(false)   // the keyboard shortcuts sheet (?)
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
  // Small portrait screen (the tablet link opened on a phone): the remote control instead of the timeline
  // SHOW mode in the Tablet style (and always on a phone): the show view instead of the editor
  const phoneRemote = useShowViewActive(showMode)
  // Tablets and phones on the LAN link stay awake while the app is open (show view on a desk)
  const awake = useKeepAwake(REMOTE)
  const activeIdRef = useRef<string>(_initActiveId)

  useEffect(() => { activeIdRef.current = activeId }, [activeId])

  // LTC decoder — global singleton
  const ltcDecoderRef = useRef(new LTCDecoder())
  const [ltcActive, setLtcActive] = useState(false)
  // LTC arrives but belongs to no / another timeline (before this one's start TC, or at or
  // after the next LTC timeline's start TC): the active timeline doesn't run
  const [ltcOutside, setLtcOutside] = useState(false)

  // Audio engine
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
  const settings: ProjectSettings = useMemo(() => showfile.settings ?? settingsFromShow(activeShowEntry?.show, LEGACY_FOLLOW_TC),
    [showfile.settings, activeShowEntry?.show])   // eslint-disable-line react-hooks/exhaustive-deps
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
    frame: 0, playing: false, fps: 25, showName: '', resolumeConnected: false,
  })
  const engineRef = useRef(engineState)
  useEffect(() => { engineRef.current = engineState }, [engineState])

  // ── setShow — updates active show entry ────────────────────────────────────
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
    syncShow(updater)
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

  // ── Autosave ───────────────────────────────────────────────────────────────

  // SHOW mode is part of the session: the lock applies on the tablets too
  const autosaveRef = useRef({ rundown, activeId, showfile, showfileDirty, showMode })
  autosaveRef.current = { rundown, activeId, showfile, showfileDirty, showMode }
  const flushAutosave = useCallback(() => {
    // Not before this window has the session: its empty start state saved now (a reload while
    // starting) would win as the newer one next time and replace the real session
    if (REMOTE || !sessionReadyRef.current) return
    setAutosaveFailed(!writeAutosave({ savedAt: Date.now(), ...autosaveRef.current }))
  }, [])
  // Debounced so dragging a keyframe does not serialize the show on every mouse move
  useEffect(() => {
    const t = setTimeout(flushAutosave, 800)
    return () => clearTimeout(t)
  }, [rundown, activeId, showfile, showfileDirty, showMode, flushAutosave])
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
    baseRef.current = rundown
    lastSyncedRef.current = state
    activeIdRef.current = state.activeId
    setRundown(state.rundown); setActiveId(state.activeId)
    setShowfile(state.showfile); setShowfileDirty(state.showfileDirty)
    setShowMode(state.showMode)
  }, [])
  fullFetchRef.current = () => { api.sessionGet().then((s: any) => { if (s?.rundown) adoptSession(s, s.rev ?? null) }, () => {}) }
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
      if (ok) { sessionRevRef.current = Math.max(r.rev, sessionRevRef.current ?? 0); baseRef.current = cur.rundown }
      else if (r?.data) { sessionRevRef.current = null; baseRef.current = null; adoptSession(r.data, r.rev) }
    } catch { lastSyncedRef.current = null /* retried with the next change */ }
    finally { pushingRef.current = false }
    // Changed while the push was on its way (not after a refusal: this UI now shows the
    // engine's session, its own state is the one that was refused)
    if (ok && !sameSynced({ ...autosaveRef.current }, lastSyncedRef.current)) pushSession()
  }, [adoptSession])
  const fetchSession = useCallback(async (startup: boolean) => {
    const s = await api.sessionGet()
    if (!s?.rundown) return
    // At startup the newer of the engine's session and this window's own autosave wins; a
    // tablet always shows the engine's
    if (!startup || REMOTE || !_restored || (s.savedAt ?? 0) > _restored.savedAt) {
      adoptSession(s, s.rev ?? null)
      // Notice only for unsaved work that autosave didn't write
      if (startup && !REMOTE) setRestoredAt(s.showfile && !s.showfile.autosave && s.showfileDirty ? s.savedAt ?? null : null)
    } else { sessionRevRef.current = s.rev ?? null; baseRef.current = s.rundown }
  }, [adoptSession])
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    // A tablet must not push its empty start state over the real session: it only becomes
    // ready after reading it (retried until the app answers)
    // The app window with its own autosave can start without the engine; one without (a first
    // start, a fresh browser) waits for it like a tablet, or its empty state would replace it
    const first = () => fetchSession(true).then(
      () => { if (live) setSessionReady(true) },
      () => { if (!live) return; if (REMOTE || !_restored) timer = setTimeout(first, 2000); else setSessionReady(true) })
    first()
    const unsub = api.onSession(({ data, from, rev, prevRev }: { data: any; from: string | null; rev: number; prevRev?: number }) => {
      if (from !== api.clientId) adoptSession(data, rev, prevRev)
    })
    const unsubRe = api.onReconnect(() => { fetchSession(false).catch(() => {}) })
    return () => { live = false; clearTimeout(timer); unsub(); unsubRe() }
  }, [adoptSession, fetchSession])
  useEffect(() => {
    if (!sessionReady) return
    const t = setTimeout(pushSession, 250)
    return () => clearTimeout(t)
  }, [sessionReady, rundown, activeId, showfile, showfileDirty, showMode, pushSession])

  // Saved-state of the showfile: key of the content last written (null = not known yet)
  const savedKeyRef = useRef<string | null>(null)
  const handleNewShowfile = useCallback(() => {
    api.stop(); audioEngineRef.current.stop()
    const entry = makeShowEntry({ ...EMPTY_SHOW, name: 'Timeline 1' }, null, 0)
    clearAutosave()
    savedKeyRef.current = ''
    setRundown([entry]); setActiveId(entry.id)
    // The rig stays the same for a new showfile on this computer
    setShowfile({ ...NEW_SHOWFILE, settings: settingsRef.current }); setShowfileDirty(true); setRestoredAt(null)
    // Fill the new empty show with the current Resolume layers
    api.getComposition().then((comp: ResolumeComposition | null) => {
      if (comp) syncShow(prev => syncLayers(prev, comp))
    })
  }, [setShow])

  const [pxPerFrame, setPxPerFrame] = useState(3)
  const [scrollFrame, setScrollFrame] = useState(0)
  const [showBrowser, setShowBrowser] = useState(true)
  // Desni panel s pregledom avtomatizacij (izmenično s CLIPS)
  const [showAutoPanel, setShowAutoPanel] = useState(false)
  // Način A: v vrstici layerja je čez clipe narisana njegova krivulja (kot v Abletonu)
  const [automationMode, setAutomationMode] = useState(false)
  const showBrowserRef = useRef(showBrowser)
  showBrowserRef.current = showBrowser
  // Selection is stored by id: clips get re-sorted when moved and tracks can be
  // re-ordered by the Resolume sync, so stored indices would point at the wrong item.
  const [selection, setSelection] = useState<{ trackId: string | null; cueId: string | null }>(
    { trackId: null, cueId: null })
  const showRef = useRef(show)
  showRef.current = show

  /** ⌘Z / ⌘⇧Z: the timeline as it was before the last edit / after the last undo. */
  /** Before a change of the rundown itself: one undo step. `whole`: an entry whose content
   *  comes back too (another timeline's ✎ edits); otherwise each timeline keeps its own edits. */
  const recordRundown = useCallback((whole?: string) => {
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
      // Each timeline still there keeps its own edits since (they are its own undo steps)
      const restored = step.rundown.map(e => {
        const now = cur.find(c => c.id === e.id)
        return now && now.type === 'show' && e.type === 'show' && e.id !== step.whole ? { ...e, show: (now as ShowEntry).show, dirty: (now as ShowEntry).dirty } : e
      })
      undoPendingRef.current = true
      setHistoryTick(n => n + 1)
      setRundown(restored)
      if (!restored.some(e => e.id === activeIdRef.current)) {
        // The timeline in front went away (its adding undone): back to the one before
        const back = restored.some(e => e.id === step.activeId) ? step.activeId : restored[0].id
        const entry = restored.find(e => e.id === back)
        activeIdRef.current = back
        api.stop(); audioEngineRef.current.stop()
        api.selectShow(withProject(entry?.type === 'show' ? (entry as ShowEntry).show : EMPTY_SHOW, settingsRef.current))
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
    // Odprte steze in zložene skupine so pogled (syncShow): undo jih pusti, kot so
    type ViewFlags = { expanded?: boolean; collapsed?: boolean }
    const view = new Map(cur.tracks.map(t => [t.id, t as Track & ViewFlags]))
    const tracks = target.show.tracks.map(t => {
      const v = view.get(t.id)
      if (!v || (t.type !== 'layer' && t.type !== 'group')) return t
      const lt = t as Track & ViewFlags
      return lt.expanded === v.expanded && lt.collapsed === v.collapsed ? t : { ...lt, expanded: v.expanded, collapsed: v.collapsed } as Track
    })
    const restored = { ...target.show, tracks, snap: cur.snap, rulerMode: cur.rulerMode, lockEnvelopes: cur.lockEnvelopes }
    const comp = compositionRef.current
    syncShow(comp ? syncLayers(restored, comp) : restored)
  }, [syncShow])   // eslint-disable-line react-hooks/exhaustive-deps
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
  const clearSelection = useCallback(() => setSelection({ trackId: null, cueId: null }), [])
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
  const viewRowHeights = useMemo(() => !focusOn ? layerRowHeights : {
    ...layerRowHeights,
    ...Object.fromEntries(show.tracks.filter(t => t.type === 'layer' && t.id !== focusId).map(t => [t.id, MIN_LANE_H])),
  }, [layerRowHeights, show.tracks, focusId, focusOn])
  // Za tipke (U, A) in pomik do steze s panela: zadnje vrednosti brez novega poslušalca
  const viewRowHeightsRef = useRef(viewRowHeights); viewRowHeightsRef.current = viewRowHeights
  const autoLaneHeightsRef = useRef(autoLaneHeights); autoLaneHeightsRef.current = autoLaneHeights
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
  const [bottomPanelHeight, setBottomPanelHeight] = useState(250)
  const [scrollY, setScrollY] = useState(0)
  const handleScrollY = useCallback((delta: number) => {
    setScrollY(prev => Math.max(0, prev + delta * 0.8))
  }, [])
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
    const f = frameStore.get(), vf = (window.innerWidth - 200 - (showBrowserRef.current ? 260 : 0)) / pxPerFrame
    setScrollFrame(prev => f >= prev && f <= prev + vf * 0.75 ? prev : Math.max(0, f - Math.floor(vf * 0.25)))
  }, [showMode])   // eslint-disable-line react-hooks/exhaustive-deps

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
          const cw = window.innerWidth - 200 - (showBrowserRef.current ? 260 : 0)
          const vf = cw / pxPerFrame
          const px = (state.frame - prev) * pxPerFrame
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

  // ── Automation targets: stable ref → live Resolume parameter id ─────────────

  // Lanes the operator took over in Resolume (lane id → their value, normalized) and the REC
  // switch: when armed, operator changes become keyframes at the playhead instead
  const [overrides, setOverrides] = useState<Record<string, number>>({})
  const [recordArmed, setRecordArmed] = useState(false)
  useEffect(() => api.onOverrides((m: Record<string, number>) => setOverrides(m)), [])
  useEffect(() => { if (!REMOTE) api.setRecordArmed(recordArmed) }, [recordArmed])
  useEffect(() => REMOTE ? undefined : api.onRecord(({ laneId, value, option }: { laneId: string; value: number; option?: string }) => {
    showRef.current.tracks.forEach((t, ti) => {
      if (t.type !== 'layer' && t.type !== 'group') return
      const ai = (t as LayerTrack | GroupTrack).automations.findIndex(a => a.id === laneId)
      if (ai >= 0) handleAddKeyframe(ti, ai, frameStore.get(), value, option)
    })
  }), [])
  const handleReenable = useCallback((ids?: string[]) => { api.reenableAutomation(ids) }, [])

  // Resolume's composition tempo (BPM link)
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
      ? `incoming LTC is outside this timeline (starts at ${show.clock.offset || '00:00:00:00'})${followTc ? '' : ' — Follow TC is off'}` : null,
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

  // The same array while the decks stay the same: a new one every composition poll (2 s)
  // repainted the whole timeline
  // Cues on an empty slot, layers / groups Arena doesn't have (stable while nothing changes)
  const missingNow = useMemo(() => missingOf(show, composition), [show, composition])
  const missingK = missingKey(missingNow)
  const missing = useMemo(() => missingNow, [missingK])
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
  }, [sessionReady, rundown, showfile.name, showfile.settings])   // eslint-disable-line react-hooks/exhaustive-deps

  const writeShowfile = useCallback(async (path: string, name: string) => {
    const { rundown: rd, activeId: aid, showfile: sf } = autosaveRef.current
    const key = showfileKey(name, rd, sf.settings)
    let r: { ok: boolean; savedAt?: number; error?: string } | null = null
    try { r = await api.showfileWrite(path, showfileData(sf, name, rd, aid, compositionNameRef.current || undefined)) } catch (e) { r = { ok: false, error: String(e) } }
    if (!r?.ok) { setShowfileError(`The showfile could not be saved: ${r?.error ?? 'unknown error'}`); return false }
    savedKeyRef.current = key
    setShowfileError(null); setShowfileSavedAt(r.savedAt ?? Date.now())
    setShowfileDirty(showfileKey(name, autosaveRef.current.rundown, autosaveRef.current.showfile.settings) !== key)
    return true
  }, [])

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
      if (r?.path) path = r.path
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
    if (key !== sentTargetsRef.current && !REMOTE) {
      sentTargetsRef.current = key
      api.setTargets(targets)
    }
  }, [show, composition, setShow, clipCacheTick])

  // The engine gets the timeline after every edit. A drag or a REC pass edits 60 times a second,
  // and each load is a full copy over IPC that the engine re-parses: at most every 50 ms (the
  // first edit at once, the last one always)
  const engineShowRef = useRef(engineShow)
  engineShowRef.current = engineShow
  const engineLoadRef = useRef<{ at: number; timer?: ReturnType<typeof setTimeout> }>({ at: 0 })
  useEffect(() => {
    if (REMOTE) return
    const l = engineLoadRef.current
    if (l.timer) return
    const wait = 50 - (performance.now() - l.at)
    const load = () => { l.timer = undefined; l.at = performance.now(); api.loadShowDirect(engineShowRef.current) }
    if (wait <= 0) load(); else l.timer = setTimeout(load, wait)
  }, [engineShow])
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
      const later = new Map<number, number[]>()   // delay (ms) → parameter ids
      const reset = (paramId: number, delay: number) => later.set(delay, [...(later.get(delay) ?? []), paramId])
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
          const paramId = paramOf(a.id)
          if (paramId === undefined || held.has(paramId) || done.has(paramId)) continue
          done.add(paramId)
          // Still showing after the switch: the new timeline's clip on this layer, or the layer it starts one on
          const showing = a.ref?.scope === 'clip' ? next?.clips.some(c => c.clipId === a.ref!.clipId && smpteToFrames(c.time, show.frameRate) === 0)
            : t.type === 'group' || !!next
          reset(paramId, showing || !blendMs ? 0 : blendMs + BLEND_SETTLE_MS)
        }
      }
      for (const [delay, ids] of later) {
        if (!delay) { api.resetParams(ids); continue }
        // After the blend: unless the timeline selected by then (the operator may have switched
        // again, even back) drives the parameter at its playhead
        setTimeout(() => {
          const keep = heldBy(showNowRef.current, frameStore.get())
          const go = ids.filter(id => !keep.has(id))
          if (go.length) api.resetParams(go)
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
      if (!held.has(paramId)) api.resetParam(paramId)
    }
  }, [show, activeId])

  // ── LTC decoder lifecycle ──────────────────────────────────────────────────

  const ltcEnabledShows = rundown.filter(
    (e): e is ShowEntry => e.type === 'show' && isLtcSource(e.show.clock.source)
  )
  const ltcShouldRun = !REMOTE && ltcEnabledShows.length > 0
  // The input decoded: the selected timeline's (else the first LTC timeline's), on the device
  // and channel the project has for it
  const ltcInput: 'a' | 'b' = ltcInputOf(show.clock.source) ?? (ltcEnabledShows[0] ? ltcInputOf(ltcEnabledShows[0].show.clock.source) ?? 'a' : 'a')
  const ltcDeviceId = (ltcInput === 'b' ? settings.ltcB : settings.ltcA).device ?? ''
  const ltcChannelIdx = (ltcInput === 'b' ? settings.ltcB : settings.ltcA).channel

  // Values the running decoder reads without restarting it (a Follow TC switch to a
  // timeline with another frame rate must not drop the signal)
  const ltcInputRef = useRef(ltcInput)
  ltcInputRef.current = ltcInput
  const fpsRef = useRef(fps)
  fpsRef.current = fps
  const freewheelRef = useRef(show.clock.freewheelFrames ?? 5)
  freewheelRef.current = show.clock.freewheelFrames ?? 5
  const ltcGenRef = useRef(0)

  useEffect(() => {
    const decoder = ltcDecoderRef.current
    const gen = ++ltcGenRef.current
    if (REMOTE) return   // the app on the computer decodes LTC
    if (!ltcShouldRun) {
      decoder.stop().then(() => { if (ltcGenRef.current === gen) { setLtcActive(false); setLtcOutside(false); api.sendLtcStop() } })
      return
    }
    // "LTC live" means frames are arriving. When they stop for longer than the freewheel
    // window, the indicator goes off and the transport stops at the last frame.
    let lostTimer: ReturnType<typeof setTimeout> | undefined
    let outsideFor: string | null = null     // active timeline we already stopped as "not here"
    let followedTo: string | null = null, followedAt = 0
    decoder.onFrame = (_abs, hh, mm, ss, ff) => {
      const pad = (n: number) => String(n).padStart(2, '0')
      const tc = `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`
      ltcTcStore.set(tc)
      api.sendLtcTc?.(tc, ltcInputRef.current)
      setLtcActive(true)
      const f = fpsRef.current
      const ltcFps = f > 30 ? f / 2 : f
      const active = activeIdRef.current
      const tcSec = hh * 3600 + mm * 60 + ss + ff / ltcFps
      const owner = ltcOwner(rundownRef.current, tcSec, ltcInputRef.current, active)
      // Arena recording armed on an LTC timeline: start the recorder just ahead of its start TC
      // (Arena needs ~40 ms), so the take begins on the timeline's first frame
      const rec = arenaRecRef.current
      const sh = showRef.current
      if (rec.armed && rec.state === 'idle' && isLtcSource(sh.clock.source) && !engineRef.current.detached) {
        const startSec = smpteToFrames(sh.clock.offset || '00:00:00:00', sh.frameRate) / sh.frameRate
        const dt = startSec - tcSec
        if (dt > 0 && dt <= 1) {
          setArenaRec({ state: 'starting' })
          setTimeout(() => { beginArenaRecordingRef.current() }, Math.max(0, dt * 1000 - ARENA_REC_LATENCY_MS))
        }
      }
      // One switch request per owner while the active id catches up (it updates a render
      // later); after that, request again (the operator may have picked another timeline)
      const now = performance.now()
      // Not while UNLINKED: the timecode that went wrong must not pick a timeline (GO does)
      if (owner && owner !== active && followTcRef.current && !engineRef.current.detached && (owner !== followedTo || now - followedAt > 1000)) {
        followedTo = owner; followedAt = now
        selectEntryRef.current(owner)
      }
      if (owner && owner === active) {
        outsideFor = null
        api.sendLtcFrame(ltcToFrames(hh, mm, ss, ff, f))
      } else if (outsideFor !== active) {
        // Not this timeline's timecode: it must not run (once per selected timeline)
        outsideFor = active
        api.sendLtcStop()
      }
      setLtcOutside(owner !== active)
      clearTimeout(lostTimer)
      const lostAfterMs = Math.max(400, (freewheelRef.current + 3) / f * 1000)
      lostTimer = setTimeout(() => { setLtcActive(false); setLtcOutside(false); api.sendLtcStop() }, lostAfterMs)
    }
    decoder.onError = (err) => console.error('[LTC]', err)
    decoder.start(ltcDeviceId || undefined, ltcChannelIdx, fpsRef.current)
    return () => {
      clearTimeout(lostTimer)
      // A newer run of this effect owns the state by the time the old decoder has stopped
      decoder.stop().then(() => { if (ltcGenRef.current === gen) { setLtcActive(false); setLtcOutside(false); api.sendLtcStop() } })
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ltcShouldRun, ltcDeviceId, ltcChannelIdx])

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

  const handlePlay = useCallback(() => {
    // UNLINKED: Play does nothing (no audio blip, no Arena recording); RELINK or GO first
    if (engineRef.current.detached) return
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
  // starts the moment Arena has created the file (~40 ms) — so the recording's first frame is
  // the timeline start. With LTC the command is sent just before the start TC instead.
  // Recording stops at the timeline end or on Stop, then the arm is released (one take).
  type ArenaRec = { armed: boolean; state: 'idle' | 'starting' | 'recording'; file: string | null; error: string | null }
  const [arenaRec, setArenaRecState] = useState<ArenaRec>({ armed: false, state: 'idle', file: null, error: null })
  const arenaRecRef = useRef(arenaRec)
  const setArenaRec = useCallback((patch: Partial<ArenaRec>) => {
    arenaRecRef.current = { ...arenaRecRef.current, ...patch }
    setArenaRecState(arenaRecRef.current)
  }, [])
  const recSeenPlayingRef = useRef(false)
  const beginArenaRecordingRef = useRef<() => Promise<boolean>>(async () => false)

  const beginArenaRecording = useCallback(async (): Promise<boolean> => {
    setArenaRec({ state: 'starting', error: null })
    recSeenPlayingRef.current = false
    const r = await api.recordStart()
    if (!r?.ok) {
      // No file within 1.5 s: don't run a take that may not be recording (or is misaligned)
      api.recordStop()
      setArenaRec({ state: 'idle', error: `Arena did not start recording (watched ${r?.dir ?? 'the recordings folder'}). Check Arena's Record panel.` })
      return false
    }
    setArenaRec({ state: 'recording', file: r.file })
    return true
  }, [setArenaRec])

  beginArenaRecordingRef.current = beginArenaRecording

  const startAlignedRecording = useCallback(async () => {
    api.stop(); audioEngineRef.current.stop()
    api.locate(0); setScrollFrame(0); autoScrollRef.current = true
    if (!(await beginArenaRecording())) return
    api.play()
    if (audioLoadedRef.current) audioEngineRef.current.play(0)
  }, [beginArenaRecording])

  const stopArenaRecording = useCallback(() => {
    if (arenaRecRef.current.state === 'idle') return
    api.recordStop()
    setArenaRec({ state: 'idle', armed: false })
  }, [setArenaRec])

  // REC ARENA button: arm / disarm, or stop a take. On a tablet or phone the app window does it
  const toggleArenaRec = useCallback(() => {
    if (REMOTE) { api.remoteCommand('arenaRec'); return }
    if (arenaRecRef.current.state !== 'idle') { stopArenaRecording(); api.stop(); audioEngineRef.current.stop(); return }
    setArenaRec({ armed: !arenaRecRef.current.armed, error: null })
  }, [stopArenaRecording, setArenaRec])
  const toggleArenaRecRef = useRef(toggleArenaRec)
  toggleArenaRecRef.current = toggleArenaRec

  // The app window reports its recording state to tablets and phones and takes their requests;
  // they show the window's state as their own
  useEffect(() => {
    if (!REMOTE) { api.arenaRecPublish?.(arenaRec); return }
  }, [arenaRec])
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
    api.stop(); autoScrollRef.current = true; audioEngineRef.current.stop()
  }, [])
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
  /** SHOW mode while playing: true the first time (armed, do nothing), true again only after
   *  the confirmation window; false = go ahead. */
  const armedAtRef = useRef(0)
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
    if (needsConfirm('stop')) return
    handleStop()
  }, [handleStop, needsConfirm])
  // The emergency switch (timecode gone wrong): UNLINK stops this timeline and lets go of Arena,
  // whose clips play on; the same button again (RELINK) puts it back on its clock (with LTC running
  // it jumps to the timecode). One press each way (user's choice 2026-12-07). GO / another
  // timeline works as usual and ends it too (engine-host setDetached).
  const requestUnlink = useCallback((on: boolean) => {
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

  const handleAddShow = useCallback(() => {
    const idx = rundown.length
    const timelines = rundown.filter(e => e.type === 'show').length
    const entry = makeShowEntry({ ...EMPTY_SHOW, name: `Timeline ${timelines + 1}` }, null, idx)
    recordRundown()
    setRundown(prev => [...prev, entry])
    setActiveId(entry.id)
    api.stop(); audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0)
  }, [rundown.length])

  // Import a timeline exported as a file: it becomes part of this showfile
  const handleImportTimeline = useCallback(async () => {
    if (REMOTE) return   // files live on the computer running the app
    const result = await api.openShowFile()
    if (!result) return
    const idx = rundown.length
    const entry = makeShowEntry(result.show, null, idx)
    recordRundown()
    setRundown(prev => [...prev, entry])
    setActiveId(entry.id)
    api.stop(); audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0)
  }, [rundown.length])

  const handleAddBreak = useCallback(() => {
    const entry = makeBreakEntry()
    recordRundown()
    setRundown(prev => [...prev, entry])
  }, [recordRundown])

  const rundownRef = useRef(rundown)
  rundownRef.current = rundown
  const handleSelectEntry = useCallback((id: string) => {
    if (id === activeId) return
    // The new timeline starts at 0, stopped. An LTC timeline runs as soon as its own
    // timecode arrives (never on the internal clock from the old timeline's position).
    // The engine loads it and locates in one step: a plain locate would still recall the old one.
    const entry = rundownRef.current.find(e => e.id === id)
    // An edit of the old timeline still waiting to go to the engine would load it back
    clearTimeout(engineLoadRef.current.timer); engineLoadRef.current.timer = undefined
    api.selectShow(withProject(entry?.type === 'show' ? (entry as ShowEntry).show : EMPTY_SHOW, settingsRef.current))
    audioEngineRef.current.stop()
    setActiveId(id)
    clearSelection(); setScrollFrame(0)
    autoScrollRef.current = true
  }, [activeId])

  // GO: step through the rundown. Ignores repeats within 300 ms so a double press
  // cannot skip an entry.
  const selectEntryRef = useRef(handleSelectEntry)
  selectEntryRef.current = handleSelectEntry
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

  const handleReconnect = useCallback(() => {
    const r = settingsRef.current.resolume
    api.connectResolume(r.host, r.oscPort, r.restPort)
  }, [])

  const handleDeleteEntry = useCallback((id: string) => {
    if (rundown.length <= 1) return  // always keep at least one
    recordRundown()   // ⌘Z brings a deleted timeline back, with everything on it
    const next = rundown.filter(e => e.id !== id)
    if (id === activeIdRef.current) {
      // The running show is going away: stop before switching to another one
      api.stop(); audioEngineRef.current.stop()
      clearSelection(); setScrollFrame(0)
      setActiveId(next[0].id)
    }
    setRundown(next)
  }, [rundown, clearSelection])

  const handleReorder = useCallback((newOrder: RundownEntry[]) => {
    recordRundown()
    setRundown(newOrder)
  }, [recordRundown])

  const handleEditEntry = useCallback((id: string, updates: Partial<Pick<BreakEntry, 'color' | 'notes' | 'label' | 'duration'>> & {
    name?: string; clock?: { source: Show['clock']['source']; offset: string; freewheelFrames: number }; frameRate?: number
    tempo?: Pick<Show, 'bpm' | 'beatsPerBar' | 'downbeat' | 'tempoResync'>   // undefined fields = none / default
  }) => {
    const edited = (show: Show): Show => {
      const renamed = updates.name !== undefined && updates.name !== show.name
      const reclocked = !!updates.clock && (updates.clock.source !== show.clock.source || updates.clock.offset !== show.clock.offset
        || updates.clock.freewheelFrames !== show.clock.freewheelFrames)
      const refps = updates.frameRate !== undefined && updates.frameRate !== show.frameRate
      const t = updates.tempo
      const retimed = !!t && (t.bpm !== show.bpm || (t.beatsPerBar ?? 4) !== (show.beatsPerBar ?? 4)
        || (t.downbeat || '00:00:00:00') !== (show.downbeat || '00:00:00:00') || (t.tempoResync ?? 'off') !== (show.tempoResync ?? 'off'))
      return renamed || reclocked || retimed || refps ? {
        ...show,
        ...(renamed ? { name: updates.name! } : {}),
        ...(refps ? { frameRate: updates.frameRate! } : {}),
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
    if (touches) recordRundown(active ? undefined : id)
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
    await api.saveShow(activeShowEntry.show)
  }, [activeShowEntry])

  const handleOpenShowfile = useCallback(async () => {
    if (REMOTE) return
    const result = await api.showfileOpen()
    if (!result) return
    if (!isShowfile(result.data)) { setShowfileError('That file is not a showfile.'); return }
    const d: ShowfileData = result.data
    const entries = d.entries.map(e => e.type === 'show' ? { ...e, filePath: null, dirty: false } : e)
    api.stop(); audioEngineRef.current.stop()
    clearSelection(); setScrollFrame(0)
    const active = entries.some(e => e.id === d.activeId) ? d.activeId : entries[0].id
    // A converted .concert.json (or a file picked in a browser) has no showfile path yet:
    // it is saved as a new showfile, the file it came from stays untouched
    // Its own settings; an older showfile's come from its timeline (and are saved with it)
    const activeShow = (entries.find(e => e.id === active && e.type === 'show') as ShowEntry | undefined)?.show
    const settings = d.settings ?? settingsFromShow(activeShow, followTcRef.current)
    savedKeyRef.current = result.path ? showfileKey(d.name, entries, d.settings) : ''
    activeIdRef.current = active
    setRundown(entries); setActiveId(active)
    setShowfile({ name: d.name, path: result.path, autosave: d.autosave !== false, settings })
    setShowfileDirty(!result.path)
    setShowfileError(null); setRestoredAt(null)
  }, [clearSelection])

  // The app menu (File, Edit): the same commands as the top bar and the keys. Edit › Undo in a
  // text field is the field's own undo; File › New / Open wait in SHOW mode, like the top bar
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
    } else if (cmd === 'save') saveRef.current()
    else if (cmd === 'saveAs') m.handleSaveShowfileAs()
    else if (cmd === 'export') m.handleExportTimeline()
    else if ((cmd === 'new' || cmd === 'open') && !showModeRef.current) {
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
    audioEngineRef.current.stop()
    loadedAudioPathRef.current = null
    setAudioLoaded(false); setWaveformInfo(null)
  }, [])

  const loadAudioIntoEngine = useCallback(async (filePath: string, data: Uint8Array, s: Show) => {
    unloadAudio()
    const gen = audioLoadGenRef.current
    const engine = audioEngineRef.current
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
    let ok = false
    try {
      ok = await engine.load(buf, s.frameRate, smpteToFrames(s.audioTrack?.startOffset ?? '00:00:00:00', s.frameRate))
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
  const applyAudioFile = useCallback(async (result: { filePath: string; data: Uint8Array } | null) => {
    if (!result) return false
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
    await applyAudioFile(await api.openAudioFile())
  }, [applyAudioFile])

  // Zvok, spuščen iz Finderja. Electron pozna pravo pot (File.path), zato se datoteka bere
  // kot ob izbiri (tudi pretvorba MP3 ipd.); brskalnik pozna samo ime in vsebino.
  const handleDropAudioFile = useCallback(async (file: File) => {
    if (REMOTE) return
    const path = (file as File & { path?: string }).path
    const result = path
      ? await api.readAudioFile(path)
      : { filePath: file.name, data: new Uint8Array(await file.arrayBuffer()) }
    await applyAudioFile(result)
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
    if (wantedAudioPath === loadedAudioPathRef.current) return
    unloadAudio()
    setAudioMissing(null)
    // A tablet doesn't play the audio track: no need to pull the whole file over Wi-Fi
    if (!wantedAudioPath || REMOTE) return
    const gen = audioLoadGenRef.current
    api.readAudioFile(wantedAudioPath).then((res: { data: Uint8Array } | null) => {
      if (gen !== audioLoadGenRef.current) return
      if (!res) { console.warn('[audio] cannot read', wantedAudioPath); setAudioMissing(wantedAudioPath); return }
      loadAudioIntoEngine(wantedAudioPath, res.data, showRef.current)
        .then(ok => { if (ok === false) setAudioMissing(wantedAudioPath); else if (ok) setAudioMissing(null) })
    })
  }, [activeId, wantedAudioPath, unloadAudio, loadAudioIntoEngine])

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
    const dev = settings.audioOut.device
    if (dev) audioEngineRef.current.setOutputDevice(dev)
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
      try { return Math.round(resolveClipDuration(await api.getClipRaw(c.layerIndex, c.clipIndex)) * fps) } catch { return 0 }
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
      tracks[trackIdx] = {
        ...lt, clips: [...lt.clips, ...cues].sort(
          (a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate)
        ),
      }
      return { ...prev, tracks }
    })
  }, [fps, setShow])

  const handleUpdateCue = useCallback((trackIdx: number, cueIdx: number, updates: Partial<ClipCue>) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      if (!lt) return prev
      const clips = [...lt.clips]
      const oldClip = clips[cueIdx]
      clips[cueIdx] = { ...oldClip, ...updates }

      let autos = lt.automations
      if (updates.time && updates.time !== oldClip.time) {
        const delta = smpteToFrames(updates.time, prev.frameRate) - smpteToFrames(oldClip.time, prev.frameRate)
        if (delta !== 0) {
          autos = lt.automations.map(auto => {
            if (auto.layerBound) return auto
            if (auto.clipId && auto.clipId !== oldClip.id) return auto
            return {
              ...auto,
              keyframes: auto.keyframes.map(kf => ({
                ...kf,
                time: framesToSmpte(Math.max(0, smpteToFrames(kf.time, prev.frameRate) + delta), prev.frameRate),
              })),
            }
          })
        }
      }

      if (updates.time) clips.sort((a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate))
      tracks[trackIdx] = { ...lt, clips, automations: autos }
      return { ...prev, tracks }
    })
  }, [setShow])

  // Deleting a clip deletes the lanes bound to it (they can't play without it)
  const handleDeleteCues = useCallback((cueIds: string[]) => {
    const gone = new Set(cueIds)
    setShow(prev => ({
      ...prev,
      tracks: prev.tracks.map(t => {
        if (t.type !== 'layer') return t
        const lt = t as LayerTrack
        if (!lt.clips.some(c => gone.has(c.id))) return t
        return {
          ...lt,
          clips: lt.clips.filter(c => !gone.has(c.id)),
          automations: lt.automations.filter(a => !(a.clipId && gone.has(a.clipId) && !a.layerBound)),
        }
      }),
    }))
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
    trackIdx: number, info: ParamInfo, binding: 'layer' | { cueId: string },
    firstKey?: { frame: number; value: number; option?: string },
  ) => {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      if (!lt || (lt.type !== 'layer' && (lt as Track).type !== 'group')) return prev
      if (lt.automations.some(a => sameRef(a.ref, info.ref))) {
        // A hidden lane comes back into view instead of being duplicated
        const automations = lt.automations.map(a => sameRef(a.ref, info.ref) && a.visible === false ? { ...a, visible: true } : a)
        tracks[trackIdx] = { ...lt, expanded: true, automations }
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
        id: `auto-${Date.now()}-${uid++}`, keyframes, enabled: true,
        color: palette[sameScope % palette.length],
        ...(binding === 'layer' ? { layerBound: true } : { clipId: binding.cueId }),
        ...laneFieldsFor(info, ownerIndex, slot),
      } as AutomationSubTrack
      tracks[trackIdx] = { ...lt, expanded: true, automations: [...lt.automations, lane] }
      return { ...prev, tracks }
    })
  }, [setShow])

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

  const clipOpacityInfo = useCallback((trackIdx: number, cueIdx: number): ParamInfo | null => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.clips?.[cueIdx]
    const json = clipJsonOf(lt, cue)
    return json && cue
      ? resolveRef(json, { scope: 'clip', clipId: cue.clipId, path: CLIP_OPACITY_PATH, label: 'Opacity' })
      : null
  }, [clipJsonOf])

  /** Why the opacity fade can't be made for a cue (menu tooltip), or null when it can. */
  const clipFadeUnavailable = useCallback((trackIdx: number, cueIdx: number): string | null => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack | undefined
    const cue = lt?.clips?.[cueIdx]
    if (!cue) return 'No clip'
    if (clipOpacityInfo(trackIdx, cueIdx)) return null
    if (clipJsonOf(lt, cue)) return 'This clip has no video opacity parameter'
    return composition
      ? 'Clip is not in the deck Resolume is showing: show its deck in Resolume once, then try again'
      : 'Resolume is offline: the clip\'s opacity parameter can\'t be read'
  }, [clipOpacityInfo, clipJsonOf, composition])

  // Fade in / out on the clip's video opacity: a clip lane bound to the cue (reused when the
  // cue already has one), keyframes inside the fade ranges replaced, others kept
  const handleClipFade = useCallback((trackIdx: number, cueIdx: number, mode: 'in' | 'out' | 'inout', seconds: number) => {
    if (showModeRef.current) return
    const info = clipOpacityInfo(trackIdx, cueIdx)
    if (!info) return
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const cue = lt?.type === 'layer' && !lt.locked ? lt.clips[cueIdx] : undefined
      if (!cue) return prev
      const fps = prev.frameRate
      const s = smpteToFrames(cue.time, fps), dur = smpteToFrames(cue.duration, fps), e = s + dur
      if (mode !== 'in' && dur <= 0) return prev  // trigger-only cue: no end to fade out to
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
        const existing = lt.automations.find(a => a.clipId === cue.id && !a.layerBound && sameRef(a.ref, info.ref))
        const hasEarlier = existing?.keyframes.some(k => { const f = smpteToFrames(k.time, fps); return f >= s && f < e - len })
        if (mode === 'out' && !hasEarlier && e - len > s) { ranges.push([s, s]); keys.push({ frame: s, value: 1, ease: 'linear' }) }
      }
      const fresh = (): AutomationSubTrack => {
        const palette = SCOPE_COLORS.clip
        const sameScope = lt.automations.filter(a => (a.ref?.scope ?? 'layer') === 'clip').length
        return {
          id: `auto-${Date.now()}-${uid++}`, keyframes: [], enabled: true,
          color: palette[sameScope % palette.length], clipId: cue.id,
          ...laneFieldsFor(info, lt.resolumeLayerIndex, cue.clipIndex),
        } as AutomationSubTrack
      }
      tracks[trackIdx] = mergeCueLane(lt, cue, info.ref, fresh, keys, ranges, fps)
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
    const lanes = lt.automations.filter(a => a.clipId === cue.id && !a.layerBound).map(lane => ({
      lane,
      keys: lane.keyframes.map(k => ({
        offset: smpteToFrames(k.time, fps) - s, value: k.value, ease: k.ease,
        ...(k.option !== undefined ? { option: k.option } : {}),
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
    const cue = lt?.type === 'layer' && !lt.locked ? lt.clips[cueIdx] : undefined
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
        const fresh = (): AutomationSubTrack => ({
          ...p.lane, ...p.fields, id: `auto-${Date.now()}-${uid++}`, keyframes: [],
          clipId: target.id, layerBound: undefined, visible: undefined, paramId: undefined,
        })
        t = mergeCueLane(t, target, p.ref, fresh, p.keys, ranges, prev.frameRate)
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
  const laneClipboardRef = useRef<{ lane: AutomationSubTrack; keys: CueKey[]; start: number | null } | null>(null)
  const [laneClipboard, setLaneClipboard] = useState<string | null>(null)

  const handleCopyLane = useCallback((trackIdx: number, autoIdx: number) => {
    const cur = showRef.current
    const t = cur.tracks[trackIdx] as LayerTrack | undefined
    const lane = t?.automations?.[autoIdx]
    if (!lane) return
    const fr = cur.frameRate
    // A lane that follows a clip keeps its timing relative to the clip
    const cue = lane.clipId && !lane.layerBound ? t!.clips?.find(c => c.id === lane.clipId) : undefined
    laneClipboardRef.current = {
      lane,
      keys: lane.keyframes.map(k => ({ frame: smpteToFrames(k.time, fr), value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}) })),
      start: cue ? smpteToFrames(cue.time, fr) : null,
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
    if (t.locked) return 'The layer is locked'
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
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  const handlePasteLaneRef = useRef<(ti: number, ci?: number) => void>(() => {})
  const handlePasteLane = useCallback((trackIdx: number, cueIdx?: number) => {
    const cb = laneClipboardRef.current
    if (showModeRef.current || !cb) return
    const cur = showRef.current
    const fr = cur.frameRate
    const t = cur.tracks[trackIdx] as LayerTrack | GroupTrack | undefined
    if (!t || (t.type !== 'layer' && t.type !== 'group') || t.locked) return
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
    const shift = cue ? smpteToFrames(cue.time, fr) - (cb.start ?? Math.min(...cb.keys.map(k => k.frame))) : 0
    const keys = cb.keys.map(k => ({ ...k, frame: k.frame + shift })).filter(k => k.frame >= 0)
    const frames = keys.map(k => k.frame)
    const ranges: [number, number][] = frames.length ? [[frames.reduce((a, b) => Math.min(a, b)), frames.reduce((a, b) => Math.max(a, b))]] : []
    const fresh = (): AutomationSubTrack => ({
      ...cb.lane, ...fields, id: `auto-${Date.now()}-${uid++}`, keyframes: [], visible: undefined, paramId: undefined,
      ...(cue ? { clipId: cue.id, layerBound: undefined } : { clipId: undefined, layerBound: true }),
    })
    setShow(prev => {
      const tracks = [...prev.tracks]
      const cur = tracks[trackIdx] as LayerTrack
      if (!cur || cur.id !== t.id) return prev
      if (cue) {
        const c = cur.clips.find(x => x.id === cue.id)
        if (!c) return prev
        tracks[trackIdx] = mergeCueLane(cur, c, fields.ref ?? target, fresh, keys, ranges, fr)
      } else {
        // Onto a layer / group: the lane fixed on the timeline with this parameter (its keys in
        // the pasted range are replaced), or a new one
        const idx = cur.automations.findIndex(a => sameRef(a.ref, fields.ref ?? target) && a.layerBound)
        const base = idx >= 0 ? cur.automations[idx] : fresh()
        const inRange = (f: number) => ranges.some(([a, b]) => f >= a && f <= b)
        const byTime = new Map<string, Keyframe>()
        for (const k of base.keyframes) if (!inRange(smpteToFrames(k.time, fr))) byTime.set(k.time, k)
        for (const k of keys) {
          const time = framesToSmpte(k.frame, fr)
          byTime.set(time, { time, value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}) })
        }
        const lane = { ...base, keyframes: [...byTime.values()].sort((a, b) => smpteToFrames(a.time, fr) - smpteToFrames(b.time, fr)), ...(base.visible === false ? { visible: true } : {}) }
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
    const items = convertItems(cb.keys.map(k => ({ offsetFrames: k.frame - at, value: k.value, ease: k.ease, ...(k.option !== undefined ? { option: k.option } : {}) })),
      cb.lane.kind ?? 'range', lane.kind ?? 'range', opts)
    handlePasteKeyframes(trackIdx, autoIdx, at, items)
  }, [laneStatus])   // eslint-disable-line react-hooks/exhaustive-deps

  // ◇/◆ in the inspector (After Effects stopwatch + Resolve keyframe button): start
  // animating with a keyframe at the playhead, or toggle the keyframe at the playhead
  const handleToggleKey = useCallback((trackIdx: number, info: ParamInfo, real: number | string | boolean, binding: 'layer' | { cueId: string }) => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const frame = frameStore.get()
    const value = normalize(info, real)
    const option = info.kind === 'choice' ? String(real) : undefined
    const autoIdx = lt?.automations.findIndex(a => sameRef(a.ref, info.ref)) ?? -1
    if (autoIdx < 0) { handleAddParam(trackIdx, info, binding, { frame, value, option }); return }
    const time = framesToSmpte(frame, showRef.current.frameRate)
    const kfIdx = lt.automations[autoIdx].keyframes.findIndex(k => k.time === time)
    if (kfIdx >= 0) handleDeleteKeyframe(trackIdx, autoIdx, kfIdx)
    else handleAddKeyframe(trackIdx, autoIdx, frame, value, option)
  }, [handleAddParam])

  // Moving the fader of an animated parameter writes a keyframe at the playhead
  const handleParamEdit = useCallback((trackIdx: number, info: ParamInfo, real: number | string | boolean) => {
    if (showModeRef.current) return
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const autoIdx = lt?.automations.findIndex(a => sameRef(a.ref, info.ref)) ?? -1
    if (autoIdx < 0) return
    handleAddKeyframe(trackIdx, autoIdx, frameStore.get(), normalize(info, real),
      info.kind === 'choice' ? String(real) : undefined)
  }, [])

  const handleRetarget = useCallback((trackIdx: number, autoIdx: number, info: ParamInfo) => {
    const lt = showRef.current.tracks[trackIdx] as LayerTrack
    const cue = info.ref.scope === 'clip' ? lt?.clips.find(c => c.clipId === info.ref.clipId) : undefined
    // Binding follows the new target: a clip parameter moves with its cue, a layer one stays put
    const binding = info.ref.scope === 'clip'
      ? { clipId: cue?.id, layerBound: false }
      : { clipId: undefined, layerBound: true }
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

  setAllExpandedRef.current = handleSetAllExpanded
  showAnimatedRef.current = handleShowAnimated

  // Pokaži stezo s panela: odpre layer, pokaže skrito stezo in se pomakne do nje
  const handleRevealLane = useCallback((ti: number, ai: number) => {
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
    selectTrack(ti)
    const targetGroup = (showRef.current.tracks[ti] as LayerTrack)?.groupId
    // Višina vsebine nad stezo, v vrstnem redu prikaza
    const tracks = showRef.current.tracks
    const collapsedGroups = new Set(tracks.filter(t => t.type === 'group' && (t as GroupTrack).collapsed).map(t => (t as GroupTrack).resolumeGroupId))
    let y = 0
    for (const i of displayOrder(tracks)) {
      const t = tracks[i] as LayerTrack
      if (t.type === 'layer' && t.groupId !== undefined && t.groupId !== targetGroup && collapsedGroups.has(t.groupId)) continue
      y += viewRowHeightsRef.current[t.id] ?? DEFAULT_LANE_H
      const lanes = (t.type === 'layer' || t.type === 'group') ? t.automations : []
      if (i === ti) { for (let k = 0; k < ai; k++) if (lanes[k].visible !== false) y += autoLaneHeightsRef.current[lanes[k].id] ?? DEFAULT_AUTO_H; break }
      if (t.expanded) for (const a of lanes) if (a.visible !== false) y += autoLaneHeightsRef.current[a.id] ?? DEFAULT_AUTO_H
    }
    setScrollY(Math.max(0, y - 80))
  }, [syncShow, selectTrack])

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

  const handleResizeAutoLane = useCallback((autoId: string, height: number) => {
    setAutoLaneHeights(prev => ({ ...prev, [autoId]: height }))
  }, [])

  const handleResizeLayer = useCallback((id: string, height: number) => {
    setLayerRowHeights(prev => ({ ...prev, [id]: height }))
  }, [])

  // Every layer row and lane taller / shorter at once (touch toolbar: no wheel, small handles)
  const handleScaleRows = useCallback((factor: number) => {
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
  }, [])

  function handleAddKeyframe(trackIdx: number, autoIdx: number, frame: number, value: number, option?: string) {
    setShow(prev => {
      const tracks = [...prev.tracks]
      const lt = tracks[trackIdx] as LayerTrack
      const autos = [...lt.automations]
      const auto = { ...autos[autoIdx] }
      const time = framesToSmpte(frame, prev.frameRate)
      const kf: Keyframe = {
        time, value, ease: (auto.kind ?? 'range') === 'range' ? 'linear' : 'hold',
        ...(option !== undefined ? { option } : {}),
      }
      // A keyframe already at this frame is replaced, not duplicated
      auto.keyframes = [...auto.keyframes.filter(k => k.time !== time), kf].sort(
        (a, b) => smpteToFrames(a.time, prev.frameRate) - smpteToFrames(b.time, prev.frameRate)
      )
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
      kfs[kfIdx] = { ...kfs[kfIdx], ...updates }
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
        return u ? { ...k, ...u.updates } : k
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

  // Paste keeps relative timing from the playhead; pasted keyframes replace ones at the same time
  const handlePasteKeyframes = useCallback((trackIdx: number, autoIdx: number, atFrame: number,
    items: { offsetFrames: number; value: number; ease: string; option?: string }[]) => {
    editLanes((lane, _ti, _ai, fr) => {
      const pasted: Keyframe[] = items.map(i => ({
        time: framesToSmpte(Math.max(0, atFrame + i.offsetFrames), fr), value: i.value, ease: i.ease,
        ...(i.option !== undefined ? { option: i.option } : {}),
      }))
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
      autos[autoIdx] = { ...autos[autoIdx], layerBound: !autos[autoIdx].layerBound }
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

  // End of the take: the timeline end, or the transport stopped (Stop, LTC gone)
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
  const detached = !!engineState.detached
  const health = {
    ...clock, detached, active: showMode || engineState.playing || detached, resolumeConnected: engineState.resolumeConnected,
    brokenLanes, missingClips: missing.clips, changedClips: missing.changed, missingTracks: missing.tracks, manual: manualLanes, arenaRec,
  }
  const alarms = alarmsOf(health)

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
      detached={detached} onUnlink={requestUnlink}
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
    <div className={`app${showMode ? ' show-mode' : ''}${recordArmed && !showMode ? ' rec-armed' : ''}`}>
      {/* A panel that fails must not take App with it (App runs LTC, GO, STOP): each in its own boundary */}
      <PanelBoundary name="Rundown" resetKey={activeId}>
      <RundownStrip
        rundown={rundown}
        activeId={activeId}
        playing={engineState.playing}
        endFrame={endFrame} fps={fps}
        showMode={showMode}
        showfileName={showfileName}
        showfilePath={showfile.path}
        showfileDirty={showfileDirty}
        autosave={showfile.autosave}
        savedAt={showfileSavedAt}
        saveError={showfileError}
        resolumeConnected={engineState.resolumeConnected}
        resolumeHost={settings.resolume.host}
        currentDeck={selectedDeck ? { index: selectedDeck.index, name: selectedDeck.name, color: selectedDeck.color, count: decks.length } : null}
        onSelect={id => { if (id !== activeId && !needsConfirm(id)) handleSelectEntry(id) }}
        confirmEntryId={entryArmed}
        onGo={confirmedGo}
        onReorder={handleReorder}
        onAddShow={handleAddShow}
        onAddBreak={handleAddBreak}
        onEdit={setEditingEntryId}
        onDelete={handleDeleteEntry}
        onNewShowfile={handleNewShowfile}
        onOpenShowfile={handleOpenShowfile}
        onSaveShowfile={handleSaveShowfile}
        onSaveShowfileAs={api.__web ? null : handleSaveShowfileAs}
        onRenameShowfile={handleRenameShowfile}
        onToggleAutosave={handleToggleAutosave}
        onImportTimeline={handleImportTimeline}
        onExportTimeline={handleExportTimeline}
        onSettings={() => setShowSettings(true)}
        onToggleShowMode={() => setShowMode(m => !m)}
        onReconnect={handleReconnect}
      />
      </PanelBoundary>

      {(restoredAt || autosaveFailed) && (
        <div className={`notice-bar ${autosaveFailed ? 'warn' : ''}`}>
          {autosaveFailed
            ? <span>Autosave failed (not enough storage). Save the timeline manually.</span>
            : <span>Restored unsaved changes from the last session ({new Date(restoredAt!).toLocaleString('en-GB')}). Autosave is off: save with ⌘S.</span>}
          {restoredAt && !autosaveFailed && (
            <button className="btn-sm" onClick={handleNewShowfile}>New showfile</button>
          )}
          <button className="btn-icon" onClick={() => { setRestoredAt(null); setAutosaveFailed(false) }}>✕</button>
        </div>
      )}


      <PanelBoundary name="Transport bar" resetKey={activeId}>
      <TransportBar
        engineState={engineState}
        show={show}
        offsetFrames={offsetFrames}
        endFrame={endFrame}
        ltcActive={ltcActive}
        ltcOutside={ltcOutside}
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
        onToggleBrowser={() => { setShowBrowser(b => !b); setShowAutoPanel(false) }}
        browserOpen={showBrowser}
        onToggleAutoPanel={() => { setShowAutoPanel(o => !o); setShowBrowser(false) }}
        autoPanelOpen={showAutoPanel && !showBrowser}
        automationMode={automationMode} onToggleAutomationMode={() => setAutomationMode(m => !m)}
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
        arenaBpm={arenaTempo ? arenaTempo.value : null}
        onToggleLinkTempo={() => setShow(prev => ({ ...prev, linkTempo: prev.linkTempo === false ? undefined : false }))}
        onPushTempo={() => { if (arenaTempo && show.bpm) api.setParamById(arenaTempo.id, show.bpm) }}
        snap={snap}
        snapAuto={formatSnapStep(gridSnapOf({ on: true, grid: 'auto' }, tempo, rulerMode, pxPerFrame, fps)!, fps)}
        onSetSnap={setSnap}
        lockEnvelopes={!!show.lockEnvelopes}
        breakInfo={activeEntry?.type === 'break' ? {
          duration: activeEntry.duration,
          next: (() => { const n = rundown[rundown.findIndex(e => e.id === activeId) + 1]; return !n ? 'nothing (end of rundown)' : n.type === 'show' ? n.show.name : n.label || 'Break' })(),
        } : null}
        onToggleLockEnvelopes={() => syncShow(prev => ({ ...prev, lockEnvelopes: prev.lockEnvelopes ? undefined : true }))}
      />
      </PanelBoundary>

      <PanelBoundary name="Health bar" resetKey={activeId}>
      <HealthBar
        {...health}
        fps={fps}
        onDismissRecError={() => setArenaRec({ error: null })}
        onReenable={ids => { if (!needsConfirm('manual')) handleReenable(ids) }}
        onReconnect={handleReconnect}
        onRelink={() => requestUnlink(false)}
      />
      </PanelBoundary>

      {/* SHOW mode (Desktop style): the show view's minimal picture instead of the lanes */}
      {showMode ? (
        <PanelBoundary name="Show picture" resetKey={activeId}>
        <ShowMain show={show} entry={activeEntry} next={rundown[rundown.findIndex(e => e.id === activeId) + 1] ?? null}
          isBreak={activeIsBreak} playing={engineState.playing} endFrame={endFrame} laneStatus={laneStatus}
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
          {/* Touch: the edit toolbar's row (TimelineCanvas renders the buttons into it) */}
          {TOUCH && <div className="touch-edit-row" id="touch-edit-slot" />}
          <OverviewBar
            tracks={show.tracks} markers={show.markers} fps={fps} decks={decks}
            endFrame={endFrame} playing={engineState.playing}
            readOnly={showMode} scrollFrame={scrollFrame} pxPerFrame={pxPerFrame}
            onScrollFrame={f => { autoScrollRef.current = false; setScrollFrame(f) }}
              onPxPerFrame={setPxPerFrame} onSeek={handleSeek}
          />
          <div className="timeline-section">
            <LaneHeaders
              tracks={viewTracks} selectedIdx={selectedTrackIdx}
              layerRowHeights={viewRowHeights} autoLaneHeights={autoLaneHeights}
              focusName={focusOn ? (show.tracks.find(t => t.id === focusId)?.name ?? null) : null}
              onExitFocus={() => setFocusId(null)}
              scrollY={scrollY}
              audioTrack={show.audioTrack}
              readOnly={showMode}
              onSelect={selectTrack}
              onToggleMute={handleToggleMute}
              onToggleLock={handleToggleLock}
              onToggleExpand={handleToggleExpand}
              onResizeLayer={handleResizeLayer}
              onResizeAutoLane={handleResizeAutoLane}
              onDeleteAutomation={handleDeleteAutomation}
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
              onSetAllExpanded={handleSetAllExpanded}
              onScrollY={handleScrollY}
              onLoadAudio={handleLoadAudioTrack}
              onUpdateAudio={handleUpdateAudioTrack}
              onDropAudio={handleDropAudioFile} onRemoveAudio={handleRemoveAudioTrack}
              audioMissing={!!audioMissing} audioLoaded={audioLoaded} audioOff={!!settings.audioOut.off}
              onAudioStartAtPlayhead={() => handleUpdateAudioTrack({ startOffset: framesToSmpte(frameStore.get(), show.frameRate) })}
              rulerMode={rulerMode} hasTempo={!!tempo}
              tempo={tempo} tempoLaneOpen={tempoLaneOpen} tempoChanges={Math.max(0, (show.tempoMap?.length ?? 1) - 1)}
              onToggleTempoLane={() => setTempoLaneOpenById(m => ({ ...m, [activeId]: !tempoLaneOpen }))}
              onSetRulerMode={m => syncShow(prev => ({ ...prev, rulerMode: m }))}
              onSetTransition={(paramId, seconds) => { api.setParamById(paramId, seconds) }}
              laneClipboard={laneClipboard} onCopyLane={handleCopyLane}
              onPasteLane={ti => handlePasteLane(ti)} pasteLaneUnavailable={pasteLaneUnavailable} onPasteCurve={handlePasteCurve}
            />
            <TimelineCanvas
              tracks={viewTracks} markers={show.markers} fps={fps} tempo={tempo} rulerMode={rulerMode} snap={snap}
              tempoPoints={tempoPoints} onSetTempoMap={handleSetTempoMap}
              onSetDownbeat={f => setShow(prev => ({ ...prev, downbeat: f > 0 ? framesToSmpte(f, prev.frameRate) : undefined }))}
              onSetMarkers={markers => setShow(prev => ({ ...prev, markers }))}
              readOnly={showMode} laneStatus={laneStatus} overrides={overrides} decks={decks} missingCues={missing.cues} tcOffset={offsetFrames}
              pxPerFrame={pxPerFrame} scrollFrame={scrollFrame}
              draggingClip={draggingClip} autoLaneHeights={autoLaneHeights}
              layerRowHeights={viewRowHeights}
              audioTrack={show.audioTrack}
              audioDuration={audioLoaded ? audioEngineRef.current.duration : 0}
              waveformInfo={waveformInfo}
              audioMissing={!!audioMissing} onDropAudio={showMode || REMOTE ? undefined : handleDropAudioFile}
              automationMode={automationMode && !showMode}
              scrollY={scrollY} onScrollY={handleScrollY} onScrollYTo={handleScrollYTo}
              onScrollFrame={setScrollFrame} onSeek={handleSeek}
              onZoom={f => setPxPerFrame(p => Math.max(PPF_MIN, Math.min(PPF_MAX, p * f)))}
              onSelectCue={selectCue}
              onDropClip={handleDropClip} placing={placing} onPlaced={() => setPlacing(null)} onUndo={undo} onScaleRows={handleScaleRows}
              onUpdateCue={handleUpdateCue}
              onEditTracks={handleEditTracks} historyTick={historyTick}
              canUndo={!!historyRef.current.get(activeId)?.past.length || !!rundownHistoryRef.current.past.length}
              canRedo={!!historyRef.current.get(activeId)?.future.length || !!rundownHistoryRef.current.future.length} lockEnvelopes={!!show.lockEnvelopes} playing={engineState.playing}
              onAddKeyframe={handleAddKeyframe}
              onUpdateKeyframe={handleUpdateKeyframe}
              onDeleteKeyframe={handleDeleteKeyframe}
              onUpdateKeyframes={handleUpdateKeyframes}
              onDeleteKeyframes={handleDeleteKeyframes}
              onClipFade={handleClipFade} onCrossfade={handleCrossfade} transitionSecs={transitionSecs} clipFadeUnavailable={clipFadeUnavailable}
              onCopyClipAutomation={handleCopyClipAutomation}
              onPasteClipAutomation={handlePasteClipAutomation}
              canPasteClipAutomation={canPasteClipAutomation}
              laneClipboard={laneClipboard} onPasteLaneOnCue={handlePasteLaneOnCue} pasteLaneUnavailable={pasteLaneUnavailable}
              onResizeAutoLane={handleResizeAutoLane}
              selectedTrackIdx={selectedTrackIdx} selectedCueIdx={selectedCueIdx}
            />
          </div>
          </div>
          </PanelBoundary>
        )}

        {showAutoPanel && !showBrowser && !activeIsBreak && !showMode && (
          <PanelBoundary name="Automation" resetKey={activeId}>
          <AutomationPanel
            tracks={show.tracks} fps={fps} endFrame={endFrame}
            laneStatus={laneStatus} overrides={overrides} readOnly={showMode}
            onReveal={handleRevealLane}
            onReenable={ids => { if (!needsConfirm('manual')) handleReenable(ids) }}
            onShowAnimated={handleShowAnimated} onCollapseAll={() => handleSetAllExpanded(false)}
            onClose={() => setShowAutoPanel(false)}
          />
          </PanelBoundary>
        )}

        {showBrowser && !activeIsBreak && (
          <PanelBoundary name="Clip browser" resetKey={activeId}>
          <ClipBrowser
            tracks={show.tracks}
            liveComposition={composition}
            onClose={() => setShowBrowser(false)}
            onDragStart={setDraggingClip}
            onDragEnd={() => setDraggingClip(null)}
            onPlace={setPlacing}
          />
          </PanelBoundary>
        )}
      </div>
      )}

      {/* The inspector edits: not in SHOW mode (the show picture gets its height) */}
      {!activeIsBreak && !showMode && (
        <PanelBoundary name="Inspector" resetKey={activeId}>
        <BottomPanel
          track={selectedTrack} cue={selectedCue} readOnly={showMode}
          group={selectedTrackRaw?.type === 'group' ? selectedTrackRaw as GroupTrack : null}
          decks={decks} cueMissing={!!selectedCue && missing.cues.has(selectedCue.id)} tcOffset={offsetFrames}
          onToggleKey={handleToggleKey} onParamEdit={handleParamEdit} onSeek={handleSeek}
          cueIdx={selectedCueIdx} trackIdx={selectedTrackIdx} fps={fps}
          height={bottomPanelHeight} onResize={setBottomPanelHeight}
          onUpdateCue={handleUpdateCue} onDeleteCue={handleDeleteCue}
          onSelectCue={selectCue}
          onClose={clearSelection}
        />
        </PanelBoundary>
      )}

      {showSettings && (
        <ClockSettingsModal
          settings={settings} showfileName={showfileName}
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
    </div>
    </MissingCues.Provider>
  )
}
