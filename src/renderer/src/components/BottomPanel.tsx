import { useEffect, useMemo, useRef, useState } from 'react'
import { frameStore, useFrameEvery } from '../frameStore'
import { isLocked } from '../../../shared/lock'
import type { Show, LayerTrack, GroupTrack, ClipCue, AutomationSubTrack, ParamRef } from '../../../shared/show'
import { laneIndexAt, cueAtFrame } from '../laneMerge'
import { followsClips } from '../../../shared/clipLanes'
import { listPanelParams, formatValue, normalize, displayDecimals, type ParamInfo, type ColorParam } from '../../../shared/paramTree'
import { framesToSmpte, smpteToFrames } from './timeUtils'
import { deckOfCue, type DeckInfo } from '../decks'
import { knownClip } from '../resolver'
import { mediaStartOf, trimModeFields, cutBefore, continuesFrom, XFADE_MAX_S } from '../../../shared/cues'
import { frameKeyframes, lowerBound } from '../../../shared/automation'
import { TOUCH } from '../touch'
import { infoStore } from '../infoStore'
import { cleanClipName } from '../clipName'
import { contentEndFrames } from './Setlist'
import { shortDuration } from './CardRow'

// Inspector v desnem doku (F2e). Brez izbire: splošni Inspector (podatki timelinea). Z izbranim
// layerjem ali clipom: panel PARAMETROV kot v Areni (njen vrstni red, imena, min / max, enote),
// spodaj zavihki Clip · Layer · Group. Desni klik na parameter takoj odpre njegovo stezo.

const api = (window as any).timeline

type Real = number | string | boolean
type Binding = 'layer' | { cueId: string }
type Tab = 'clip' | 'layer' | 'group'
type PanelParam = ParamInfo | ColorParam

const LAYER_C = '#6fd6a8', CLIP_C = '#f2a33a', FAINT = '#979797'
const isColor = (p: PanelParam): p is ColorParam => (p as ColorParam).color === true
// Gumbi ne vzamejo fokusa: Enter ostane GO, Space Play / Stop
const noFocus = (e: React.MouseEvent) => e.preventDefault()

/** Ključ parametra (isto kot sameRef: obseg, clip, pot). */
function refKey(ref: ParamRef): string {
  return `${ref.scope}|${ref.clipId ?? ''}|${ref.path.map(s => typeof s === 'string' ? s : `${s.effect}#${s.instance}`).join('/')}`
}

interface Props {
  show: Show
  track: LayerTrack | null; cue: ClipCue | null
  group: GroupTrack | null      // izbrana vrstica skupine (Arena layer group)
  decks: DeckInfo[]
  missingCues: ReadonlySet<string>   // kosi, katerih mesto je v Areni prazno (missing.ts)
  tcOffset: number              // sličice: začetni TC timelinea (časi kažejo tudi TC ure)
  cueIdx: number | null; trackIdx: number | null; fps: number
  readOnly: boolean
  selectedLaneId: string | null
  overrides: Record<string, number>          // steze, ki jih je operater prevzel v Areni (MANUAL)
  transitionSecs: Record<string, number>     // prehod layerja v Areni po id-ju layerja (s)
  onUpdateCue: (ti: number, ci: number, u: Partial<ClipCue>, cueId?: string) => void
  onDeleteCue: (ti: number, ci: number) => void
  // ◆ kot štoparica v After Effects: prvič naredi stezo in točko na playheadu, potem doda / odstrani točko
  onToggleKey: (trackIdx: number, info: ParamInfo, real: Real, binding: Binding) => void
  onParamEdit: (trackIdx: number, info: ParamInfo, real: Real) => void
  onOpenLane: (trackIdx: number, info: ParamInfo, binding: Binding) => void
  onReenable: (ids: string[]) => void
  onClose: () => void
}

// Stanje razdelkov Inspectorja med izbirami (seja okna)
let cueOpenPref = false
let collapsedPref: Set<string> = new Set()

export function BottomPanel(props: Props) {
  if (!props.track && !props.group) return <TimelineInspector show={props.show} fps={props.fps} />
  return <ParamPanel {...props} />
}

// ── Splošni Inspector: kaj je ta timeline ────────────────────────────────────────────

function TimelineInspector({ show, fps }: { show: Show; fps: number }) {
  const info = useMemo(() => {
    const layers = show.tracks.filter(t => t.type === 'layer') as LayerTrack[]
    const groups = show.tracks.filter(t => t.type === 'group') as GroupTrack[]
    const lanes = [...layers, ...groups].flatMap(t => t.automations)
    const end = contentEndFrames(show)
    const src = show.clock.source
    return {
      clock: src === 'ltc-b' ? 'LTC B' : src === 'ltc-a' || src === 'ltc' ? 'LTC A' : 'Internal',
      start: show.clock.offset || '00:00:00:00',
      length: end ? shortDuration(end, show.frameRate) : '\u2014',
      tempo: show.bpm ? `${show.bpm} BPM · ${show.beatsPerBar ?? 4}/4${show.tempoMap && show.tempoMap.length > 1 ? ` · ${show.tempoMap.length - 1} tempo changes` : ''}` : 'No tempo',
      layers: `${layers.length}${groups.length ? ` · ${groups.length} ${groups.length === 1 ? 'group' : 'groups'}` : ''}`,
      clips: layers.reduce((n, t) => n + t.clips.length, 0),
      lanes: `${lanes.length}${lanes.length ? ` · ${lanes.filter(a => a.keyframes.length > 0).length} animated` : ''}`,
      markers: show.markers.length,
    }
  }, [show])
  const row = (label: string, value: React.ReactNode, mono = false) => (
    <div className="ip-frow"><span className="ip-lbl">{label}</span><span className={`ip-fval${mono ? ' mono' : ''}`}>{value}</span></div>
  )
  return (
    <div className="ip-panel ip-general">
      <div className="ip-title" style={{ ['--stripe' as any]: 'var(--text-faint)' }}>
        <div className="ip-title-sub">Timeline</div>
        <div className="ip-title-main"><span className="ip-name">{show.name || 'Untitled'}</span></div>
      </div>
      <div className="ip-scroll">
        {row('Clock', `${info.clock} · ${fps} fps`)}
        {row('Start', info.start, true)}
        {row('Length', info.length, true)}
        {row('Tempo', info.tempo)}
        {row('Layers', info.layers)}
        {row('Clips', info.clips)}
        {row('Automation', info.lanes)}
        {row('Markers', info.markers)}
        <div className="ip-hint">
          {TOUCH ? 'Tap' : 'Click'} a layer or clip to see its parameters in Arena's order.
          Right-click a parameter to open its automation lane.
        </div>
      </div>
    </div>
  )
}

// ── Panel parametrov ─────────────────────────────────────────────────────────────────

/** Kos layerja pod playheadom (id); stanje se spremeni samo, ko se kos zamenja, ne vsako sličico. */
function usePlayheadCueId(clips: ClipCue[] | undefined, fps: number): string | null {
  const calc = () => (clips ? cueAtFrame(clips, frameStore.get(), fps)?.id ?? null : null)
  const [id, setId] = useState(calc)
  useEffect(() => {
    setId(calc())
    return frameStore.subscribe(() => { const n = calc(); setId(p => p === n ? p : n) })
  }, [clips, fps])   // eslint-disable-line react-hooks/exhaustive-deps
  return id
}

function ParamPanel({
  show, track, cue, group, decks, missingCues, tcOffset, cueIdx, trackIdx, fps, readOnly, selectedLaneId,
  overrides, transitionSecs, onUpdateCue, onDeleteCue, onToggleKey, onParamEdit, onOpenLane, onReenable, onClose,
}: Props) {
  // Skupina: izbrana vrstica skupine ali skupina, v kateri je izbrani layer
  const groupIdx = group ? trackIdx
    : track?.groupId !== undefined ? show.tracks.findIndex(t => t.type === 'group' && (t as GroupTrack).resolumeGroupId === track.groupId) : -1
  const groupTrack = group ?? (groupIdx != null && groupIdx >= 0 ? show.tracks[groupIdx] as GroupTrack : null)
  // Zavihek Clip: izbrani kos, sicer kos tega layerja pod playheadom
  const phCueId = usePlayheadCueId(track?.clips, fps)
  // Med vpisom v Start ali Length ostane prikazan clip, ki se ureja, tudi ko playhead (predvajanje)
  // ali premik preide na drugega: sicer bi se polje zamenjalo in vpis bi se izgubil (pregled 22. 12.)
  const [editingId, setEditingId] = useState<string | null>(null)
  useEffect(() => { setEditingId(null) }, [track?.id])   // polje, ki je izginilo brez izhoda
  const editingCue = editingId && track ? track.clips.find(c => c.id === editingId) ?? null : null
  const clipCue = track ? cue ?? editingCue ?? (phCueId ? track.clips.find(c => c.id === phCueId) ?? null : null) : null
  const clipCueIdx = track && clipCue ? track.clips.indexOf(clipCue) : -1

  const tabs: Tab[] = [
    ...(track && clipCue ? ['clip' as const] : []),
    ...(track ? ['layer' as const] : []),
    ...(groupTrack && groupIdx != null && groupIdx >= 0 ? ['group' as const] : []),
  ]
  // Privzeti zavihek ustreza izbiri; ročna izbira velja, dokler se izbira ne spremeni
  const selKey = `${track?.id ?? ''}|${cue?.id ?? ''}|${group?.id ?? ''}`
  const defaultTab: Tab = cue ? 'clip' : track ? 'layer' : 'group'
  const [tabSel, setTabSel] = useState<{ key: string; tab: Tab } | null>(null)
  const wanted = tabSel?.key === selKey ? tabSel.tab : defaultTab
  const tab: Tab = tabs.includes(wanted) ? wanted : tabs.includes('layer') ? 'layer' : tabs[0]
  // Izbrana steza (klik na časovnici, desni klik tukaj): zavihek njenega obsega
  useEffect(() => {
    if (!selectedLaneId) return
    const lane = track?.automations.find(a => a.id === selectedLaneId) ?? groupTrack?.automations.find(a => a.id === selectedLaneId)
    if (!lane) return
    const scope: Tab = lane.ref?.scope === 'clip' ? 'clip' : groupTrack?.automations.includes(lane) ? 'group' : 'layer'
    setTabSel({ key: selKey, tab: scope })
  }, [selectedLaneId])   // eslint-disable-line react-hooks/exhaustive-deps

  // Lastnik parametrov zavihka: indeks vrstice, steze, kosi
  const ownerIdx = tab === 'group' ? groupIdx : trackIdx
  const lanes: AutomationSubTrack[] = (tab === 'group' ? groupTrack?.automations : track?.automations) ?? []

  // Parametri iz Arene (REST) in žive vrednosti: vsakih 400 ms za odprti zavihek
  const srcKey = tab === 'group' ? `g:${groupTrack?.resolumeGroupIndex}`
    : tab === 'clip' ? `c:${track?.resolumeLayerIndex}:${clipCue?.clipIndex}:${clipCue?.clipId}`
    : `l:${track?.resolumeLayerIndex}`
  const [params, setParams] = useState<{ key: string; list: PanelParam[]; note?: string } | null>(null)
  const [live, setLive] = useState<Record<number, Real>>({})
  const srcRef = useRef({ tab, track, clipCue, groupTrack })
  srcRef.current = { tab, track, clipCue, groupTrack }
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
    setParams(null); setLive({})
    const poll = async () => {
      const { tab, track, clipCue, groupTrack } = srcRef.current
      let raw: any = null, note: string | undefined
      if (tab === 'group') raw = groupTrack && groupTrack.resolumeGroupIndex > 0 ? await api.getGroupRaw(groupTrack.resolumeGroupIndex) : null
      else if (tab === 'layer') raw = track ? await api.getLayerRaw(track.resolumeLayerIndex) : null
      else if (track && clipCue) {
        // Mesto clipa v decku, ki ga Arena kaže: drug clip pomeni drug deck, takrat zadnja znana kopija
        const r = await api.getClipRaw(track.resolumeLayerIndex, clipCue.clipIndex)
        raw = r && r.id === clipCue.clipId ? r : knownClip(clipCue.clipId) ?? null
        if (raw && raw !== r) note = 'Not in the deck Arena shows: last known values'
        // Nikoli videno v tem zagonu (clip drugega decka): ni napaka Arene, samo drug deck
        if (!raw && r) note = `This clip is in deck ${clipCue.deckName ?? clipCue.deckIndex ?? '?'}, which Arena isn't showing: its parameters appear once Arena shows that deck. Its lanes are on the timeline.`
      }
      if (stopped) return
      const list = raw ? listPanelParams(raw, tab === 'clip' ? 'clip' : tab, tab === 'clip' ? clipCue?.clipId : undefined) : []
      const vals: Record<number, Real> = {}
      for (const p of list) vals[p.id] = p.value as Real
      // Nova upodobitev samo, ko se je kaj res spremenilo
      setLive(prev => { const k = Object.keys(vals); return k.length === Object.keys(prev).length && k.every(id => prev[id as any] === vals[id as any]) ? prev : vals })
      setParams(prev => prev && prev.key === srcKey && prev.note === note && prev.list.map(p => p.id).join() === list.map(p => p.id).join() ? prev : { key: srcKey, list, note })
    }
    // Veriga, ne interval: na počasnem Wi-Fi prekrivajoči se klici zasedejo 6 povezav in GO čaka;
    // skrito okno ne sprašuje Arene
    const next = () => { if (!stopped) timer = setTimeout(() => { (document.hidden || !frameStore.visible ? Promise.resolve() : poll()).catch(() => {}).finally(next) }, 400) }
    poll().catch(() => {}).finally(next)
    return () => { stopped = true; clearTimeout(timer) }
  }, [srcKey])   // eslint-disable-line react-hooks/exhaustive-deps

  const [filter, setFilter] = useState('')
  const [animOnly, setAnimOnly] = useState(false)
  // Besedilo filtra velja za izbiro, v kateri je bilo vpisano: drug clip z istim filtrom je bil
  // videti brez parametrov (21. 12.). "Animated only" je način ogleda in ostane.
  const filterKey = useRef(selKey)
  useEffect(() => { if (filterKey.current !== selKey) { filterKey.current = selKey; setFilter('') } }, [selKey])
  // Odprt razdelek "Timeline cue" ostane odprt ob menjavi clipa (panel se ob izbiri lahko na
  // novo postavi, zato stanje živi zunaj komponente)
  const [cueOpen, setCueOpenState] = useState(() => cueOpenPref)
  const setCueOpen = (f: (o: boolean) => boolean) => setCueOpenState(o => { cueOpenPref = f(o); return cueOpenPref })
  // Zaprti razdelki ostanejo zaprti tudi ob menjavi izbire (Arena jih tudi pomni)
  const [collapsed, setCollapsedState] = useState<Set<string>>(() => collapsedPref)
  const setCollapsed = (f: (s: Set<string>) => Set<string>) => setCollapsedState(s => { collapsedPref = f(s); return collapsedPref })

  if (ownerIdx == null || ownerIdx < 0 || trackIdx == null) return null

  // Vezava za ◆, fader in novo stezo: parameter clipa na kos pod playheadom (isti clip), sicer prikazani kos
  const bindingNow = (): Binding => {
    if (tab !== 'clip' || !track || !clipCue) return 'layer'
    const ph = cueAtFrame(track.clips, frameStore.get(), fps, clipCue.clipId)
    return { cueId: (ph ?? clipCue).id }
  }
  const scopeLanesCount = (t: Tab) => {
    const src = t === 'group' ? groupTrack?.automations ?? [] : track?.automations ?? []
    const keys = new Set<string>()
    for (const a of src) {
      if (!a.ref) continue
      if (t === 'clip' ? a.ref.scope === 'clip' && a.ref.clipId === clipCue?.clipId : a.ref.scope !== 'clip') keys.add(refKey(a.ref))
    }
    return keys.size
  }

  // Naslov: ime layerja / clipa / skupine
  const pieces = track && clipCue ? track.clips.filter(c => c.clipId === clipCue.clipId)
    .sort((a, b) => smpteToFrames(a.time, fps) - smpteToFrames(b.time, fps)) : []
  const part = clipCue && pieces.length > 1 ? ` · part ${pieces.indexOf(clipCue) + 1} of ${pieces.length}` : ''
  const stripe = tab === 'group' ? groupTrack?.color : tab === 'clip' ? clipCue?.color ?? clipCue?.resolumeColor ?? track?.color : track?.color
  let title: React.ReactNode
  if (tab === 'clip' && track && clipCue) {
    title = <>
      <div className="ip-title-main"><span className="ip-name" title={clipCue.clipName}>{clipCue.clipName ? cleanClipName(clipCue.clipName) : `Clip ${clipCue.clipIndex}`}</span></div>
      <div className="ip-title-sub">on {track.name} · slot {clipCue.clipIndex}{part}{cue ? '' : ' · at the playhead'}</div>
    </>
  } else {
    const t = tab === 'group' ? groupTrack! : track!
    const num = tab === 'group' ? `G${groupTrack!.resolumeGroupIndex || '-'}` : String(track!.resolumeLayerIndex || '-')
    const count = tab === 'group'
      ? (() => { const n = show.tracks.filter(x => x.type === 'layer' && (x as LayerTrack).groupId === groupTrack!.resolumeGroupId).length; return `${n} ${n === 1 ? 'layer' : 'layers'}` })()
      : `${track!.clips.length} ${track!.clips.length === 1 ? 'clip' : 'clips'}`
    title = <>
      <div className="ip-title-main">
        <span className="ip-num mono">{num}</span>
        <span className="ip-name">{t.name}</span>
        <span className="ip-count">· {count}</span>
      </div>
      <div className="ip-title-sub">Values at the playhead <PlayheadTc fps={fps} offset={tcOffset} /> · from Arena</div>
    </>
  }

  return (
    <div className="ip-panel">
      <div className="ip-title" style={{ ['--stripe' as any]: stripe ?? 'var(--text-faint)' }}>
        {title}
        {readOnly && <span className="chip ip-ro">SHOW · read-only</span>}
        <button className="ip-close" tabIndex={-1} onMouseDown={noFocus} onClick={onClose}
          title="Deselect (Esc): back to the timeline Inspector" aria-label="Deselect">✕</button>
      </div>
      <div className="ip-filter">
        <div className="ip-search-box">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke={FAINT} strokeWidth="1.5"><circle cx="6" cy="6" r="4.25" /><path d="M9.2 9.2 12.5 12.5" /></svg>
          <input className="ip-search" type="search" placeholder="Filter parameters" aria-label="Filter parameters"
            value={filter} onChange={e => setFilter(e.target.value)}
            onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') { setFilter(''); e.currentTarget.blur() } }} />
        </div>
        <label className="ip-check"><input type="checkbox" checked={animOnly} onChange={e => setAnimOnly(e.target.checked)} />Animated only</label>
      </div>

      <div className="ip-scroll">
        {tab === 'clip' && track && clipCue && clipCueIdx >= 0 && (
          <CueSection track={track} cue={clipCue} cueIdx={clipCueIdx} trackIdx={trackIdx} fps={fps} tcOffset={tcOffset}
            decks={decks} missing={missingCues.has(clipCue.id)} readOnly={readOnly} locked={isLocked(track, show.tracks)} open={cueOpen} onToggle={() => setCueOpen(o => !o)}
            transition={transitionSecs[track.id]} onLayerTab={() => setTabSel({ key: selKey, tab: 'layer' })}
            onUpdateCue={onUpdateCue} onDeleteCue={onDeleteCue} onEditing={setEditingId} />
        )}
        <ParamList
          key={srcKey}
          scope={tab} params={params?.key === srcKey ? params.list : null} note={params?.note} live={live}
          lanes={lanes} clips={tab === 'group' ? undefined : track?.clips} fps={fps} readOnly={readOnly} locked={isLocked(show.tracks[ownerIdx], show.tracks)}
          filter={filter} animOnly={animOnly} selectedLaneId={selectedLaneId} overrides={overrides}
          collapsed={collapsed} onToggleSection={k => setCollapsed(prev => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n })}
          onToggleKey={(info, real) => onToggleKey(ownerIdx, info, real, bindingNow())}
          onEdit={(info, real) => { api.setParamById(info.id, real); onParamEdit(ownerIdx, info, real) }}
          onOpenLane={info => onOpenLane(ownerIdx, info, bindingNow())}
          onReenable={onReenable}
        />
      </div>

      {/* Zavihki obsega spodaj (Gregor, 8. 12.): Clip · Layer · Group */}
      <div className="ip-tabs" role="tablist" aria-label="Parameters of">
        {tabs.map(t => {
          const n = scopeLanesCount(t)
          return (
            <button key={t} role="tab" aria-selected={tab === t} className={`ip-tab${tab === t ? ' on' : ''}`}
              tabIndex={-1} onMouseDown={noFocus} onClick={() => setTabSel({ key: selKey, tab: t })}
              title={t === 'clip' ? (cue ? 'The selected clip\'s parameters and its timeline cue' : 'The clip under the playhead on this layer')
                : t === 'layer' ? 'The layer\'s parameters' : 'The layer group\'s parameters'}>
              {t === 'clip' ? 'Clip' : t === 'layer' ? 'Layer' : 'Group'}
              {n > 0 && <span className="ip-tab-n" style={{ color: t === 'clip' ? CLIP_C : LAYER_C }}>◆ {n}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function PlayheadTc({ fps, offset }: { fps: number; offset: number }) {
  const f = useFrameEvery(250)
  return <span className="mono ip-tc">{framesToSmpte(f + offset, fps)}</span>
}

// ── Seznam parametrov: razdelki kot v Areni ──────────────────────────────────────────

interface Section { key: string; title: string; rank: number; params: PanelParam[] }

// Arenin vrstni red: Video (Master, Opacity, Blend Mode, ...), vir, Transform, efekti po skladu,
// Audio (+ njegovi efekti), Transition, Transport (clip), Dashboard, ostalo (Bypass, Solo ...)
function sectionOf(p: PanelParam, scope: Tab): { key: string; title: string; rank: number } {
  const path = p.ref.path
  const fx = path.find(s => typeof s !== 'string') as { effect: string; instance: number } | undefined
  if (fx) {
    const label = p.group.replace(/^(Clip|Group) · /, '')
    if (path[0] === 'audio') return { key: `afx:${fx.effect}#${fx.instance}`, title: `Audio › ${label}`, rank: 5 }
    if (fx.effect === 'Transform' && fx.instance === 1) return { key: 'fx:Transform#1', title: 'Transform', rank: 2 }
    return { key: `fx:${fx.effect}#${fx.instance}`, title: `Effects › ${label}`, rank: 3 }
  }
  const head = path[0]
  if (head === 'master' || head === 'video') {
    if (path[1] === 'sourceparams') return { key: 'source', title: 'Source', rank: 1 }
    return { key: 'video', title: 'Video', rank: 0 }
  }
  if (head === 'audio') return { key: 'audio', title: 'Audio', rank: 4 }
  if (head === 'transition') return { key: 'transition', title: 'Transition', rank: 6 }
  if (head === 'transport') return { key: 'transport', title: 'Transport', rank: 7 }
  if (head === 'dashboard') return { key: 'dashboard', title: 'Dashboard', rank: 8 }
  return { key: 'other', title: scope === 'clip' ? 'Clip' : scope === 'group' ? 'Group' : 'Layer', rank: 9 }
}
// V razdelku Video najprej Master, Opacity, Blend Mode (kot v Areni), potem ostalo po JSON
const videoRank = (p: PanelParam) => p.ref.path[0] === 'master' ? 0 : p.ref.path[1] === 'opacity' ? 1 : p.ref.path[1] === 'mixer' ? 2 : 3

export function arenaSections(params: PanelParam[], scope: Tab): Section[] {
  const map = new Map<string, Section>()
  for (const p of params) {
    const s = sectionOf(p, scope)
    let sec = map.get(s.key)
    if (!sec) { sec = { ...s, params: [] }; map.set(s.key, sec) }
    sec.params.push(p)
  }
  const out = [...map.values()].sort((a, b) => a.rank - b.rank)   // stabilno: efekti ostanejo po skladu
  const video = out.find(s => s.key === 'video')
  if (video) video.params = video.params.map((p, i) => ({ p, i })).sort((a, b) => videoRank(a.p) - videoRank(b.p) || a.i - b.i).map(x => x.p)
  return out
}

function ParamList({ scope, params, note, live, lanes, clips, fps, readOnly, locked, filter, animOnly, selectedLaneId, overrides, collapsed, onToggleSection, onToggleKey, onEdit, onOpenLane, onReenable }: {
  scope: Tab; locked: boolean   // zaklenjen: fader še vedno nastavi Areno, ključa ne zapiše
  collapsed: Set<string>; onToggleSection: (key: string) => void
  params: PanelParam[] | null; note?: string; live: Record<number, Real>
  lanes: AutomationSubTrack[]; clips?: ClipCue[]; fps: number; readOnly: boolean
  filter: string; animOnly: boolean; selectedLaneId: string | null; overrides: Record<string, number>
  onToggleKey: (p: ParamInfo, real: Real) => void
  onEdit: (p: ParamInfo, real: Real) => void
  onOpenLane: (p: ParamInfo) => void
  onReenable: (ids: string[]) => void
}) {
  // Med držanjem faderja vrednost pride iz roke, ne iz branja Arene
  const [held, setHeld] = useState<Record<number, Real>>({})
  const sections = useMemo(() => params ? arenaSections(params, scope) : [], [params, scope])
  const lanesByRef = useMemo(() => {
    const m = new Map<string, AutomationSubTrack[]>()
    for (const a of lanes) if (a.ref) { const k = refKey(a.ref); m.set(k, [...(m.get(k) ?? []), a]) }
    return m
  }, [lanes])

  if (!params) return <div className="ip-empty">Loading…</div>
  if (!params.length) return <div className="ip-empty">{note ?? 'No parameters: Arena is not answering.'}</div>

  const q = filter.trim().toLowerCase()
  const toggle = onToggleSection
  const hold = (p: ParamInfo, v: Real) => { setHeld(prev => ({ ...prev, [p.id]: v })); onEdit(p, v) }
  const release = (p: ParamInfo) => setHeld(prev => { if (!(p.id in prev)) return prev; const n = { ...prev }; delete n[p.id]; return n })

  let shown = 0
  const body = sections.map(sec => {
    const secMatch = !!q && sec.title.toLowerCase().includes(q)
    const rows = sec.params.filter(p => {
      const anim = !isColor(p) && (lanesByRef.get(refKey(p.ref))?.length ?? 0) > 0
      if (animOnly && !anim) return false
      return !q || secMatch || p.name.toLowerCase().includes(q)
    })
    if (!rows.length) return null
    shown += rows.length
    const animN = sec.params.filter(p => !isColor(p) && lanesByRef.has(refKey(p.ref))).length
    // Filter pokaže zadetke tudi v zaprtem razdelku
    const open = !collapsed.has(sec.key) || !!q || animOnly
    return (
      <div key={sec.key} className="ip-sec">
        <button className="ip-sec-head" tabIndex={-1} onMouseDown={noFocus} onClick={() => toggle(sec.key)} aria-expanded={open}>
          <span className="ip-tri">{open ? '▾' : '▸'}</span>
          <span className="ip-sec-title">{sec.title}</span>
          <span className="ip-sec-count mono">{sec.params.length}</span>
          <span className="ip-flex" />
          {animN > 0 && <span className="ip-sec-anim mono" style={{ color: scope === 'clip' ? CLIP_C : LAYER_C }}>◆ {animN}</span>}
        </button>
        {open && rows.map(p => isColor(p)
          ? <ColorRow key={p.id} p={p} value={String(live[p.id] ?? p.value)} />
          : <ParamRow key={p.id} p={p} val={p.id in held ? held[p.id] : p.id in live ? live[p.id] : p.value as Real}
              lanes={lanesByRef.get(refKey(p.ref))} allLanes={lanes} clips={clips} fps={fps} readOnly={readOnly} locked={locked}
              selectedLaneId={selectedLaneId} overrides={overrides}
              onHold={v => hold(p, v)} onRelease={() => release(p)} onEdit={v => onEdit(p, v)}
              onToggleKey={real => onToggleKey(p, real)} onOpenLane={() => onOpenLane(p)} onReenable={onReenable} />)}
      </div>
    )
  })
  return (
    <div className="ip-list">
      {note && <div className="ip-note">{note}</div>}
      {body}
      {shown === 0 && <div className="ip-empty">{animOnly && !q ? 'Nothing animated here yet: ◇ on a parameter starts its lane.' : 'No parameter matches the filter.'}</div>}
    </div>
  )
}

function ColorRow({ p, value }: { p: ColorParam; value: string }) {
  const css = /^#[0-9a-f]{8}$/i.test(value) ? `#${value.slice(1, 7)}` : value
  return (
    <div className="ip-row" title={`${p.ref.label}\nColour (not automatable) · id ${p.id}`}>
      <div className="ip-line">
        <span className="ip-pname">{p.name}</span>
        <span className="ip-ctl"><span className="ip-swatch" style={{ background: css }} /></span>
        <span className="ip-val mono">{value.slice(0, 7).toUpperCase()}</span>
        <span className="ip-key-spacer" />
      </div>
    </div>
  )
}

function ParamRow({ p, val, lanes, allLanes, clips, fps, readOnly, locked, selectedLaneId, overrides, onHold, onRelease, onEdit, onToggleKey, onOpenLane, onReenable }: {
  p: ParamInfo; val: Real
  lanes: AutomationSubTrack[] | undefined; allLanes: AutomationSubTrack[]; clips?: ClipCue[]; fps: number; readOnly: boolean; locked: boolean
  selectedLaneId: string | null; overrides: Record<string, number>
  onHold: (v: Real) => void; onRelease: () => void; onEdit: (v: Real) => void
  onToggleKey: (real: Real) => void; onOpenLane: () => void; onReenable: (ids: string[]) => void
}) {
  const anim = !!lanes?.length
  const ownerC = p.ref.scope === 'clip' ? CLIP_C : LAYER_C
  const word = p.ref.scope === 'clip' ? 'CLIP' : p.ref.scope === 'group' ? 'GROUP' : 'LAYER'
  const manualIds = anim ? lanes!.filter(a => overrides[a.id] != null).map(a => a.id) : []
  const manual = manualIds.length > 0
  const off = anim && lanes!.every(a => a.enabled === false)
  const sel = anim && !!selectedLaneId && lanes!.some(a => a.id === selectedLaneId)
  const c = manual ? CLIP_C : off ? FAINT : anim ? ownerC : null
  // Druga vrstica: vezava (fiksna / sledi clipu), kosi, točke
  let meta = ''
  if (anim) {
    const l0 = lanes![0]
    const bind = p.ref.scope === 'clip' ? '' : followsClips(l0) ? 'follows clip' : 'fixed'
    const keys = lanes!.reduce((n, a) => n + a.keyframes.length, 0)
    // F3a: kosi clipa si delijo eno stezo: "n parts" šteje kose clipa na layerju
    const parts = p.ref.scope === 'clip' ? (clips ?? []).filter(c => c.clipId === p.ref.clipId).length : lanes!.length
    meta = [bind, parts > 1 ? `${parts} parts` : '', `${keys} ${keys === 1 ? 'key' : 'keys'}`].filter(Boolean).join(' · ')
  }

  let control: React.ReactNode
  if (p.kind === 'range') {
    const min = p.min ?? 0, max = p.max ?? 1
    const num = typeof val === 'number' ? val : min
    const pctV = max > min ? Math.max(0, Math.min(100, ((num - min) / (max - min)) * 100)) : 0
    const step = p.step ? p.step / (p.multiplier ?? 1) : 'any'
    control = (
      <input type="range" className="ip-fader" min={min} max={max} step={step} value={num} disabled={readOnly}
        aria-label={p.name}
        style={{ ['--p' as any]: `${pctV}%`, ['--f' as any]: c ? `color-mix(in srgb, ${c} 55%, transparent)` : '#7a7a79', ['--t' as any]: c ?? '#d0d0d0' }}
        onChange={e => onHold(Number(e.target.value))}
        onPointerUp={e => { onRelease(); e.currentTarget.blur() }} onBlur={onRelease}
        onKeyDown={e => e.stopPropagation()} />
    )
  } else if (p.kind === 'choice') {
    const opts = p.options ?? []
    control = (
      <select className="ip-choice" value={String(val ?? '')} disabled={readOnly} aria-label={p.name}
        onChange={e => onEdit(e.target.value)} onKeyDown={e => e.stopPropagation()}>
        {!opts.includes(String(val)) && <option value={String(val ?? '')}>{String(val ?? '\u2014')}</option>}
        {opts.map(o => <option key={o} value={o}>{o}</option>)}
      </select>
    )
  } else {
    control = (
      <button className={`ip-bool${val ? ' on' : ''}`} aria-pressed={!!val} disabled={readOnly} aria-label={p.name}
        tabIndex={-1} onMouseDown={noFocus} onClick={() => onEdit(!val)}>{val ? 'On' : 'Off'}</button>
    )
  }

  return (
    <div className={`ip-row${anim ? ' anim' : ''}${manual ? ' manual' : ''}${sel ? ' sel' : ''}`}
      title={`${p.ref.label}\nRight-click: open its automation lane`}
      onContextMenu={e => { e.preventDefault(); onOpenLane() }}>
      <div className="ip-line">
        <span className="ip-pname" title={`${p.ref.label} · ${p.valuetype} · id ${p.id}`}>{p.name}</span>
        <span className="ip-ctl">{control}</span>
        {p.kind === 'range' ? <ValueField p={p} val={val} color={c} readOnly={readOnly} onCommit={onEdit} /> : <span className="ip-val" />}
        <KeyButton p={p} val={val} lanes={lanes} allLanes={allLanes} clips={clips} fps={fps} color={c} readOnly={readOnly || locked} onToggle={onToggleKey} />
      </div>
      {anim && (
        <div className="ip-line2">
          <span className="ip-badge" style={{ color: ownerC, boxShadow: `inset 0 0 0 1px ${ownerC}` }}>{word}</span>
          {meta && <span className="ip-meta">{meta}</span>}
          {off && <span className="ip-badge ip-off">OFF</span>}
          {manual && <span className="ip-badge ip-manual">MANUAL</span>}
          <span className="ip-flex" />
          {manual && (
            <button className="ip-tool ip-back" tabIndex={-1} onMouseDown={noFocus} disabled={readOnly}
              onClick={() => onReenable(manualIds)} title="Back to timeline: the lane plays again">↺ Back</button>
          )}
          <button className={`ip-tool${sel ? ' sel' : ''}`} tabIndex={-1} onMouseDown={noFocus} onClick={onOpenLane}
            title="Show the lane on the timeline">{sel ? 'Selected' : 'Lane ›'}</button>
        </div>
      )}
    </div>
  )
}

/** Vrednost v Areninih enotah; klik = vpis (Enter potrdi, Esc prekliče). */
function ValueField({ p, val, color, readOnly, onCommit }: { p: ParamInfo; val: Real; color: string | null; readOnly: boolean; onCommit: (v: number) => void }) {
  const [text, setText] = useState<string | null>(null)
  const cancelRef = useRef(false)
  const shown = formatValue('range', normalize(p, val), p, undefined, p.suffix)
  const m = p.multiplier ?? 1
  const commit = () => {
    if (cancelRef.current) { cancelRef.current = false; setText(null); return }
    if (text == null) return
    const num = text.replace(',', '.').match(/[-\u2212]?\d+(\.\d+)?|[-\u2212]?\.\d+/)?.[0]
    setText(null)
    if (!num) return   // ni število: vrednost ostane (prej je šla v Areno 0)
    const n = Number(num.replace('\u2212', '-'))
    const real = Math.max(p.min ?? 0, Math.min(p.max ?? 1, n / m))
    if (real !== val) onCommit(real)
  }
  if (text != null) {
    return (
      <input className="ip-val ip-val-edit mono" value={text} autoFocus spellCheck={false} aria-label={`${p.name} value`}
        onFocus={e => e.currentTarget.select()}
        onChange={e => setText(e.target.value)} onBlur={commit}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.key === 'Enter') { e.preventDefault(); commit(); cancelRef.current = true; e.currentTarget.blur() }
          else if (e.key === 'Escape') { e.preventDefault(); cancelRef.current = true; e.currentTarget.blur() }
        }} />
    )
  }
  const decimals = displayDecimals(p, (p.suffix ?? '').trim())
  return (
    <button className="ip-val mono" style={color ? { color } : undefined} disabled={readOnly} tabIndex={-1}
      title={`${shown} · range ${formatValue('range', 0, p, undefined, p.suffix)} to ${formatValue('range', 1, p, undefined, p.suffix)}\nClick to type a value`}
      onMouseDown={noFocus}
      onClick={() => { cancelRef.current = false; setText(typeof val === 'number' ? (val * m).toFixed(decimals) : '') }}>{shown}</button>
  )
}

// ◆: edini del vrstice, ki sledi playheadu (10× na sekundo dovolj), zato se seznam ne riše s sličicami.
// Neanimiran: ◇ siv (naredi stezo in točko); animiran: v barvi lastnika, poln na točki pod playheadom.
function KeyButton({ p, val, lanes, allLanes, clips, fps, color, readOnly, onToggle }: {
  p: ParamInfo; val: Real; lanes: AutomationSubTrack[] | undefined; allLanes: AutomationSubTrack[]; clips?: ClipCue[]; fps: number
  color: string | null; readOnly: boolean; onToggle: (real: Real) => void
}) {
  if (!lanes?.length) {
    return (
      <button className="ip-key" tabIndex={-1} onMouseDown={noFocus} disabled={readOnly} onClick={() => onToggle(val)}
        aria-label={`Animate ${p.name}`} title={`Animate ${p.name}: add a lane and a key at the playhead`}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="M6 1L11 6L6 11L1 6Z" fill="none" stroke="#b0b0b0" strokeWidth="1.4" strokeLinejoin="round" /></svg>
      </button>
    )
  }
  return <AnimatedKey p={p} val={val} allLanes={allLanes} clips={clips} fps={fps} color={color ?? LAYER_C} readOnly={readOnly} onToggle={onToggle} />
}

function AnimatedKey({ p, val, allLanes, clips, fps, color, readOnly, onToggle }: {
  p: ParamInfo; val: Real; allLanes: AutomationSubTrack[]; clips?: ClipCue[]; fps: number; color: string; readOnly: boolean
  onToggle: (real: Real) => void
}) {
  const frame = useFrameEvery(100)
  // Steza kosa pod playheadom (F1), ne prva steza istega parametra
  const at = laneIndexAt({ automations: allLanes, clips }, p.ref, frame, fps)
  const lane = at >= 0 ? allLanes[at] : undefined
  const kfs = lane ? frameKeyframes(lane.keyframes, fps, t => smpteToFrames(t, fps)) : []
  const i = lowerBound(kfs, frame)
  const onKey = i < kfs.length && kfs[i].frame === frame
  return (
    <button className="ip-key anim" tabIndex={-1} onMouseDown={noFocus} disabled={readOnly} onClick={() => onToggle(val)}
      style={{ boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 60%, transparent)` }}
      aria-label={onKey ? 'Remove the key at the playhead' : 'Add a key at the playhead'}
      title={onKey ? 'Remove the key at the playhead' : 'Add a key at the playhead'}>
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="M6 1L11 6L6 11L1 6Z" fill={onKey ? color : 'none'} stroke={color} strokeWidth="1.4" strokeLinejoin="round" /></svg>
    </button>
  )
}

// ── Kos na časovnici (zavihek Clip): začetek, dolžina, sledenje, prehod, trim, deck ────

function CueSection({ track, cue, cueIdx, trackIdx, fps, tcOffset, decks, missing, readOnly, locked, open, onToggle, transition, onLayerTab, onUpdateCue, onDeleteCue, onEditing }: {
  track: LayerTrack; cue: ClipCue; cueIdx: number; trackIdx: number; fps: number; tcOffset: number
  decks: DeckInfo[]; missing: boolean; readOnly: boolean; locked: boolean; open: boolean; onToggle: () => void
  transition: number | undefined; onLayerTab: () => void
  onUpdateCue: (ti: number, ci: number, u: Partial<ClipCue>, cueId?: string) => void
  onDeleteCue: (ti: number, ci: number) => void
  onEditing?: (cueId: string | null) => void   // vpis v Start / Length: drži ta clip v panelu
}) {
  const [delArmed, setDelArmed] = useState(false)
  const editing = (on: boolean) => onEditing?.(on ? cue.id : null)
  useEffect(() => { setDelArmed(false) }, [cue.id])
  const durFrame = smpteToFrames(cue.duration, fps)
  const startFrame = smpteToFrames(cue.time, fps)
  const setDur = (f: number) => onUpdateCue(trackIdx, cueIdx, { duration: framesToSmpte(Math.max(0, f), fps) }, cue.id)
  const ro = readOnly || locked
  const row = (label: string, body: React.ReactNode, title?: string) => (
    <div className="ip-frow" title={title}><span className="ip-lbl">{label}</span><span className="ip-fbody">{body}</span></div>
  )
  const deck = (() => {
    const d = deckOfCue(decks, cue)
    if (cue.deckIndex === undefined && cue.deckId === undefined)
      return <span className="ip-fval" title="Older cue: fires on whichever deck Resolume shows">Current deck</span>
    // Brez povezave z Areno seznama deckov ni: to ni manjkajoč deck
    if (!decks.length)
      return <span className="ip-fval" title="Resolume is not connected: the deck can't be checked">D{cue.deckIndex ?? '?'} · {cue.deckName ?? 'deck'} · offline</span>
    return (
      <span className={`ip-fval deck-val ${d ? '' : 'missing'}`} style={{ ['--deck-color' as any]: d?.color ?? 'var(--danger)' }}
        title={d ? `Fires from deck ${d.index} (${d.name}); the app switches to it when needed` : 'This deck no longer exists in Resolume'}>
        <span className="deck-dot" />D{d?.index ?? cue.deckIndex} · {d?.name ?? cue.deckName ?? 'missing'}
      </span>
    )
  })()
  const ms = mediaStartOf(cue)
  return (
    <div className="ip-cue">
      <button className="ip-sec-head ip-cue-head" tabIndex={-1} onMouseDown={noFocus} onClick={onToggle} aria-expanded={open}>
        <span className="ip-tri">{open ? '▾' : '▸'}</span>
        <span className="ip-sec-title">Timeline cue</span>
        <span className="ip-sec-count mono">{framesToSmpte(smpteToFrames(cue.time, fps) + tcOffset, fps)}</span>
        <span className="ip-flex" />
        {missing && <span className="ip-badge ip-missing" title="The slot is empty in Arena: the cue fires nothing">EMPTY</span>}
      </button>
      {open && (
        <div className="ip-cue-body">
          {/* Ista osnova kot ravnilo TC in ura (F6, N8): timecode; čas v pesmi samo z oznako */}
          {/* Začetek se vpiše kot dolžina (prej je bil videti kot polje, tipke pa so šle v bližnjice,
              Enter = GO). Nov začetek = premik clipa, ista pot kot vlečenje (App handleUpdateCue). */}
          {row('Start', <span className="ip-stack">
            <TcField key={cue.id} frames={startFrame + tcOffset} fps={fps} disabled={ro} label="Start (timecode)" live={false} onEditing={editing}
              onChange={f => {
                // Pred začetkom timelinea ni prostora: kratek vpis (1:30:00) pri začetnem TC 01:00:00:00
                // bi sicer tiho premaknil clip na začetek pesmi (pregled 22. 12.)
                if (f < tcOffset) { infoStore.flash(`Start not changed: the timeline starts at ${framesToSmpte(tcOffset, fps)}. Type the full timecode.`); return }
                const t = f - tcOffset
                if (t !== startFrame) onUpdateCue(trackIdx, cueIdx, { time: framesToSmpte(t, fps) }, cue.id)
              }} />
            {tcOffset > 0 && <span className="ip-fsub mono">in the song {cue.time}</span>}</span>,
            'Type the timecode, Enter moves the clip (a clip it lands on gives way, as when dragging). Up / down arrows: 1 frame, with Shift 1 s, then Enter.')}
          {row('Length', <>
            <TcField key={cue.id} frames={durFrame} fps={fps} disabled={ro} onChange={setDur} onEditing={editing} />
            <span className="ip-flex" />
            <span className="ip-pair">
              <button className="btn ip-sq" tabIndex={-1} onMouseDown={noFocus} disabled={ro || durFrame === 0} onClick={() => setDur(durFrame - 1)} title="-1 frame" aria-label="Shorter">{'\u2212'}</button>
              <button className="btn ip-sq" tabIndex={-1} onMouseDown={noFocus} disabled={ro} onClick={() => setDur(durFrame + 1)} title="+1 frame" aria-label="Longer">+</button>
            </span>
            {durFrame === 0 && <span className="chip next" title="Length 0: trigger only, no automatic release">Trigger</span>}
          </>)}
          {row('Follow playhead', <span className="ip-stack">
            <label className="ip-check"><input type="checkbox" checked={cue.follow !== false} disabled={ro}
              onChange={e => onUpdateCue(trackIdx, cueIdx, { follow: e.target.checked ? undefined : false })} />{cue.follow !== false ? 'On' : 'Off'}</label>
            <span className="ip-fsub">{cue.follow !== false ? 'Video time follows locate and scrub' : 'Runs free in Arena (⟳ on the timeline)'}</span>
          </span>, 'On: Stop pauses the clip on the playhead\'s frame, Play and scrubbing move it. Off: it runs free in Resolume (backgrounds, loops).')}
          {row('Transition', <>
            <span className="ip-fld mono">{transition !== undefined ? `${transition} s` : '\u2014'}</span>
            <span className="ip-fsub ip-inline">Arena layer</span>
            <span className="ip-flex" />
            <button className="ip-tool" tabIndex={-1} onMouseDown={noFocus} onClick={onLayerTab} title="The layer's Transition parameters">Layer ›</button>
          </>, 'The layer transition in Arena: set it on the Layer tab (Transition) or in the layer header')}
          {(() => {
            // Lastni prehod reza (ClipCue.xfade): vrstica samo, kjer je pred clipom na layerju tik ob
            // njem drug clip (isto pravilo kot engine in platno), ali ko ima clip vrednost od prej
            const toF = (t: string) => smpteToFrames(t, fps)
            const prev = cutBefore(track.clips.length, k => toF(track.clips[k].time), k => toF(track.clips[k].duration), cueIdx)
            const isCut = prev >= 0 && !continuesFrom(track.clips[prev], cue, toF)
            if (!isCut && cue.xfade === undefined) return null
            return row('Crossfade in', <>
              <span className="ip-fld mono">{cue.xfade === undefined ? 'Layer' : cue.xfade === 0 ? 'Off' : `${Math.min(cue.xfade / fps, XFADE_MAX_S).toFixed(2)} s`}</span>
              <span className="ip-fsub ip-inline">{!isCut ? 'no clip right before it' : cue.xfade === undefined ? 'layer transition' : 'this cut only'}</span>
              <span className="ip-flex" />
              {cue.xfade !== undefined && <button className="ip-tool" tabIndex={-1} onMouseDown={noFocus} disabled={ro}
                onClick={() => onUpdateCue(trackIdx, cueIdx, { xfade: undefined })} title="Back to the layer transition for this cut">Layer</button>}
            </>, 'How long Resolume blends the clip before this one into it at this cut. Set it with the handle in the clip\'s bottom left corner on the timeline or in the clip menu (right-click). It applies when the playhead plays over the cut; a locate uses the layer transition.')
          })()}
          {row('Release', <label className="ip-check"><input type="checkbox" checked={cue.release} disabled={ro}
            onChange={e => onUpdateCue(trackIdx, cueIdx, { release: e.target.checked })} />{cue.release ? 'On' : 'Off'}</label>)}
          {row('Trim', <div className="seg">
            {(['loop', 'edit'] as const).map(m => (
              <button key={m} className={`seg-btn${(cue.trim ?? 'loop') === m ? ' on' : ''}`} disabled={ro} tabIndex={-1} onMouseDown={noFocus}
                onClick={() => onUpdateCue(trackIdx, cueIdx, trimModeFields(m))}>{m === 'loop' ? 'Loop' : 'Edit'}</button>
            ))}
          </div>, 'Loop: the clip always starts at the media\'s start (VJ loops). Edit: like an editor, trimming the start or splitting cuts into the media.')}
          {cue.trim === 'edit' && (() => {
            const mediaMs = Number(knownClip(cue.clipId)?.video?.fileinfo?.duration_ms ?? 0)
            const max = Math.max(ms, mediaMs > 0 ? Math.floor(mediaMs / 1000 * fps) - 1 : Math.max(durFrame, fps * 10))
            const set = (f: number) => onUpdateCue(trackIdx, cueIdx, { mediaStart: Math.max(0, Math.min(max, Math.round(f))) || undefined })
            return row('Media start', <>
              <span className="ip-fld mono">{framesToSmpte(ms, fps)}</span>
              <span className="ip-flex" />
              <span className="ip-pair">
                <button className="btn ip-sq" tabIndex={-1} onMouseDown={noFocus} disabled={ro || ms === 0} onClick={() => set(ms - 1)} title="-1 frame" aria-label="Earlier">{'\u2212'}</button>
                <button className="btn ip-sq" tabIndex={-1} onMouseDown={noFocus} disabled={ro || ms >= max} onClick={() => set(ms + 1)} title="+1 frame" aria-label="Later">+</button>
              </span>
            </>, 'Where the clip starts in its media: the picture at the clip\'s start on the timeline')
          })()}
          {row('Deck', <span className="ip-stack">{deck}<span className="ip-fsub">{track.name}, clip slot {cue.clipIndex}{missing ? ' · empty in Arena' : ''}</span></span>)}
          <div className="ip-cue-actions">
            <button className="btn ip-fire" tabIndex={-1} onMouseDown={noFocus} disabled={missing} title={missing ? 'The slot is empty in Arena' : 'Fire the clip in Arena now'}
              onClick={() => api.fireClip(cue, track.resolumeLayerIndex)}><span className="ip-fire-tri">▶</span>Fire</button>
            <span className="ip-flex" />
            {/* Brisanje: dva klika */}
            <button className={`btn ip-del${delArmed ? ' armed' : ''}`} tabIndex={-1} onMouseDown={noFocus} disabled={ro}
              onClick={() => { if (delArmed) onDeleteCue(trackIdx, cueIdx); else setDelArmed(true) }}
              onMouseLeave={() => setDelArmed(false)}
              title="Delete this clip from the timeline (two clicks)">{delArmed ? 'Confirm delete' : 'Delete clip'}</button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Polje za timecode: vpiši (1:30:00 = 00:01:30:00, deli se štejejo z desne), Enter ali izhod
 *  potrdi, Esc prekliče, ↑/↓ ±1 sličica, ⇧↑/↓ ±1 s. */
function TcField({ frames, fps, disabled, label = 'Length (timecode)', live = true, onChange, onEditing }: {
  frames: number; fps: number; disabled?: boolean; label?: string
  live?: boolean   // false: ↑/↓ samo spremenita vpis, clip se spremeni ob Enter ali izhodu (Start)
  onChange: (f: number) => void
  onEditing?: (on: boolean) => void
}) {
  const shown = framesToSmpte(frames, fps)
  const [text, setText] = useState<string | null>(null)
  const cancelRef = useRef(false)   // Esc: blur ne sme potrditi vpisa
  // Polje, ki izgine, ko ima fokus (zapre se razdelek, zamenja zavihek ali izbriše clip; ti gumbi
  // fokusa ne vzamejo), ne dobi blur: zaklep clipa v panelu se sprosti tu (tretji pregled 22. 12.)
  const focusedRef = useRef(false)
  const onEditingRef = useRef(onEditing)
  onEditingRef.current = onEditing
  useEffect(() => () => { if (focusedRef.current) onEditingRef.current?.(false) }, [])
  // Polje, ki postane onemogočeno, ko ima fokus (zaklep layerja), blur ne dobi vedno: tudi tu (končni pregled)
  useEffect(() => { if (disabled && focusedRef.current) { focusedRef.current = false; onEditingRef.current?.(false) } }, [disabled])
  const parse = (t: string): number | null => {
    const parts = t.trim().split(/[:;.]/).filter(p => p !== '').map(Number)
    if (!parts.length || parts.length > 4 || parts.some(n => !Number.isFinite(n) || n < 0)) return null
    const [ff = 0, ss = 0, mm = 0, hh = 0] = [...parts].reverse()
    return Math.round((hh * 3600 + mm * 60 + ss) * fps + ff)
  }
  const commit = () => {
    if (cancelRef.current) { cancelRef.current = false; setText(null); return }
    if (text == null) return
    const f = parse(text)
    setText(null)
    if (f != null && f !== frames) onChange(f)
  }
  return (
    <input className="ip-fld ip-tcin mono" value={text ?? shown} disabled={disabled} spellCheck={false}
      aria-label={label}
      onFocus={e => { setText(shown); e.currentTarget.select(); focusedRef.current = true; onEditing?.(true) }}
      onChange={e => setText(e.target.value)}
      onBlur={() => { commit(); focusedRef.current = false; onEditing?.(false) }}
      onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Enter') { e.preventDefault(); commit(); cancelRef.current = true; e.currentTarget.blur() }
        else if (e.key === 'Escape') { e.preventDefault(); cancelRef.current = true; e.currentTarget.blur() }
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          const d = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? fps : 1)
          const f = Math.max(0, (parse(text ?? shown) ?? frames) + d)
          setText(framesToSmpte(f, fps)); if (live) onChange(f)
        }
      }} />
  )
}

