import { useMemo, useState } from 'react'
import type { Track, LayerTrack, GroupTrack, AutomationSubTrack, LaneKind, ClipCue } from '../../../shared/show'
import { frameKeyframes, sampleLane } from '../../../shared/automation'
import { followsCue } from '../../../shared/clipLanes'
import type { LaneStatusMap } from '../laneStatus'
import { displayOrder } from '../trackOrder'
import { smpteToFrames } from './timeUtils'
import { OWNER_STYLE, DIM_COLOR, laneOwner, bindingText, aLaneIndex, laneDisplayName } from '../autoLook'

// Pregled avtomatizacij (zavihek Automation v doku, F3b: pregled in navigator). Vse steze showa po
// skupinah in layerjih v vrstnem redu časovnice, ena vrstica na stezo: značka lastnika, ime,
// vezava in kosi, število točk, OFF / MANUAL / skrita, mini krivulja v slogu lastnika (polna,
// črtkana, pikčasta). Klik = pokaži in izberi stezo; ⌥-klik = krivulja načina A tega layerja.

const SPARK_W = 96, SPARK_H = 24, SPARK_N = 64

// Mini krivulja: enkrat na array točk (točke se nikoli ne spreminjajo na mestu). Parameter clipa
// samo nad svojimi kosi (vmes nič, kot na platnu).
const sparkCache = new WeakMap<object, { end: number; fps: number; clips: ClipCue[] | null; d: string }>()
function sparkPath(a: AutomationSubTrack, fps: number, end: number, clips: ClipCue[] | null): string {
  const hit = sparkCache.get(a.keyframes)
  if (hit && hit.end === end && hit.fps === fps && hit.clips === clips) return hit.d
  const kind: LaneKind = a.kind ?? 'range'
  const kfs = frameKeyframes(a.keyframes, fps, t => smpteToFrames(t, fps))
  const spans = clips ? clips.filter(c => followsCue(a, c)).map(c => {
    const s = smpteToFrames(c.time, fps)
    return [s, s + Math.max(1, smpteToFrames(c.duration, fps))]
  }) : null
  let d = '', pen = false
  if (kfs.length && end > 0) {
    for (let i = 0; i <= SPARK_N; i++) {
      const f = (i / SPARK_N) * end
      const s = sampleLane(kfs, f, kind)
      if (!s || (spans && !spans.some(([p, q]) => f >= p && f <= q))) { pen = false; continue }
      const x = (i / SPARK_N) * SPARK_W, y = 2 + (SPARK_H - 4) * (1 - Math.max(0, Math.min(1, s.value)))
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`
      pen = true
    }
  }
  sparkCache.set(a.keyframes, { end, fps, clips, d })
  return d
}

interface Block { ti: number; t: LayerTrack | GroupTrack; tag: string; isGroup: boolean; member: boolean }

export function AutomationPanel({ tracks, fps, endFrame, laneStatus, overrides, readOnly, selectedLaneId, onReveal, onSelectLane, onChooseALane, onReenable, onClose }: {
  tracks: Track[]
  fps: number
  endFrame: number                    // konec timelinea (za mini krivulje)
  laneStatus: LaneStatusMap
  overrides: Record<string, number>
  readOnly: boolean
  selectedLaneId?: string | null
  onReveal: (trackIdx: number, autoIdx: number) => void
  onSelectLane?: (trackIdx: number, laneId: string) => void
  onChooseALane?: (trackIdx: number, laneId: string) => void
  onReenable: (ids: string[]) => void
  onClose: () => void
}) {
  const [filter, setFilter] = useState('')
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const blocks = useMemo<Block[]>(() => displayOrder(tracks).flatMap(ti => {
    const t = tracks[ti]
    if (t.type !== 'layer' && t.type !== 'group') return []
    const lt = t as LayerTrack | GroupTrack
    const isGroup = t.type === 'group'
    if (!lt.automations.length && !isGroup) return []
    const tag = isGroup ? `G${(t as GroupTrack).resolumeGroupIndex || '-'}` : `L${(t as LayerTrack).resolumeLayerIndex || '-'}`
    return [{ ti, t: lt, tag, isGroup, member: !isGroup && (t as LayerTrack).groupId !== undefined }]
  }).filter(b => !b.isGroup || b.t.automations.length || tracks.some(x => x.type === 'layer' && (x as LayerTrack).groupId === (b.t as GroupTrack).resolumeGroupId && (x as LayerTrack).automations.length)), [tracks])
  const total = blocks.reduce((n, g) => n + g.t.automations.length, 0)
  const ovrIds = Object.keys(overrides)
  const tokens = filter.toLowerCase().split(/\s+/).filter(Boolean)
  const toggleFold = (id: string) => setFolded(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })

  return (
    <div className="clip-browser auto-panel">
      <div className="browser-header">
        <span className="browser-title">{total} {total === 1 ? 'lane' : 'lanes'}</span>
        <button className="btn ghost browser-icon" title="Close" onClick={onClose}>✕</button>
      </div>
      {ovrIds.length > 0 && !readOnly && (
        <div className="ap-manual">
          <span className="ah-chip manual">MANUAL</span>
          <span className="ap-manual-text">{ovrIds.length} taken over</span>
          <button className="ah-back" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => onReenable(ovrIds)}
            title="These parameters were changed by hand in Arena and the timeline no longer sends them. Click to hand them all back to the timeline.">↺ Back to timeline</button>
        </div>
      )}
      <div className="ap-filter">
        <input className="ap-filter-input" placeholder="Filter lanes" value={filter} spellCheck={false}
          onChange={e => setFilter(e.target.value)} onKeyDown={e => e.stopPropagation()} />
      </div>
      <div className="browser-body">
        {!blocks.length && (
          <div className="browser-msg">No automation yet.{'\n'}Add one with + on a layer, or ◇ next to a parameter in the inspector.</div>
        )}
        {blocks.map(({ ti, t, tag, isGroup, member }) => {
          const fold = folded.has(t.id) && !tokens.length
          const aIdx = aLaneIndex(t)
          const lanes = t.automations.map((a, ai) => ({ a, ai })).filter(({ a }) =>
            !tokens.length || tokens.every(k => `${t.name} ${a.ref?.label ?? a.name}`.toLowerCase().includes(k)))
          if (tokens.length && !lanes.length) return null
          return (
            <div key={t.id} className={`ap-group${member ? ' member' : ''}${isGroup ? ' is-group' : ''}`}
              style={{ ['--layer-color' as any]: t.color ?? (isGroup ? 'var(--group-none)' : 'var(--bg-splitter)') }}>
              <button className="ap-group-head" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => toggleFold(t.id)}
                title={fold ? 'Show its lanes' : 'Fold'}>
                <span className="ap-tri">{fold ? '▸' : '▾'}</span>
                <span className="ap-tag mono">{tag}</span><span className="ap-group-name">{t.name}</span>
                <span className="ap-count">{t.automations.length}</span>
              </button>
              {!fold && lanes.map(({ a, ai }) => {
                const owner = laneOwner(a, isGroup)
                const st = OWNER_STYLE[owner]
                const ovr = overrides[a.id] != null
                const off = a.enabled === false
                const broken = laneStatus[a.id]?.state === 'broken'
                const clips = owner === 'clip' && !isGroup ? (t as LayerTrack).clips : null
                const d = sparkPath(a, fps, endFrame, clips)
                const n = a.keyframes.length
                const name = laneDisplayName(a, owner)
                return (
                  <button key={a.id} tabIndex={-1} onMouseDown={e => e.preventDefault()}
                    className={`ap-row${off ? ' off' : ''}${ovr ? ' ovr' : ''}${broken ? ' broken' : ''}${a.id === selectedLaneId ? ' sel' : ''}`}
                    style={{ ['--own' as any]: st.color }}
                    title={`${a.ref?.label ?? a.name}\nClick: show and select this lane · ⌥-click: draw it over the clips in Automation mode (A)`}
                    onClick={e => {
                      if (e.altKey) { onChooseALane?.(ti, a.id); return }
                      onReveal(ti, ai)
                      onSelectLane?.(ti, a.id)
                    }}>
                    <span className="ah-badge">{st.word}</span>
                    <span className="ap-text">
                      <span className="ap-name">{broken && '✕ '}{name}{ai === aIdx && <span className="ap-a" title="Drawn over the clips in Automation mode (A)"> ◆A</span>}</span>
                      <span className="ap-sub">
                        <span>{bindingText(isGroup ? null : t as LayerTrack, a, isGroup)} · {n ? `${n} ${n === 1 ? 'key' : 'keys'}` : 'no keys'}</span>
                        {a.visible === false && <span className="ap-chip">hidden</span>}
                        {off && <span className="ah-chip off">OFF</span>}
                        {ovr && <span className="ah-chip manual">MANUAL</span>}
                      </span>
                    </span>
                    <svg className="ap-spark" width={SPARK_W} height={SPARK_H} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} aria-hidden="true">
                      {d && <path d={d} fill="none" stroke={off || ovr || broken ? DIM_COLOR : st.color} strokeWidth={Math.min(st.width, 1.5)} strokeDasharray={owner === 'layer' ? '4 3' : owner === 'group' ? '1.5 2' : undefined} />}
                    </svg>
                  </button>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}
