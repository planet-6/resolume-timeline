import { isMergedFollower, mergedCount, laneIndexAt, laneLeaders } from '../laneMerge'
import { laneRows } from '../laneOrder'
import { followsClips } from '../../../shared/clipLanes'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { isLocked } from '../../../shared/lock'
import type { Track, LayerTrack, GroupTrack, Show, AutomationSubTrack, Keyframe, LaneKind, ClipCue, ParamRef } from '../../../shared/show'
import type { ResolumeComposition, ResolumeLayer } from '../../../shared/resolume'
import { layerTransitionParam } from '../../../shared/resolume'
import { useDismiss, useKeepInView } from './useEscape'
import { displayOrder } from '../trackOrder'
import { LONG_PRESS_MS } from '../touch'
import { formatValue, type ParamInfo } from '../../../shared/paramTree'
import { frameKeyframes, sampleLane } from '../../../shared/automation'
import type { LaneStatusMap } from '../laneStatus'
import { DEFAULT_LANE_H, DEFAULT_AUTO_H, MIN_LANE_H, MIN_AUTO_H, FOLDED_LANE_H, EMPTY_AUTO_ROW_H } from '../layout'
import { OWNER_STYLE, laneOwner, bindingText, aLaneIndex, laneParts, laneDisplayName } from '../autoLook'
import type { LaneStatus } from '../laneStatus'
import { followsCue } from '../../../shared/clipLanes'
import { frameStore } from '../frameStore'


const STICKY_H = 24   // the sticky layer band (TimelineCanvas draws the same height)
import { smpteToFrames } from './timeUtils'
import { useFrame } from '../frameStore'
import { bpmAt, formatBpm, type Tempo } from '../grid'
import { ParamPicker, type PickBinding, type PickerClip } from './ParamPicker'

// Tablet view: the audio track and files belong to the app on the computer
const remote: boolean = !!(window as any).timeline?.__remote

interface Props {
  tracks: Track[]
  selectedIdx: number | null
  layerRowHeights: Record<string, number>
  autoLaneHeights: Record<string, number>
  onViewportH?: (h: number) => void   // višina vrstic pod ravnilom (Rows Auto, F2d)
  // Kot nad ravnilom (F2d): začetni TC, dolžina vsebine, število markerjev, + Marker (na playheadu)
  rulerStart?: string
  rulerLength?: string
  markerCount?: number
  onAddMarker?: () => void
  scrollY: number
  audioTrack?: Show['audioTrack']
  readOnly: boolean
  composition: ResolumeComposition | null
  fps: number
  laneStatus: LaneStatusMap
  overrides: Record<string, number>          // lanes the operator took over in Resolume
  onToggleGroupCollapsed: (idx: number) => void
  onReenable: (ids?: string[]) => void
  onSelect: (idx: number) => void
  // F2e: izbrana steza (rumen rob, kot njena vrstica v panelu parametrov); klik na glavo steze jo izbere
  selectedLaneId?: string | null
  onSelectLane?: (trackIdx: number, autoId: string) => void
  // Izbran clip (id cuea): glave stez, ki mu pripadajo, dobijo oznako (21. 12.)
  selectedCueId?: string | null
  onToggleExpand: (idx: number) => void
  onToggleMute: (idx: number) => void
  onToggleLock: (idx: number) => void
  onResizeLayer: (id: string, h: number) => void
  onResizeAutoLane: (id: string, h: number) => void
  onAddParam: (trackIdx: number, info: ParamInfo, binding: Exclude<PickBinding, 'group'>) => void
  onRetarget: (trackIdx: number, autoIdx: number, info: ParamInfo) => void
  onUpdateAutomation: (trackIdx: number, autoIdx: number, updates: Partial<AutomationSubTrack>) => void
  onSnapshot: (trackIdx: number, autoIdx: number) => void
  onDeleteAutomation: (trackIdx: number, autoIdx: number) => void
  onMoveLane: (trackId: string, row: string, before: string | null) => void   // vrstica pred `before`, null = na konec
  onToggleLayerBound: (trackIdx: number, autoIdx: number) => void
  onEditAutomationTarget: (trackIdx: number, autoIdx: number, newTarget: string) => void
  onScrollY: (delta: number) => void
  onLoadAudio: () => void
  onUpdateAudio: (updates: Partial<NonNullable<Show['audioTrack']>>) => void
  onDropAudio: (file: File) => void
  onRemoveAudio: () => void
  onAudioStartAtPlayhead: () => void
  audioMissing: boolean       // datoteke zvoka ni mogoče prebrati
  audioLoaded: boolean
  audioOff?: boolean          // "No output" v nastavitvah projekta: zvok je naložen, a ne zveni
  hasTempo: boolean
  // Steza tempa pod zvokom (avtomatizacija tempa)
  tempo: Tempo | null
  tempoLaneOpen: boolean
  tempoChanges: number                    // točk v mapi (brez prve)
  onToggleTempoLane: () => void
  // Right-click: copy a whole lane, paste it onto a layer / group (same parameter there) or its
  // curve onto another lane
  laneClipboard: string | null
  onCopyLane: (trackIdx: number, autoIdx: number) => void
  onPasteLane: (trackIdx: number) => void
  pasteLaneUnavailable: (trackIdx: number) => string | null   // why the copied lane can't go here
  onPasteCurve: (trackIdx: number, autoIdx: number) => void
  onSetTransition: (paramId: number, seconds: number) => void   // Resolume layer transition time
  // F3b: način A (Automation): glava layerja izbira krivuljo, ki se riše čez clipe
  automationMode?: boolean
  onChooseALane?: (trackIdx: number, laneId: string) => void
}

interface HeaderMenu { x: number; y: number; ti: number; ai?: number }

interface ResizeState { id: string; kind: 'layer' | 'auto'; startY: number; startH: number }
interface EditState { ti: number; ai: number }
interface PickerState { ti: number; ai?: number; mode: 'add' | 'retarget'; anchor: DOMRect; key: string }

const LIVE_STRIP_MIN_H = 76   // stanje v živo (clip v Areni, B, S, V) samo na visoki vrstici
const AUDIO_FILE_EXT = /\.(wav|mp3|ogg|flac|m4a|aac|aif|aiff|opus)$/i
const ONE_LINE_H = 44          // nižja vrstica: samo ena vrstica (ime, ◆n)
const MAX_CHIPS = 3
const MISMATCH_GRACE_MS = 3000   // composition poll (2 s) + slack before a clip change counts as a mismatch
const TRANSITION_PRESETS = [0, 0.25, 0.5, 1, 2, 4]

// Resolume wraps values as { value }; tolerate plain values too
const val = (p: unknown): unknown => (p && typeof p === 'object' && 'value' in (p as object) ? (p as { value: unknown }).value : p)

/** Normalized lane value at a frame (shared curves: canvas and engine use the same sampler).
 *  `inside` is false before the first / after the last keyframe. */
function valueAtFrame(keyframes: Keyframe[], frame: number, fps: number, kind: LaneKind):
  { value: number; option?: string; inside: boolean } | null {
  const kfs = frameKeyframes(keyframes, fps, t => smpteToFrames(t, fps))
  const v = sampleLane(kfs, frame, kind)
  if (!v || !kfs.length) return null
  return { ...v, inside: frame >= kfs[0].frame && frame <= kfs[kfs.length - 1].frame }
}

// A lane's value at the playhead. Its own components (value, OVR chip), so only they follow
// the playhead and not the whole header column.
interface LaneValueArgs {
  keyframes: Keyframe[]; fps: number; kind: LaneKind
  range: Parameters<typeof formatValue>[2]; suffix?: string
  hold: boolean   // the lane keeps sending outside its keyframes
  // Združena vrstica (F1): vrednost kosa pod playheadom, ne prvega kosa
  merged?: { layer: LayerTrack; ref: ParamRef }
  // F3b: parameter clipa velja samo nad kosi svojega clipa; drugje "no clip"
  parts?: { clips: ClipCue[]; lane: AutomationSubTrack }
}
/** Besedilo vrednosti steze na sličici: ena funkcija za glavo steze, izbiro načina A in njen
 *  meni (F6, N3), da nikjer ne piše 0.000, kjer glava pravi "no clip". */
function laneValueAt({ keyframes, fps, kind, range, suffix, hold, merged, parts }: LaneValueArgs, frame: number) {
  if (parts && !parts.clips.some(c => followsCue(parts.lane, c) && underCue(c, frame, fps)))
    return { text: 'no clip', releasedOutside: true, noClip: true }
  if (merged) {
    const i = laneIndexAt(merged.layer, merged.ref, frame, fps)
    if (i >= 0) keyframes = merged.layer.automations[i].keyframes
  }
  const at = valueAtFrame(keyframes, frame, fps, kind)
  return {
    text: at ? formatValue(kind, at.value, range, at.option, suffix) : '\u2014',
    releasedOutside: at != null && !at.inside && !hold,
    noClip: false,
  }
}
function useLaneValue(args: LaneValueArgs) {
  // Nova upodobitev samo, ko se spremeni to, kar piše (večina stez večino časa miruje), ne vsako sličico
  const now = () => laneValueAt(args, frameStore.get())
  useSyncExternalStore(frameStore.subscribeView, () => { const v = now(); return `${v.text}|${v.releasedOutside}|${v.noClip}` })
  return now()
}
/** Argumenti vrednosti steze v vrstici layerja / skupine (glava steze in izbira načina A). */
function laneValueArgs(lt: LayerTrack, auto: AutomationSubTrack, isGroup: boolean, status: LaneStatus | undefined, fps: number): LaneValueArgs {
  const kind: LaneKind = auto.kind ?? status?.info?.kind ?? 'range'
  const range = status?.info
    ? { min: status.info.min, max: status.info.max, options: status.info.options, multiplier: status.info.multiplier }
    : { min: auto.min, max: auto.max, options: auto.options }
  const merged = !isGroup ? mergedCount(lt, auto.id) : 1
  return { keyframes: auto.keyframes, fps, kind, range, suffix: status?.info?.suffix, hold: auto.outside === 'hold',
    ...(merged > 1 && auto.ref ? { merged: { layer: lt, ref: auto.ref } } : {}),
    ...(laneOwner(auto, isGroup) === 'clip' && followsClips(auto) ? { parts: { clips: lt.clips ?? [], lane: auto } } : {}) }
}
const underCue = (c: ClipCue, f: number, fps: number) => {
  const s = smpteToFrames(c.time, fps), d = Math.max(1, smpteToFrames(c.duration, fps))
  return f >= s && f < s + d
}
// Vrednost na playheadu v barvi lastnika (--own); siva, ko steza ne pošilja
function LaneValue({ dim, ...args }: LaneValueArgs & { dim?: boolean }) {
  const { text, releasedOutside, noClip } = useLaneValue(args)
  return (
    <span className={`ah-val mono${releasedOutside || dim ? ' outside' : ''}`}
      title={noClip ? 'No piece of this clip at the playhead: nothing to send' : releasedOutside ? 'Outside the keyframe range: lane is not sending' : 'Value at the playhead'}>{text}</span>
  )
}
// MANUAL: vrednost v glavi je vrednost iz Arene; vrednost timelinea je v namigu
function OvrTip({ ovrText, ...args }: LaneValueArgs & { ovrText: string }) {
  const { text } = useLaneValue(args)
  return (
    <span className="ah-chip manual"
      title={`Set by hand in Arena: ${ovrText}. The lane is not sending (the timeline is at ${text}). ↺ Back hands it back to the timeline.`}>MANUAL</span>
  )
}
// Vrednost izbrane krivulje načina A na playheadu (glava layerja): ista kot v glavi steze
// (F6, N3): "no clip" brez kosa pod playheadom, siva, ko ne pošilja, vrednost iz Arene pri MANUAL
function ChooserValue({ lt, lane, isGroup, status, ovr, fps }: {
  lt: LayerTrack; lane: AutomationSubTrack; isGroup: boolean; status: LaneStatus | undefined; ovr: number | undefined; fps: number
}) {
  const args = laneValueArgs(lt, lane, isGroup, status, fps)
  if (ovr != null) return <span className="ah-val mono manual" title="Arena's value (set by hand): the lane is not sending">
    {formatValue(args.kind, ovr, args.range, undefined, args.suffix)}</span>
  return <LaneValue {...args} dim={lane.enabled === false || status?.state === 'broken'} />
}

// The cue the scheduler keeps on this layer at `frame`: the last one started, while its
// duration lasts (duration 0 = trigger, active until the next cue)
function expectedCue(clips: ClipCue[], frame: number, fps: number): ClipCue | null {
  let best: ClipCue | null = null, bestF = -Infinity
  for (const c of clips) {
    const sf = smpteToFrames(c.time, fps)
    if (sf <= frame && sf >= bestF) { best = c; bestF = sf }
  }
  if (!best) return null
  const dur = smpteToFrames(best.duration, fps)
  return dur === 0 || frame < bestF + dur ? best : null
}


const EyeOff = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
    <circle cx="8" cy="8" r="2" />
    <path d="M2.5 13.5l11-11" />
  </svg>
)

function splitLabel(auto: AutomationSubTrack): { owner: string; param: string } {
  const label = auto.ref?.label ?? auto.name
  const at = label.indexOf(' › ')
  const sub = at >= 0 ? label.slice(0, at) : ''
  const param = at >= 0 ? label.slice(at + 3) : label
  if (!auto.ref) return { owner: sub, param }
  if (auto.ref.scope === 'clip') return { owner: sub ? `Clip · ${sub}` : 'Clip', param }
  if (auto.ref.scope === 'group') return { owner: sub ? `Group · ${sub}` : 'Group', param }
  // A layer's own parameter (Opacity, Master, Bypass) needs no owner: the lane is under its layer
  return { owner: sub, param }
}

export function LaneHeaders({
  tracks, selectedIdx, selectedLaneId, onSelectLane, selectedCueId, layerRowHeights, autoLaneHeights, scrollY, audioTrack, readOnly, onViewportH,
  rulerStart, rulerLength, markerCount = 0, onAddMarker,
  composition, fps, laneStatus, overrides, onReenable, onToggleGroupCollapsed,
  onSelect, onToggleExpand, onToggleMute, onToggleLock, onResizeLayer, onResizeAutoLane,
  onAddParam, onRetarget, onUpdateAutomation, onSnapshot,
  onDeleteAutomation, onMoveLane, onToggleLayerBound, onEditAutomationTarget, onScrollY,
  onLoadAudio, onUpdateAudio, onDropAudio, onRemoveAudio, onAudioStartAtPlayhead, audioMissing, audioLoaded, audioOff, hasTempo, tempo, tempoLaneOpen, tempoChanges, onToggleTempoLane,
  laneClipboard, onCopyLane, onPasteLane, pasteLaneUnavailable, onPasteCurve, onSetTransition,
  automationMode = false, onChooseALane,
}: Props) {
  const [resizing, setResizing] = useState<ResizeState | null>(null)
  const [editing, setEditing] = useState<EditState | null>(null)
  const [editValue, setEditValue] = useState('')
  // Delete automation… v meniju glave steze: prvi klik nastavi, drugi izbriše (F3b)
  const [deleteArmed, setDeleteArmed] = useState(false)
  // Izbira krivulje načina A (glava layerja / skupine, F3b)
  const [chooser, setChooser] = useState<{ ti: number; x: number; y: number; ay: number } | null>(null)
  const chooserRef = useRef<HTMLDivElement>(null)
  const closeChooser = useCallback(() => setChooser(null), [])
  useDismiss(!!chooser, chooserRef, closeChooser)
  useEffect(() => { setChooser(null) }, [scrollY, automationMode])
  const [picker, setPicker] = useState<PickerState | null>(null)
  const [menu, setMenu] = useState<HeaderMenu | null>(null)
  // Layer transition popover, and values just set (shown until a poll reports them)
  const [trPop, setTrPop] = useState<{ x: number; y: number; ay: number; paramId: number; value: number } | null>(null)
  const [trPending, setTrPending] = useState<Record<number, { value: number; at: number }>>({})
  // Meniji se zaprejo kot vsi drugi (useDismiss): pritisk zunaj jih samo zapre in ne sproži
  // ničesar pod sabo
  const trPopRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const closeTrPop = useCallback(() => setTrPop(null), [])
  const closeMenu = useCallback(() => setMenu(null), [])
  // Meni zvoka (⋯) in spust datoteke na glavo zvoka
  const [audioMenu, setAudioMenu] = useState<{ x: number; y: number; ay: number } | null>(null)
  const audioMenuRef = useRef<HTMLDivElement>(null)
  const audioDropRef = useRef<HTMLDivElement>(null)
  const closeAudioMenu = useCallback(() => setAudioMenu(null), [])
  useDismiss(!!audioMenu, audioMenuRef, closeAudioMenu)
  const [audioDropHover, setAudioDropHover] = useState(false)
  const canDropAudio = !readOnly && !remote
  useDismiss(!!trPop, trPopRef, closeTrPop)
  useDismiss(!!menu, menuRef, closeMenu)
  useEffect(() => { setTrPop(null) }, [scrollY])
  useEffect(() => { setMenu(null) }, [scrollY])
  // Meniji ostanejo v oknu (F6, N4): spodaj ni prostora, gredo nad sidro
  useKeepInView(!!menu, menuRef, menu?.x ?? 0, menu?.y ?? 0)
  useKeepInView(!!trPop, trPopRef, trPop?.x ?? 0, trPop?.y ?? 0, trPop?.ay)
  useKeepInView(!!audioMenu, audioDropRef, audioMenu?.x ?? 0, audioMenu?.y ?? 0, audioMenu?.ay)
  useKeepInView(!!chooser, chooserRef, chooser?.x ?? 0, chooser?.y ?? 0, chooser?.ay)
  const openMenu = (e: React.MouseEvent, ti: number, ai?: number) => openMenuAt(e, e.clientX, e.clientY, ti, ai)
  const openMenuAt = (e: React.MouseEvent, x: number, y: number, ti: number, ai?: number) => {
    e.preventDefault(); e.stopPropagation()
    setDeleteArmed(false)
    if (!readOnly) setMenu({ x, y, ti, ai })
  }
  const closePicker = useCallback(() => setPicker(null), [])

  useEffect(() => {
    if (!resizing) return
    const onMove = (e: PointerEvent) => {
      const delta = e.clientY - resizing.startY
      if (resizing.kind === 'layer') onResizeLayer(resizing.id, Math.max(MIN_LANE_H, resizing.startH + delta))
      else onResizeAutoLane(resizing.id, Math.max(MIN_AUTO_H, resizing.startH + delta))
    }
    const onUp = () => setResizing(null)
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
    return () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
    }
  }, [resizing, onResizeLayer, onResizeAutoLane])

  // Vrstica steze gor / dol znotraj svojega layerja: z miško za ime, s prstom za ročaj levo (drugje prst
  // pomika stolpec). Črta kaže, kam pade; Esc prekliče, ob robu stolpca se pogled pomika.
  const [laneDrag, setLaneDrag] = useState<{ track: string; row: string; startY: number; pointer: number } | null>(null)
  const [dropAt, setDropAt] = useState<{ row: string; after: boolean } | null>(null)
  const startLaneDrag = (e: React.PointerEvent, track: string, row: string) => {
    const el = e.target as HTMLElement, grip = !!el.closest('.ah-grip')
    if (e.button !== 0 || laneDrag || (e.pointerType !== 'mouse' && !grip) || (!grip && el.closest('button, input, .auto-osc, .lane-resize-handle'))) return
    if (grip) { e.stopPropagation(); e.preventDefault() }
    // Odprto polje (OSC pot) se zapiše zdaj, v svojo stezo: ročaj mu fokusa ne vzame, po premiku pa bi mesto pripadalo drugi
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    setLaneDrag({ track, row, startY: e.clientY, pointer: e.pointerId })
  }
  const laneDragCb = useRef({ onMoveLane, onScrollY }); laneDragCb.current = { onMoveLane, onScrollY }
  useEffect(() => {
    if (!laneDrag) return
    const { track, row, pointer } = laneDrag
    let y = laneDrag.startY, moved = false, before: string | null | undefined
    const place = () => {
      const rows = [...(innerRef.current?.querySelectorAll<HTMLElement>('.ah-row[data-lane]') ?? [])].filter(r => r.dataset.track === track)
      const ids = rows.map(r => r.dataset.lane!), at = ids.indexOf(row)
      if (at < 0) { before = undefined; setDropAt(null); return }
      const hit = rows.findIndex(r => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2 })
      const to = hit < 0 ? ids.length : hit
      if (to === at || to === at + 1) { before = undefined; setDropAt(null); return }   // na svojem mestu
      before = ids[to] ?? null
      const line = to < ids.length ? { row: ids[to], after: false } : { row: ids[ids.length - 1], after: true }
      setDropAt(d => d?.row === line.row && d.after === line.after ? d : line)
    }
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return   // drug prst
      y = e.clientY
      if (!moved && Math.abs(y - laneDrag.startY) < 5) return
      if (!moved) { moved = true; document.body.classList.add('lane-dragging') }
      place()
    }
    const end = () => setLaneDrag(null)
    const noClick = (e: MouseEvent) => { e.stopPropagation(); e.preventDefault() }
    const onCancel = (e: PointerEvent) => { if (e.pointerId === pointer) end() }
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return
      if (moved) {
        // Klik po spustu ne sme izbrati vrstice pod kazalcem
        window.addEventListener('click', noClick, { capture: true, once: true })
        window.setTimeout(() => window.removeEventListener('click', noClick, true), 0)
        if (before !== undefined) laneDragCb.current.onMoveLane(track, row, before)
      }
      end()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end() } }
    const timer = window.setInterval(() => {
      const v = moved ? viewportRef.current?.getBoundingClientRect() : undefined
      if (!v) return
      if (y < v.top + 24) laneDragCb.current.onScrollY(-10)
      else if (y > v.bottom - 24) laneDragCb.current.onScrollY(10)
      place()
    }, 30)
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', end)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.clearInterval(timer)
      document.body.classList.remove('lane-dragging')
      setDropAt(null)
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', end)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [laneDrag])

  // The picker is anchored to a screen rect; scrolling the lanes would leave it floating
  useEffect(() => { setPicker(null) }, [scrollY])
  useEffect(() => { if (readOnly) setPicker(null) }, [readOnly])

  // Escape unmounts the input, which fires blur → commitEdit; this flag turns that commit off
  const cancelEditRef = useRef(false)
  const commitEdit = () => {
    if (cancelEditRef.current) { cancelEditRef.current = false; return }
    if (!editing) return
    onEditAutomationTarget(editing.ti, editing.ai, editValue.trim())
    setEditing(null)
  }

  // Native non-passive listener: React's wheel handler is passive and cannot preventDefault
  const viewportRef = useRef<HTMLDivElement>(null)
  // Sticky layer: while a layer's lanes fill the top of the view and its own row has scrolled
  // away, a band names it (TimelineCanvas draws the same band over the lanes)
  // Vrstni red kot v Areni (najvišji layer zgoraj); enak kot na platnu
  const order = useMemo(() => displayOrder(tracks), [tracks])
  const innerRef = useRef<HTMLDivElement>(null)
  const [sticky, setSticky] = useState<number | null>(null)
  useLayoutEffect(() => {
    const inner = innerRef.current
    if (!inner) return
    const top0 = inner.getBoundingClientRect().top
    let found: number | null = null
    for (const el of inner.querySelectorAll<HTMLElement>('.layer-block[data-ti]')) {
      if (!el.querySelector('.auto-block')) continue
      const r = el.getBoundingClientRect(), top = r.top - top0
      if (top < scrollY && top + r.height > scrollY + STICKY_H + 8) { found = Number(el.dataset.ti); break }
    }
    setSticky(found)
  }, [scrollY, tracks, layerRowHeights, autoLaneHeights])
  // Višina vrstic (Rows Auto): ob vsaki spremembi velikosti (okno, pregled, steza tempa, UI size)
  const viewportHRef = useRef(onViewportH); viewportHRef.current = onViewportH
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const ro = new ResizeObserver(() => viewportHRef.current?.(el.clientHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const fn = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); onScrollY(e.deltaY) }
    }
    el.addEventListener('wheel', fn, { passive: false })
    return () => el.removeEventListener('wheel', fn)
  }, [onScrollY])

  // Touch: one finger drags the header column up and down (a tap still hits its buttons), and a
  // long press on a header opens its menu, like a right-click
  const panRef = useRef<{ id: number; y: number; moved: boolean; timer: number | null } | null>(null)
  const onTouchDown = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch' || panRef.current) return
    const target = e.target as HTMLElement
    const timer = window.setTimeout(() => {
      const p = panRef.current
      if (!p || p.moved) return
      p.timer = null
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY }))
    }, LONG_PRESS_MS)
    panRef.current = { id: e.pointerId, y: e.clientY, moved: false, timer }
  }
  const onTouchMove = (e: React.PointerEvent) => {
    const p = panRef.current
    if (!p || p.id !== e.pointerId) return
    const dy = e.clientY - p.y
    if (!p.moved && Math.abs(dy) < 10) return
    if (!p.moved) { p.moved = true; if (p.timer) { clearTimeout(p.timer); p.timer = null } }
    p.y = e.clientY
    onScrollY(-dy)
  }
  const onTouchUp = (e: React.PointerEvent) => {
    const p = panRef.current
    if (!p || p.id !== e.pointerId) return
    if (p.timer) clearTimeout(p.timer)
    panRef.current = null
  }

  const audioColor = audioTrack?.color ?? 'var(--live-fill)'
  const layerOf = (lt: LayerTrack): ResolumeLayer | null =>
    composition?.layers?.find(l => l.id === lt.resolumeLayerId) ?? null

  const openPicker = (e: React.MouseEvent, p: Omit<PickerState, 'anchor'>, anchor?: DOMRect) => {
    e.stopPropagation()
    if (readOnly) return
    if (picker?.key === p.key) { setPicker(null); return }
    setPicker({ ...p, anchor: anchor ?? (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  // ── Picker data for the open picker ──
  let pickerEl: React.ReactNode = null
  const pt = picker ? tracks[picker.ti] : null
  if (picker && pt && (pt.type === 'layer' || pt.type === 'group')) {
    const isGroup = pt.type === 'group'
    const lt = (isGroup ? { ...pt, clips: [] } : pt) as LayerTrack
    const layerJson: any = isGroup
      ? (composition?.layergroups?.find(g => g?.id === (pt as GroupTrack).resolumeGroupId) ?? null)
      : layerOf(lt)
    const seen = new Set<string>()
    const clips: PickerClip[] = []
    for (const cue of [...lt.clips].sort((a, b) => smpteToFrames(a.time, fps) - smpteToFrames(b.time, fps))) {
      if (seen.has(cue.id)) continue
      seen.add(cue.id)
      const json = layerJson?.clips?.find((c: any) => c.id === cue.clipId) ?? null
      clips.push({ cueId: cue.id, clipId: cue.clipId, name: cue.clipName, json })
    }
    const ai = picker.ai
    // F3b: parametri skupine layerja v istem izbirniku (gredo na vrstico skupine)
    const gti = !isGroup && lt.groupId !== undefined ? tracks.findIndex(t => t.type === 'group' && (t as GroupTrack).resolumeGroupId === lt.groupId) : -1
    const gt = gti >= 0 ? tracks[gti] as GroupTrack : null
    const groupJson = gt ? (composition?.layergroups?.find(g => g?.id === gt.resolumeGroupId) ?? null) : null
    pickerEl = (
      <ParamPicker
        key={picker.key}
        anchor={picker.anchor} layerJson={layerJson} clips={clips} scope={isGroup ? 'group' : 'layer'}
        automated={lt.automations.flatMap(a => (a.ref ? [a.ref] : []))}
        groupJson={groupJson} groupName={gt?.name} groupAutomated={gt?.automations.flatMap(a => (a.ref ? [a.ref] : []))}
        layerName={lt.name}
        mode={picker.mode}
        title={picker.mode === 'retarget' && ai != null ? `Change parameter: ${lt.automations[ai]?.ref?.label ?? lt.automations[ai]?.name ?? ''}` : undefined}
        onPick={(info, binding) => {
          if (picker.mode === 'add') {
            if (binding === 'group') { if (gti >= 0) onAddParam(gti, info, 'layer') }
            else onAddParam(picker.ti, info, binding)
          }
          else if (ai != null) onRetarget(picker.ti, ai, info)
        }}
        onClose={closePicker}
      />
    )
  }

  // Automation lanes under a layer or a group track (same rows for both). F3b (V3): vrstica 1 ime
  // parametra + vrednost na playheadu v barvi lastnika; vrstica 2 značka CLIP / LAYER / GROUP,
  // vezava ("3 parts", "⛓ 3 parts", "fixed"), OFF / MANUAL (+ ↺ Back) in orodja ob lebdenju.
  const renderAutoLanes = (lt: LayerTrack, i: number, parentColor: string) => {
    const isGroup = (lt as Track).type === 'group'
    if (!lt.expanded) return null
    const shown = lt.automations.some(a => a.visible !== false)
    if (!shown) return (
      // Odprt layer brez stez: ena prazna vrstica z dodajanjem parametra (F3b)
      <div className="auto-block" style={{ ['--parent-color' as any]: parentColor }}>
        <div className="lane-row auto-row ah-empty" style={{ height: EMPTY_AUTO_ROW_H }}>
          {!readOnly ? (
            <button className={`ah-add ${picker?.key === `add:${lt.id}` ? 'open' : ''}`}
              title={isGroup ? 'Add automation for a group parameter' : 'Add automation for a parameter of this layer or its clips'}
              onClick={e => openPicker(e, { ti: i, mode: 'add', key: `add:${lt.id}` })}>+ Add parameter…</button>
          ) : <span className="ah-meta">No automation</span>}
          {lt.automations.length > 0 && <span className="ah-meta">{lt.automations.length} hidden</span>}
        </div>
      </div>
    )
    // Izbran clip na tem layerju: njegove steze (parameter clipa, ⛓ layer) so označene
    const locked = isLocked(lt, tracks)
    const canMove = !readOnly && !locked && laneRows(lt).length > 1
    const selCue = !isGroup && selectedCueId ? lt.clips?.find(c => c.id === selectedCueId) : undefined
    return (
    <div className="auto-block" style={{ ['--parent-color' as any]: parentColor }}>
    {lt.automations.map((lead, li) => {
                  if (lead.visible === false) return null
                  // Združena steza clipa (F8): je v vrstici prve steze istega parametra, glave nima
                  if (!isGroup && isMergedFollower(lt, lead.id)) return null
                  const merged = !isGroup ? mergedCount(lt, lead.id) : 1
                  // Združena vrstica z izbranim clipom: glava kaže njegovo stezo (vrednost, stanje, klik,
                  // meni), ne vodje (diagnoza 21. 12., vzrok 7). Višina in ključ ostaneta vodjeva.
                  const mi = merged > 1 && selCue
                    ? lt.automations.findIndex(a => a.visible !== false && laneLeaders(lt).get(a.id) === lead.id && followsCue(a, selCue))
                    : -1
                  const auto = mi >= 0 ? lt.automations[mi] : lead
                  const ai = mi >= 0 ? mi : li
                  const rowSelected = auto.id === selectedLaneId || (merged > 1 && !!selectedLaneId && laneLeaders(lt).get(selectedLaneId) === lead.id)
                  const autoH = autoLaneHeights[lead.id] ?? DEFAULT_AUTO_H
                  const isEditingThis = editing?.ti === i && editing?.ai === ai
                  const status = laneStatus[auto.id]
                  const broken = status?.state === 'broken'
                  const legacy = status?.state === 'legacy' || !auto.ref
                  const enabled = auto.enabled !== false
                  const owner = laneOwner(auto, isGroup)
                  const st = OWNER_STYLE[owner]
                  const valueArgs = laneValueArgs(lt as LayerTrack, auto, isGroup, status, fps)
                  const { kind, range } = valueArgs
                  // Taken over live: the value shown is the one the operator set in Resolume
                  const ovr = overrides[auto.id]
                  const ovrText = ovr != null ? formatValue(kind, ovr, range, undefined, status?.info?.suffix) : null
                  const name = laneDisplayName(auto, owner)
                  const canBind = !isGroup && (lt.clips?.length ?? 0) > 0
                  const binding = merged > 1 ? `${merged} clips` : bindingText(isGroup ? null : lt, auto, isGroup)
                  const dimVal = !enabled || broken || ovrText != null
                  const labelTip = [
                    auto.ref?.label ?? auto.name,
                    broken ? `✕ ${status?.reason ?? 'target no longer exists in Resolume'}` : null,
                    status?.state === 'offline' ? 'Resolume not connected' : null,
                    status?.state === 'elsewhere' ? status.reason : null,
                    !enabled ? 'Off: not sending' : null,
                    auto.target ? `OSC: ${auto.target}` : null,
                    readOnly ? null : 'Right-click: change parameter, copy, paste, hide, delete',
                  ].filter(Boolean).join('\n')
                  return (
                    <div key={lead.id}
                      className={`lane-row auto-row ah-row ${broken ? 'broken' : ''} ${enabled ? '' : 'disabled'} ${autoH < 52 ? 'short' : ''}${rowSelected ? ' lane-selected' : ''}${selCue && followsCue(auto, selCue) ? ' lane-of-clip' : ''}${laneDrag?.row === lead.id && dropAt ? ' lane-moving' : ''}${dropAt?.row === lead.id ? dropAt.after ? ' drop-after' : ' drop-before' : ''}`}
                      data-lane={lead.id} data-track={lt.id}
                      onPointerDown={canMove ? e => startLaneDrag(e, lt.id, lead.id) : undefined}
                      style={{ height: autoH, ['--own' as any]: st.color }}
                      onClick={() => onSelectLane?.(i, auto.id)}
                      onContextMenu={e => openMenu(e, i, ai)}>
                      {canMove && <span className="ah-grip" title="Drag: move this lane up or down" aria-hidden />}
                      <div className="lane-body ah-body">
                        {isEditingThis ? (
                          <input
                            className="lane-path-edit mono"
                            value={editValue}
                            onChange={e => setEditValue(e.target.value)}
                            onBlur={commitEdit}
                            onKeyDown={e => {
                              if (e.key === 'Enter') commitEdit()
                              if (e.key === 'Escape') { cancelEditRef.current = true; setEditing(null) }
                              e.stopPropagation()
                            }}
                            onClick={e => e.stopPropagation()}
                            autoFocus
                          />
                        ) : (
                          <div className="ah-l1">
                            <span className="ah-name" title={labelTip}>{broken && <span className="auto-broken">✕ </span>}{name}</span>
                            {legacy && (
                              <span
                                className={`auto-osc ${!auto.ref && !readOnly ? 'editable' : ''}`}
                                title={`legacy lane without a stable target\n${auto.target}${!auto.ref && !readOnly ? '\n\nClick: edit OSC path' : ''}`}
                                onClick={e => {
                                  if (auto.ref || readOnly) return
                                  e.stopPropagation()
                                  cancelEditRef.current = false
                                  setEditing({ ti: i, ai })
                                  setEditValue(auto.target)
                                }}
                              >OSC</span>
                            )}
                            {ovrText != null
                              ? <span className="ah-val mono manual" title="Arena's value (set by hand): the lane is not sending">{ovrText}</span>
                              : <LaneValue {...valueArgs} dim={dimVal} />}
                          </div>
                        )}
                        <div className="ah-l2">
                          <span className="ah-badge" title={owner === 'clip' ? 'Clip parameter' : owner === 'group' ? 'Group parameter' : 'Layer parameter'}>{st.word}</span>
                          {canBind && merged <= 1 ? (
                            <button className="ah-bind" disabled={readOnly || locked}
                              title={followsClips(auto)
                                ? 'Follows its clips: the keys under a clip move, copy and delete with it, whatever LOCK says. Click: fix it on the timeline.'
                                : 'Fixed on the timeline: stays put when clips move (with LOCK off it moves with the clips under it). Click: follow the clips.'}
                              onClick={e => { e.stopPropagation(); onToggleLayerBound(i, ai) }}
                            >{binding}</button>
                          ) : (
                            <span className="ah-meta" title={merged > 1 ? `${merged} clips: each part of the lane belongs to the clip above it` : undefined}>{binding}</span>
                          )}
                          {!enabled && <span className="ah-chip off" title="Off: this lane sends nothing">OFF</span>}
                          {ovrText != null && (
                            <OvrTip {...valueArgs} ovrText={ovrText} />
                          )}
                          <span className="auto-spacer" />
                          <span className="hover-tools">
                            <button
                              className={`lane-tool ${enabled ? '' : 'on-off'}`}
                              title={enabled ? 'On: sending. Click to turn this lane off (keeps its keyframes).' : 'Off: not sending. Click to turn it on.'}
                              disabled={readOnly || locked}
                              onClick={e => { e.stopPropagation(); onUpdateAutomation(i, ai, { enabled: !enabled }) }}
                            >⏻</button>
                            <button
                              className="lane-tool auto-snap"
                              title="Write Arena's current value as a keyframe at the playhead"
                              disabled={readOnly || locked || status?.state !== 'ok'}
                              onClick={e => { e.stopPropagation(); onSnapshot(i, ai) }}
                            >◉</button>
                            <button
                              className="lane-tool auto-hide"
                              title="Hide this lane (it keeps playing). ▸ n lanes / the eye chip shows it again."
                              onClick={e => { e.stopPropagation(); onUpdateAutomation(i, ai, { visible: false }) }}
                            >-</button>
                            {!readOnly && (
                              <button className="lane-tool" title="More: change parameter, copy, paste, hide, delete"
                                onClick={e => { const r = e.currentTarget.getBoundingClientRect(); openMenuAt(e, r.left, r.bottom + 2, i, ai) }}>⋯</button>
                            )}
                          </span>
                          {/* ↺ Back je zadnji: orodja ob lebdenju se pojavijo levo od njega, gumb ostane pod kazalcem */}
                          {ovrText != null && !readOnly && (
                            <button className="ah-back" tabIndex={-1} onMouseDown={e => e.preventDefault()}
                              title="Hand this parameter back to the timeline"
                              onClick={e => { e.stopPropagation(); onReenable([auto.id]) }}>↺ Back</button>
                          )}
                        </div>
                      </div>
                      {!readOnly && <ResizeHandle onStart={y => setResizing({ id: lead.id, kind: 'auto', startY: y, startH: autoH })} />}
                    </div>
                  )
                })}
    </div>
    )
  }

  // Vrstica 2 glave layerja / skupine (F3b): "▸ 3 lanes" (odpre / zapre steze), skrite steze, "+".
  // V načinu A namesto tega izbira krivulje "◆ Opacity ▾ 0.75", ki se riše čez clipe.
  const laneLine = (lt: LayerTrack, i: number, extra?: string) => {
    const lanes = lt.automations
    const n = lanes.filter(a => a.visible !== false).length
    const addKey = `add:${lt.id}`
    if (automationMode) {
      const ai = aLaneIndex(lt)
      const a = ai >= 0 ? lanes[ai] : undefined
      const owner = a ? laneOwner(a, (lt as Track).type === 'group') : 'layer'
      return (
        <div className="ah-layer-l2" onClick={e => e.stopPropagation()} style={a ? { ['--own' as any]: OWNER_STYLE[owner].color } : undefined}>
          <button className="lane-expand" title={`${lt.expanded ? 'Hide' : 'Show'} automation lanes`}
            aria-expanded={lt.expanded} onClick={() => onToggleExpand(i)}>{lt.expanded ? '▾' : '▸'}</button>
          <button className={`ah-chooser${chooser?.ti === i ? ' open' : ''}${a ? '' : ' none'}`}
            style={a ? { ['--own' as any]: OWNER_STYLE[owner].color } : undefined}
            title="Automation mode: the curve drawn over this row's clips (click to choose another)"
            onClick={e => {
              const r = e.currentTarget.getBoundingClientRect()
              setChooser(c => c?.ti === i ? null : { ti: i, x: r.left, y: r.bottom + 2, ay: r.top })
            }}>
            <span className="ah-chooser-glyph">{a ? '◆' : '◇'}</span>
            <span className="ah-chooser-name">{a ? laneDisplayName(a, owner) : 'Choose parameter'}</span>
            <span className="ah-chooser-caret">▾</span>
          </button>
          {a && <ChooserValue lt={lt} lane={a} isGroup={(lt as Track).type === 'group'} status={laneStatus[a.id]} ovr={overrides[a.id]} fps={fps} />}
          {extra && <span className="ah-meta">{extra}</span>}
        </div>
      )
    }
    return (
      <div className="ah-layer-l2" onClick={e => e.stopPropagation()}>
        <button className="ah-lanes" aria-expanded={lt.expanded}
          title={n ? `${lt.expanded ? 'Hide' : 'Show'} automation lanes (${n})` : lt.expanded ? 'Close the automation row' : 'Open an automation row: add a parameter there'}
          onClick={() => onToggleExpand(i)}>
          <span className="ah-tri">{lt.expanded ? '▾' : '▸'}</span>
          {n ? `${n} ${n === 1 ? 'lane' : 'lanes'}` : lanes.length ? 'lanes' : '+ Automation'}
        </button>
        {extra && <span className="ah-meta">{extra}</span>}
        {hiddenChip(lt, i)}
        {!readOnly && (
          <button className={`ah-plus ${picker?.key === addKey ? 'open' : ''}`} aria-label="Add automation"
            title="Add automation for a parameter"
            onClick={e => openPicker(e, { ti: i, mode: 'add', key: addKey })}>+</button>
        )}
      </div>
    )
  }

  // Eye + n: lanes hidden from the view; click shows them all again
  // The layer's transition time in Resolume (clip changes on it blend over it); click to set.
  // A value just set shows at once, until the next composition poll reports it.
  const transitionChip = (lt: LayerTrack) => {
    const tr = layerTransitionParam(layerOf(lt))
    if (!tr) return null
    const pend = trPending[tr.paramId]
    const secs = pend && Date.now() - pend.at < 4000 ? pend.value : tr.seconds
    return (
      <button className={`transition-chip menu-anchor${secs > 0 ? ' on' : ''}`} disabled={readOnly}
        title={`Layer transition in Resolume: ${secs > 0 ? `clip changes on this layer blend over ${secs.toFixed(2)} s` : 'off, clip changes cut'}. The blend runs in Resolume's own time (it doesn't pause or scrub). Click to change.`}
        onClick={e => {
          e.stopPropagation()
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
          setTrPop({ x: r.left, y: r.bottom + 2, ay: r.top, paramId: tr.paramId, value: secs })
        }}
      >⇄ {secs > 0 ? `${secs.toFixed(secs < 1 && secs * 10 % 1 ? 2 : 1)}s` : '0s'}</button>
    )
  }
  const setTransition = (paramId: number, seconds: number) => {
    const v = Math.max(0, Math.min(10, seconds))
    setTrPending(p => ({ ...p, [paramId]: { value: v, at: Date.now() } }))
    onSetTransition(paramId, v)
    setTrPop(null)
  }

  const hiddenChip = (lt: LayerTrack, i: number) => {
    const n = lt.automations.filter(a => a.visible === false).length
    if (!n) return null
    return (
      <button className="lane-toggle hidden-chip"
        title={`${n} hidden automation ${n === 1 ? 'lane' : 'lanes'} (still playing): click to show`}
        onClick={e => {
          e.stopPropagation()
          lt.automations.forEach((a, ai) => { if (a.visible === false) onUpdateAutomation(i, ai, { visible: true }) })
          if (!lt.expanded) onToggleExpand(i)
        }}><EyeOff />{n} hidden</button>
    )
  }

  // Steza tempa: vklop v drugi vrstici glave zvoka (F2d: ne več čez ime), samo z BPM
  const tempoBtn = hasTempo ? (
    <button className={`tempo-toggle${tempoLaneOpen ? ' on' : ''}`} aria-pressed={tempoLaneOpen}
      title={tempoLaneOpen ? 'Hide the tempo lane' : 'Tempo lane: BPM changes in this song (steps and ramps)'}
      onClick={e => { e.stopPropagation(); onToggleTempoLane() }}>TEMPO{tempoChanges > 0 ? ` ${tempoChanges + 1}` : ''}</button>
  ) : null

  return (
    <div className="lane-headers" style={{ userSelect: resizing ? 'none' : undefined }}>
      {/* Kot nad ravnilom (RULER_H = 22 + 20, enako kot ravnilo in trak markerjev na platnu):
          začetek in dolžina timelinea, nato markerji in + Marker (F2d) */}
      <div className="ruler-corner">
        <div className="rc-row rc-time" title="Where this timeline starts (its clock's start timecode) and how long its content is">
          <span className="rc-label">Start</span>
          <span className="rc-val mono">{rulerStart ?? ''}</span>
          <span className="rc-end mono">{rulerLength ?? ''}</span>
        </div>
        <div className="rc-row rc-markers">
          <span className="rc-label">Markers {markerCount}</span>
          {!readOnly && onAddMarker && (
            <button className="rc-add" tabIndex={-1} onMouseDown={e => e.preventDefault()}
              title="Add a marker at the playhead (right-click the marker strip: more)"
              onClick={e => { e.stopPropagation(); onAddMarker() }}>+ Marker</button>
          )}
        </div>
      </div>

      {/* Audio lane header: pinned under the ruler like the canvas audio lane */}
      <div className={`audio-head${audioTrack ? '' : ' empty'}${audioDropHover ? ' drop' : ''}${audioMissing ? ' missing' : ''}`}
        onClick={e => e.stopPropagation()}
        onDragOver={e => {
          if (!canDropAudio || !e.dataTransfer.types.includes('Files')) return
          e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setAudioDropHover(true)
        }}
        onDragLeave={() => setAudioDropHover(false)}
        onDrop={e => {
          e.preventDefault(); setAudioDropHover(false)
          // Samo zvočna datoteka (slika ali video bi sicer ustavila trenutni zvok)
          const f = [...e.dataTransfer.files].find(f => f.type.startsWith('audio/') || AUDIO_FILE_EXT.test(f.name))
          if (canDropAudio && f) onDropAudio(f)
        }}>
        <div className="lane-stripe" style={{ background: audioColor }} />
        {audioTrack ? (
          <div className="audio-head-body">
            <div className="audio-head-top">
              <span className="audio-head-icon">♪</span>
              <span className="audio-head-name" title={audioTrack.filePath}>{audioTrack.name}</span>
              {/* Spuščen v brskalniku (F9): brskalnik pozna samo ime, ne poti; po ponovnem nalaganju ga ni */}
              {!audioTrack.filePath.includes('/') && !audioTrack.filePath.includes('\\') && (
                <span className="auto-off" title="Dropped in a browser: only the file name is known, not where it is. It plays now, but not after a reload. Load or drop it in the app to keep it.">NAME ONLY</span>
              )}
              {!readOnly && !remote && (
                <div className="audio-menu-anchor" ref={audioMenuRef}>
                  <button className="lane-tool menu-anchor" title="Audio: replace, start, remove"
                    aria-haspopup="menu" aria-expanded={!!audioMenu}
                    onClick={e => {
                      e.stopPropagation()
                      // Fiksno na zaslonu: stolpec glav bi meni odrezal
                      const r = e.currentTarget.getBoundingClientRect()
                      setAudioMenu(m => m ? null : { x: r.left, y: r.bottom + 2, ay: r.top })
                    }}>⋯</button>
                  {audioMenu && (
                    <div ref={audioDropRef} className="dropdown header-menu" role="menu" style={{ left: audioMenu.x, top: audioMenu.y }}>
                      <button className="dropdown-item" onClick={() => { setAudioMenu(null); onLoadAudio() }}>
                        {audioMissing ? 'Relink audio file…' : 'Replace audio file…'}
                      </button>
                      <button className="dropdown-item" onClick={() => { setAudioMenu(null); onAudioStartAtPlayhead() }}>
                        Start audio at the playhead
                      </button>
                      <button className="dropdown-item" disabled={(audioTrack.startOffset ?? '00:00:00:00') === '00:00:00:00'}
                        onClick={() => { setAudioMenu(null); onUpdateAudio({ startOffset: '00:00:00:00' }) }}>
                        Start audio at 00:00:00:00
                        <span className="dropdown-key mono">{audioTrack.startOffset ?? '00:00:00:00'}</span>
                      </button>
                      <div className="dropdown-sep" />
                      <button className="dropdown-item danger" onClick={() => { setAudioMenu(null); onRemoveAudio() }}>
                        Remove audio
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
            {audioMissing ? (
              <div className="audio-head-missing">
                <span title={audioTrack.filePath}>File not found</span>
                {!readOnly && !remote && (
                  <button className="audio-relink" onClick={e => { e.stopPropagation(); onLoadAudio() }}>Relink…</button>
                )}
                {tempoBtn}
              </div>
            ) : (
              <div className="audio-head-gain">
                <span className="lane-meta">Gain</span>
                <input
                  type="range" min={0} max={1} step={0.01}
                  value={audioTrack.gain} disabled={readOnly || !audioLoaded}
                  onChange={e => onUpdateAudio({ gain: Number(e.target.value) })}
                  onClick={e => e.stopPropagation()}
                  aria-label="Audio gain"
                />
                <span className="audio-head-val mono">{Math.round(audioTrack.gain * 100)} %</span>
                {audioOff && <span className="auto-off" title="Audio output is set to No output in ⚙ Project settings">NO OUTPUT</span>}
                {tempoBtn}
              </div>
            )}
          </div>
        ) : (
          <button className="audio-load" disabled={readOnly || remote}
            title={remote ? 'The audio track is loaded on the computer running the app' : 'Choose an audio file, or drop one here or on the timeline'}
            onClick={e => { e.stopPropagation(); onLoadAudio() }}>
            ♪ Load audio <span className="audio-load-hint">or drop a file</span>
          </button>
        )}
        {!audioTrack && tempoBtn}
      </div>
      {tempoLaneOpen && tempo && (
        <div className="tempo-head">
          <div className="lane-stripe" style={{ background: 'var(--loop)' }} />
          <div className="tempo-head-body">
            <div className="tempo-head-top">
              <span className="tempo-head-name">Tempo</span>
              <TempoNow tempo={tempo} />
            </div>
            <span className="lane-meta" title="Click the lane: add a change · drag a point · click a point: delete · Option-click a point: ramp to the next one · Shift: fine">
              {readOnly ? (tempoChanges ? `${tempoChanges} change${tempoChanges > 1 ? 's' : ''}` : 'one tempo') : 'click adds · drag = BPM · ⌥-click point = ramp'}</span>
          </div>
        </div>
      )}

      <div className="lanes-viewport" ref={viewportRef}
        onPointerDown={onTouchDown} onPointerMove={onTouchMove} onPointerUp={onTouchUp} onPointerCancel={onTouchUp}>
        <div className="lanes-inner" ref={innerRef} style={{ transform: `translateY(-${scrollY}px)` }}>
          {order.map((i, p) => {
            const track = tracks[i]
            const h = layerRowHeights[track.id] ?? DEFAULT_LANE_H
            const isSelected = i === selectedIdx
            if (track.type === 'group') {
              const gt = track as GroupTrack
              const members = tracks.filter(t => t.type === 'layer' && (t as LayerTrack).groupId === gt.resolumeGroupId)
              const nAuto = gt.automations.length
              const addKey = `add:${gt.id}`
              const offline = gt.resolumeGroupIndex < 1
              return (
                <div key={gt.id}>
                  <div
                    className={`lane-row group-row ${isSelected ? 'selected' : ''} ${gt.muted ? 'muted' : ''}`}
                    style={{ height: h, ['--group-color' as any]: gt.color ?? 'var(--group-none)' }}
                    onClick={() => onSelect(i)}
                    onContextMenu={e => openMenu(e, i)}
                  >
                    <div className="lane-stripe group" />
                    <div className="layer-head">
                      <div className="layer-line">
                        <button className="group-collapse"
                          title={gt.collapsed ? 'Expand group (show layers)' : 'Collapse group (hide layers)'}
                          onClick={e => { e.stopPropagation(); onToggleGroupCollapsed(i) }}
                        >{gt.collapsed ? '▸' : '▾'}</button>
                        <span className="group-chip" title={offline ? 'Group no longer exists in Resolume' : `Resolume group ${gt.resolumeGroupIndex}`}>
                          {offline ? 'G \u2014' : `G${gt.resolumeGroupIndex}`}
                        </span>
                        <span className="lane-name" title={gt.name}>{gt.name}</span>
                        <span className="ah-meta group-count" title={gt.collapsed ? 'Layers folded: ▸ shows them' : undefined}>· {members.length} {members.length === 1 ? 'layer' : 'layers'}</span>
                        {h < ONE_LINE_H && nAuto > 0 && (
                          <button className="auto-badge btn-badge" title={`${gt.expanded ? 'Hide' : 'Show'} group automation lanes (${nAuto})`}
                            onClick={e => { e.stopPropagation(); onToggleExpand(i) }}>◆{nAuto}</button>
                        )}
                        <div className="lane-toggles">
                          {h < ONE_LINE_H && !readOnly && (
                            <button
                              className={`lane-toggle lane-add hover-tool ${picker?.key === addKey ? 'open' : ''}`}
                              title="Add automation for a group parameter (master, opacity, group effects …)"
                              onClick={e => openPicker(e, { ti: i, mode: 'add', key: addKey })}
                            >+</button>
                          )}
                          <button
                            className={`lane-toggle ${gt.muted ? 'on-mute' : 'dim'}`}
                            title={gt.muted ? 'Muted: the group and its layers are not sending (click to unmute)' : 'Mute the group and its layers'}
                            disabled={readOnly}
                            onClick={e => { e.stopPropagation(); onToggleMute(i) }}
                          >M</button>
                          <button
                            className={`lane-toggle ${gt.locked ? 'on-lock' : 'dim'}`}
                            title={gt.locked ? 'Locked for editing (click to unlock)' : 'Lock the group for editing'}
                            disabled={readOnly}
                            onClick={e => { e.stopPropagation(); onToggleLock(i) }}
                          >L</button>
                        </div>
                      </div>
                      {/* F3b: vrstica 2 = steze skupine ("▸ 2 lanes +"; zložena skupina še "· 2 layers");
                          v načinu A izbira krivulje čez vrstico skupine */}
                      {h >= ONE_LINE_H && laneLine(gt as unknown as LayerTrack, i, gt.collapsed ? `· ${members.length} ${members.length === 1 ? 'layer' : 'layers'}` : undefined)}
                    </div>
                    {!readOnly && <ResizeHandle onStart={y => setResizing({ id: gt.id, kind: 'layer', startY: y, startH: h })} />}
                  </div>
                  {renderAutoLanes(gt as unknown as LayerTrack, i, gt.color ?? 'var(--group-none)')}
                </div>
              )
            }
            if (track.type !== 'layer') {
              return (
                <div key={track.id} className={`lane-row ${isSelected ? 'selected' : ''} ${p % 2 ? 'alt' : ''}`}
                  style={{ height: h }} onClick={() => onSelect(i)}>
                  <div className="lane-stripe" style={{ background: track.color ?? 'var(--bg-splitter)' }} />
                  <div className="lane-body">
                    <div className="lane-name">{track.name}</div>
                    <div className="lane-meta">{track.type}</div>
                  </div>
                </div>
              )
            }

            const lt = track as LayerTrack
            const group = lt.groupId !== undefined
              ? tracks.find(t => t.type === 'group' && (t as GroupTrack).resolumeGroupId === lt.groupId) as GroupTrack | undefined
              : undefined
            if (group?.collapsed) return null
            const offline = lt.resolumeLayerIndex < 1
            const nAuto = lt.automations.length
            const addKey = `add:${lt.id}`
            return (
              <div key={lt.id}
                data-ti={i}
                className={`layer-block${group ? ' member-block' : ''}${isSelected ? ' selected' : ''}`}
                style={{ ['--layer-color' as any]: lt.color ?? 'var(--bg-splitter)', ...(group ? { ['--group-color' as any]: group.color ?? 'var(--group-none)' } : {}) }}>
                <div
                  className={`lane-row layer-row ${isSelected ? 'selected' : ''} ${p % 2 ? 'alt' : ''} ${lt.muted || group?.muted ? 'muted' : ''} ${group ? 'in-group' : ''}`}
                  style={{ height: h }}
                  onClick={() => onSelect(i)}
                  onContextMenu={e => openMenu(e, i)}
                >
                  <div className="lane-stripe" style={{ background: lt.color ?? 'var(--bg-splitter)' }} />
                  <div className="layer-head">
                    <div className="layer-line">
                      {/* F3b: ▸ je v vrstici 2 ("▸ 3 lanes"); nizka vrstica (ena vrstica) ga ima tu */}
                      {h < ONE_LINE_H ? (
                        <button className="lane-expand"
                          title={`${lt.expanded ? 'Hide' : 'Show'} automation lanes (${nAuto})`}
                          aria-expanded={lt.expanded}
                          onClick={e => { e.stopPropagation(); onToggleExpand(i) }}
                        >{lt.expanded ? '▾' : '▸'}</button>
                      ) : <span className="lane-expand-gap narrow" />}
                      <span className={`lane-num ${offline ? 'offline' : ''}`}
                        title={offline ? 'Layer no longer exists in Resolume' : `Resolume layer ${lt.resolumeLayerIndex}`}>
                        {offline ? '\u2014' : lt.resolumeLayerIndex}
                      </span>
                      <span className="lane-name"
                        title={`${lt.name} · ${lt.clips.length} ${lt.clips.length === 1 ? 'clip' : 'clips'}${readOnly ? '' : '\nDouble-click: fold or unfold the row'}`}
                        onDoubleClick={e => { e.stopPropagation(); if (!readOnly) onResizeLayer(lt.id, h > ONE_LINE_H ? FOLDED_LANE_H : DEFAULT_LANE_H) }}
                      >{lt.name}</span>
                      {h < ONE_LINE_H && nAuto > 0 && <span className="auto-badge" title={`${nAuto} automated ${nAuto === 1 ? 'parameter' : 'parameters'}`}>◆{nAuto}</span>}
                      <div className="lane-toggles">
                        {transitionChip(lt)}
                        {h < ONE_LINE_H && !readOnly && (
                          <button
                            className={`lane-toggle lane-add hover-tool ${picker?.key === addKey ? 'open' : ''}`}
                            title="Add automation for a parameter of this layer"
                            onClick={e => openPicker(e, { ti: i, mode: 'add', key: addKey })}
                          >+</button>
                        )}
                        <button
                          className={`lane-toggle ${lt.muted ? 'on-mute' : 'dim'}`}
                          title={lt.muted ? 'Muted: this layer sends nothing to Resolume (click to unmute)' : 'Mute: this layer sends nothing'}
                          disabled={readOnly}
                          onClick={e => { e.stopPropagation(); onToggleMute(i) }}
                        >M</button>
                        <button
                          className={`lane-toggle ${lt.locked ? 'on-lock' : 'dim'}`}
                          title={lt.locked ? 'Locked: clips and keys can\'t be edited (click to unlock)' : 'Lock against editing'}
                          disabled={readOnly}
                          onClick={e => { e.stopPropagation(); onToggleLock(i) }}
                        >L</button>
                      </div>
                    </div>
                    {h >= ONE_LINE_H && laneLine(lt, i)}
                    {h >= LIVE_STRIP_MIN_H && !!composition && (
                      <LiveStrip layer={layerOf(lt)} clips={lt.clips} fps={fps}
                        offline={offline} connected={!!composition} />
                    )}
                  </div>
                  {!readOnly && <ResizeHandle onStart={y => setResizing({ id: lt.id, kind: 'layer', startY: y, startH: h })} />}
                </div>

                {renderAutoLanes(lt, i, lt.color ?? 'var(--bg-splitter)')}
              </div>
            )
          })}
        </div>
        {sticky != null && tracks[sticky]?.type === 'layer' && (() => {
          const lt = tracks[sticky] as LayerTrack
          const n = lt.automations.filter(a => a.visible !== false).length
          return (
            <div className="sticky-layer" style={{ ['--layer-color' as any]: lt.color ?? 'var(--bg-splitter)' }}
              title={`${lt.name}: its row is above. Click to select it.`} onClick={() => onSelect(sticky)}>
              <span className="lane-num">{lt.resolumeLayerIndex}</span>
              <span className="sticky-name">{lt.name}</span>
              <span className="sticky-meta">· {n} {n === 1 ? 'lane' : 'lanes'}</span>
            </div>
          )
        })()}
      </div>
      {pickerEl}
      {trPop && (
        <div ref={trPopRef} className="dropdown header-menu transition-pop" style={{ left: trPop.x, top: trPop.y }}>
          <div className="transition-pop-title">Layer transition (Resolume)</div>
          {TRANSITION_PRESETS.map(v => (
            <button key={v} className="dropdown-item" onClick={() => setTransition(trPop.paramId, v)}>
              {v === 0 ? 'Off (cut)' : `${v} s`}
              {Math.abs(trPop.value - v) < 0.005 && <span className="dropdown-key on">✓</span>}
            </button>
          ))}
          <div className="dropdown-sep" />
          <label className="transition-pop-custom">
            <span>Other</span>
            <input type="number" min={0} max={10} step={0.05} defaultValue={trPop.value}
              onKeyDown={e => {
                e.stopPropagation()
                if (e.key === 'Enter') { const v = e.currentTarget.valueAsNumber; if (Number.isFinite(v)) setTransition(trPop.paramId, v) }
              }} />
            <span>s</span>
          </label>
        </div>
      )}
      {menu && (() => {
        const t = tracks[menu.ti] as LayerTrack | undefined
        const lane = menu.ai != null ? t?.automations?.[menu.ai] : undefined
        const locked = isLocked(t, tracks)
        const label = lane ? (lane.ref?.label ?? lane.name) : ''
        const run = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); setMenu(null) }
        const pasteNo = pasteLaneUnavailable(menu.ti)
        // Vrstica za Move up / Move down
        const rows = lane && t ? laneRows(t) : []
        const rowId = lane && t ? laneLeaders(t).get(lane.id) ?? lane.id : ''
        const rowAt = rows.indexOf(rowId)
        // Koliko kosov izbriše Delete automation (vse kose clipa, ki si delijo stezo)
        const parts = lane && t ? laneParts((t as Track).type === 'layer' ? t : null, lane) : 0
        return (
          <div ref={menuRef} className="dropdown header-menu ah-menu" style={{ left: menu.x, top: menu.y }}>
            {lane ? (
              <>
                <button className="dropdown-item" disabled={locked}
                  title="Point this lane at another parameter (its keys stay)"
                  onClick={e => {
                    e.stopPropagation()
                    const anchor = new DOMRect(menu.x, menu.y, 1, 1)
                    setMenu(null)
                    openPicker(e, { ti: menu.ti, ai: menu.ai, mode: 'retarget', key: `rt:${lane.id}` }, anchor)
                  }}>Change parameter…</button>
                <div className="dropdown-sep" />
                <button className="dropdown-item" onClick={run(() => onCopyLane(menu.ti, menu.ai!))}
                  title={`Copy ${label}: paste it onto another layer (right-click its header), onto a clip (clip right-click) or its curve onto another lane`}>
                  Copy lane</button>
                <button className="dropdown-item" disabled={!!pasteNo || locked} onClick={run(() => onPasteLane(menu.ti))}
                  title={pasteNo ?? `The same parameter on ${t?.name ?? 'this layer'}, at the same times`}>
                  {laneClipboard ? `Paste lane: ${laneClipboard}` : 'Paste lane'}</button>
                <button className="dropdown-item" disabled={!laneClipboard || locked} onClick={run(() => onPasteCurve(menu.ti, menu.ai!))}
                  title="The copied curve on this lane's parameter, at the same times (keys there are replaced)">
                  Paste curve<span className="dropdown-key">keys only</span></button>
                <div className="dropdown-sep" />
                {/* Pred prvo / za zadnjo točko: 'hold' pošilja robno vrednost (nove steze), 'release'
                    pusti parameter Areni (starejše steze). Preklop je en undo korak. */}
                <div className="dropdown-title">Before / after keys</div>
                <button className="dropdown-item" disabled={locked}
                  title="Before the first and after the last key the lane keeps sending that key's value (a clip parameter: for every piece of its clip)"
                  onClick={run(() => { if (lane.outside !== 'hold') onUpdateAutomation(menu.ti, menu.ai!, { outside: 'hold' }) })}>
                  Hold value{lane.outside === 'hold' && <span className="dropdown-key on">✓</span>}</button>
                <button className="dropdown-item" disabled={locked}
                  title="Before the first and after the last key nothing is sent: Arena keeps the value it has"
                  onClick={run(() => { if (lane.outside === 'hold') onUpdateAutomation(menu.ti, menu.ai!, { outside: 'release' }) })}>
                  Leave Arena alone{lane.outside !== 'hold' && <span className="dropdown-key on">✓</span>}</button>
                <div className="dropdown-sep" />
                <button className="dropdown-item" disabled={locked || rowAt < 1} onClick={run(() => onMoveLane(t!.id, rowId, rows[rowAt - 1]))}
                  title="Move this lane one row up (or drag its name). Only the order here changes, not what plays.">Move up</button>
                <button className="dropdown-item" disabled={locked || rowAt < 0 || rowAt === rows.length - 1} onClick={run(() => onMoveLane(t!.id, rowId, rows[rowAt + 2] ?? null))}
                  title="Move this lane one row down (or drag its name). Only the order here changes, not what plays.">Move down</button>
                <div className="dropdown-sep" />
                <button className="dropdown-item" onClick={run(() => onUpdateAutomation(menu.ti, menu.ai!, { visible: false }))}
                  title="Hide the lane: it keeps playing. ▸ lanes / the eye chip shows it again.">
                  Hide lane<span className="dropdown-key">keeps playing</span></button>
                <button className={`dropdown-item danger${deleteArmed ? ' armed' : ''}`} disabled={locked}
                  title={`Delete ${label} and its ${lane.keyframes.length} keys: the parameter goes back to its Arena default`}
                  onClick={e => {
                    e.stopPropagation()
                    // Dva klika (F3b): prvi nastavi, drugi izbriše
                    if (!deleteArmed) { setDeleteArmed(true); return }
                    setMenu(null); setDeleteArmed(false)
                    onDeleteAutomation(menu.ti, menu.ai!)
                  }}>
                  {deleteArmed ? 'Again: delete automation' : 'Delete automation…'}
                  {!deleteArmed && parts > 1 && <span className="dropdown-key">{parts} parts</span>}
                </button>
              </>
            ) : (
              <button className="dropdown-item" disabled={!!pasteNo} onClick={run(() => onPasteLane(menu.ti))}
                title={pasteNo ?? `The same parameter on ${t?.name ?? 'this layer'}, at the same times`}>
                {laneClipboard ? `Paste lane: ${laneClipboard}` : 'Paste lane (copy a lane first)'}
              </button>
            )}
          </div>
        )
      })()}
      {/* Izbira krivulje načina A (F3b): parametri layerja z avtomatizacijo, nato Add parameter… */}
      {chooser && (() => {
        const t = tracks[chooser.ti] as LayerTrack | undefined
        if (!t) return null
        const isGroup = (t as Track).type === 'group'
        const cur = aLaneIndex(t)
        const f = frameStore.get()
        return (
          <div ref={chooserRef} className="dropdown header-menu ah-choose" role="menu" style={{ left: chooser.x, top: chooser.y }}>
            <div className="ah-choose-head">Automated on this {isGroup ? 'group' : 'layer'}</div>
            {t.automations.length === 0 && <div className="ah-choose-empty">Nothing yet</div>}
            {t.automations.map((a, ai) => {
              const owner = laneOwner(a, isGroup)
              const st = OWNER_STYLE[owner]
              const off = a.enabled === false, man = overrides[a.id] != null
              // Ista vrednost kot v glavi steze (F6, N3); MANUAL: vrednost iz Arene
              const va = laneValueArgs(t, a, isGroup, laneStatus[a.id], fps)
              const valText = man ? formatValue(va.kind, overrides[a.id], va.range, undefined, va.suffix) : laneValueAt(va, f).text
              return (
                <button key={a.id} className={`dropdown-item ah-choose-row${ai === cur ? ' on' : ''}`} role="menuitemradio" aria-checked={ai === cur}
                  onClick={e => { e.stopPropagation(); setChooser(null); onChooseALane?.(chooser.ti, a.id) }}>
                  <span className="ah-check">{ai === cur ? '✓' : ''}</span>
                  <svg className="ah-swatch" width="28" height="8" aria-hidden="true">
                    <line x1="1" x2="27" y1="4" y2="4" stroke={off || man ? '#979797' : st.color} strokeWidth={st.width} strokeDasharray={st.svgDash} />
                  </svg>
                  <span className="ah-choose-name">{laneDisplayName(a, owner)}</span>
                  <span className="ah-badge" style={{ ['--own' as any]: st.color }}>{st.word}</span>
                  <span className="ah-choose-bind">{man ? 'MANUAL' : `${bindingText(isGroup ? null : t, a, isGroup)}${off ? ' · OFF' : ''}${a.keyframes.length ? '' : ' · no keys'}`}</span>
                  <span className="ah-choose-val mono">{valText}</span>
                </button>
              )
            })}
            {!readOnly && (
              <>
                <div className="ah-choose-head">Not automated</div>
                <button className="dropdown-item ah-choose-add"
                  onClick={e => {
                    e.stopPropagation()
                    const anchor = new DOMRect(chooser.x, chooser.y, 1, 1)
                    setChooser(null)
                    openPicker(e, { ti: chooser.ti, mode: 'add', key: `add:${t.id}` }, anchor)
                  }}>
                  <span className="ah-check">+</span><span className="ah-choose-name">Add parameter…</span>
                  <span className="ah-choose-bind">{isGroup ? 'group, group effects' : 'transform, effects, clip'}</span>
                </button>
              </>
            )}
          </div>
        )
      })()}
    </div>
  )
}

// Second line of a layer header: what Resolume is actually playing on this layer
function LiveStrip({ layer, clips, fps, offline, connected }: {
  layer: ResolumeLayer | null; clips: ClipCue[]; fps: number; offline: boolean; connected: boolean
}) {
  const expected = expectedCue(clips, useFrame(), fps)
  // Resolume's state arrives with the composition poll (every 2 s): right after the timeline's
  // clip changes, the old clip still showing isn't a mismatch yet
  const changed = useRef<{ id: string | null; at: number }>({ id: null, at: 0 })
  if ((expected?.id ?? null) !== changed.current.id) changed.current = { id: expected?.id ?? null, at: Date.now() }
  const settling = Date.now() - changed.current.at < MISMATCH_GRACE_MS
  if (!layer) {
    return (
      <div className="live-strip">
        <span className="live-chip none" title={!connected ? 'Resolume not connected' : offline ? 'Layer no longer exists in Resolume' : 'Layer not found in Resolume'}>{'\u2014'}</span>
      </div>
    )
  }
  // During a layer transition Resolume shows two clips connected (the outgoing one and the
  // incoming one): the timeline's clip among them is a match, not a mismatch
  const live = (layer.clips ?? []).filter(c => String(val(c.connected) ?? '').startsWith('Connected'))
  const playing = live.find(c => c.id === expected?.clipId) ?? live[0] ?? null
  const playingName = playing ? String(val(playing.name) ?? '') || `Clip ${playing.id}` : ''
  const expName = expected ? expected.clipName || `Clip ${expected.clipIndex}` : '\u2014'
  const opacity = Number(val((layer as any).video?.opacity) ?? 1)
  const bypassed = !!val((layer as any).bypassed)
  const solo = !!val((layer as any).solo)

  let chip: React.ReactNode
  if (!playing) {
    chip = <span className="live-chip none" title={`Resolume: none · timeline: ${expName}`}>{'\u2014'}</span>
  } else if (expected && (playing.id === expected.clipId || settling)) {
    const name = playing.id === expected.clipId ? playingName : expName   // settling: the new clip
    chip = (
      <span className="live-chip match" title={`Resolume is playing ${name}: matches the timeline`}>
        <span className="live-chip-glyph">▶</span><span className="live-chip-name">{name}</span>
      </span>
    )
  } else {
    chip = (
      <span className="live-chip mismatch" title={`Resolume: ${playingName} · timeline: ${expName}`}>
        <span className="live-chip-glyph">≠</span><span className="live-chip-name">{playingName}</span>
      </span>
    )
  }
  const op = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 0
  return (
    <div className="live-strip">
      {chip}
      <span className="live-opacity" title={`Layer opacity: ${Math.round(op * 100)}%`}>
        <span className="live-opacity-fill" style={{ width: `${op * 100}%` }} />
      </span>
      {bypassed && <span className="live-flag" title="Layer is bypassed in Resolume: automation is not visible">B</span>}
      {solo && <span className="live-flag" title="Layer is soloed in Resolume">S</span>}
    </div>
  )
}

function ResizeHandle({ onStart }: { onStart: (y: number) => void }) {
  return (
    <div
      className="lane-resize-handle"
      onPointerDown={e => { e.stopPropagation(); e.preventDefault(); onStart(e.clientY) }}
    />
  )
}

/** BPM na playheadu (z avtomatizacijo tempa se spreminja med predvajanjem). */
function TempoNow({ tempo }: { tempo: Tempo }) {
  const frame = useFrame()
  return <span className="tempo-head-val mono">{formatBpm(Math.round(bpmAt(tempo, frame) * 10) / 10)}</span>
}
