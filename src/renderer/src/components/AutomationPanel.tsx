import { useMemo } from 'react'
import type { Track, LayerTrack, GroupTrack, AutomationSubTrack, LaneKind } from '../../../shared/show'
import { frameKeyframes, sampleLane } from '../../../shared/automation'
import type { LaneStatusMap } from '../laneStatus'
import { displayOrder } from '../trackOrder'
import { smpteToFrames } from './timeUtils'

// Pregled avtomatizacij (desni panel, izmenično s CLIPS): vse krivulje showa po layerjih, v
// vrstnem redu kot na časovnici. Vsaka vrstica ima mini krivuljo čez cel timeline, število točk
// in stanje (OFF, MANUAL, pokvarjena). Klik odpre stezo na časovnici. Kot "U" v After Effects:
// takoj se vidi, kaj se v skladbi spreminja, brez odpiranja vsakega layerja posebej.

const SPARK_W = 84, SPARK_H = 24, SPARK_N = 64

// Mini krivulja na seznam točk: enkrat na array točk (točke se nikoli ne spreminjajo na mestu)
const sparkCache = new WeakMap<object, { end: number; fps: number; d: string }>()
function sparkPath(a: AutomationSubTrack, fps: number, end: number): string {
  const hit = sparkCache.get(a.keyframes)
  if (hit && hit.end === end && hit.fps === fps) return hit.d
  const kind: LaneKind = a.kind ?? 'range'
  const kfs = frameKeyframes(a.keyframes, fps, t => smpteToFrames(t, fps))
  let d = ''
  if (kfs.length && end > 0) {
    for (let i = 0; i <= SPARK_N; i++) {
      const f = (i / SPARK_N) * end
      const s = sampleLane(kfs, f, kind)
      if (!s) continue
      const x = (i / SPARK_N) * SPARK_W, y = 2 + (SPARK_H - 4) * (1 - Math.max(0, Math.min(1, s.value)))
      d += `${d ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`
    }
  }
  sparkCache.set(a.keyframes, { end, fps, d })
  return d
}

export function AutomationPanel({ tracks, fps, endFrame, laneStatus, overrides, readOnly, onReveal, onReenable, onShowAnimated, onCollapseAll, onClose }: {
  tracks: Track[]
  fps: number
  endFrame: number                    // konec timelinea (za mini krivulje)
  laneStatus: LaneStatusMap
  overrides: Record<string, number>
  readOnly: boolean
  onReveal: (trackIdx: number, autoIdx: number) => void
  onReenable: (ids: string[]) => void
  onShowAnimated: () => void
  onCollapseAll: () => void
  onClose: () => void
}) {
  const groups = useMemo(() => displayOrder(tracks).flatMap(ti => {
    const t = tracks[ti]
    if (t.type !== 'layer' && t.type !== 'group') return []
    const lt = t as LayerTrack | GroupTrack
    if (!lt.automations.length) return []
    const tag = t.type === 'layer' ? `L${(t as LayerTrack).resolumeLayerIndex || '-'}` : `G${(t as GroupTrack).resolumeGroupIndex || '-'}`
    return [{ ti, t: lt, tag }]
  }), [tracks])
  const total = groups.reduce((n, g) => n + g.t.automations.length, 0)
  const ovrIds = Object.keys(overrides)

  return (
    <div className="clip-browser auto-panel">
      <div className="browser-header">
        <span className="browser-title">Automation · {total}</span>
        <button className="btn ghost browser-icon" title="Close" onClick={onClose}>✕</button>
      </div>
      <div className="auto-panel-tools">
        <button className="btn ghost" tabIndex={-1} onMouseDown={e => e.preventDefault()} title="Open the lanes of every layer that has keyframes, close the rest (U)" onClick={onShowAnimated}>Show animated <span className="kbd">U</span></button>
        <button className="btn ghost" tabIndex={-1} onMouseDown={e => e.preventDefault()} title="Close every automation lane (⇧U)" onClick={onCollapseAll}>Close all</button>
      </div>
      {ovrIds.length > 0 && !readOnly && (
        <button className="auto-panel-manual" onClick={() => onReenable(ovrIds)}
          title="These parameters were changed by hand in Resolume and the timeline no longer sends them. Click to hand them all back to the timeline.">
          MANUAL · {ovrIds.length} taken over in Resolume <span>↺ Re-enable all</span>
        </button>
      )}
      <div className="browser-body">
        {!groups.length && (
          <div className="browser-msg">No automation yet.{'\n'}Add one with + on a layer, or ◇ next to a parameter in the inspector.</div>
        )}
        {groups.map(({ ti, t, tag }) => (
          <div key={t.id} className="ap-group" style={{ ['--layer-color' as any]: t.color ?? 'var(--bg-splitter)' }}>
            <div className="ap-group-head"><span className="lane-num">{tag}</span><span className="ap-group-name">{t.name}</span></div>
            {t.automations.map((a, ai) => {
              const st = laneStatus[a.id]
              const ovr = overrides[a.id] != null
              const off = a.enabled === false
              const broken = st?.state === 'broken'
              const d = sparkPath(a, fps, endFrame)
              const n = a.keyframes.length
              const label = a.ref?.label ?? a.name
              return (
                <button key={a.id} tabIndex={-1} onMouseDown={e => e.preventDefault()} className={`ap-row${off ? ' off' : ''}${ovr ? ' ovr' : ''}${broken ? ' broken' : ''}`}
                  title={`${label}\nClick: show this lane on the timeline`}
                  onClick={() => onReveal(ti, ai)}>
                  <span className="ap-text">
                    <span className="ap-name">{broken && '✕ '}{label}</span>
                    <span className="ap-sub">
                      {n ? `${n} ${n === 1 ? 'key' : 'keys'}` : 'no keys'}
                      {t.type === 'layer' && (a.layerBound ? ' · on timeline' : ' · follows clip')}
                      {off && ' · OFF'}
                      {ovr && ' · MANUAL'}
                      {a.visible === false && ' · hidden'}
                    </span>
                  </span>
                  <svg className="ap-spark" width={SPARK_W} height={SPARK_H} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} aria-hidden="true">
                    <line x1="0" x2={SPARK_W} y1={SPARK_H - 2} y2={SPARK_H - 2} className="ap-spark-base" />
                    {d && <path d={d} className="ap-spark-line" />}
                  </svg>
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}
