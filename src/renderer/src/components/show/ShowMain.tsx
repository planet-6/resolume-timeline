import type { Show } from '../../../../shared/show'
import type { RundownEntry } from '../../../../shared/concert'
import type { LaneStatusMap } from '../../laneStatus'
import { useFrameEvery } from '../../frameStore'
import { formatBarBeat, frameToBarBeat, tempoOf, type Tempo } from '../../grid'
import { showModelOf } from '../../showModel'
import { framesToSmpte } from '../timeUtils'
import { BreakStrip, EMPTY_MODEL, LayerNow, RundownList, SectionStrip, useLayerWeights } from './ShowView'
import { Radar } from './Radar'
import { ShowColumn } from './ShowColumn'
import { useMedia, useShowSize } from './view'

// SHOW v slogu Desktop (F4a): pod kontrolnim pasom in vrstico zdravja minimalna slika timelinea
// namesto stez urejevalnika: trak odsekov 48 px, nato LAYER · NOW | radar (32 taktov naprej) |
// COMING / RUNDOWN. Vrstice LAYER · NOW in radarja so visoke po vsebini (iste teže). Med odmorom:
// s čim se odpre naslednji timeline. Po UNLINK je slika zatemnjena in prečrtana, z enim stavkom,
// zakaj ne velja.

const RADAR_BARS = 32   // Gregor potrdil 32 taktov (8. 12.)
const RADAR_SECS = 60   // brez BPM

export function ShowMain({ show, rundown, activeId, entry, next, isBreak, playing, detached = false, relinkWaits = false, endFrame, offsetFrames, laneStatus, onSeek, onLocate }: {
  show: Show
  rundown: RundownEntry[]
  activeId: string
  entry: RundownEntry | undefined
  next: RundownEntry | null
  isBreak: boolean
  playing: boolean
  relinkWaits?: boolean   // signala LTC ni: RELINK ni na voljo
  detached?: boolean   // UNLINK: slika ne velja več (Arena igra sama); trak premakne samo playhead, od tam gre PLAY
  endFrame: number
  offsetFrames: number
  laneStatus: LaneStatusMap
  onSeek: (frame: number) => void
  onLocate: (frame: number) => void
}) {
  const huge = useMedia('(min-width: 1800px)')
  const size = useShowSize()
  const viewShow = isBreak ? (next?.type === 'show' ? next.show : null) : show
  const model = viewShow ? showModelOf(viewShow) : EMPTY_MODEL
  const tempo = viewShow ? tempoOf(viewShow) : null
  const fps = viewShow?.frameRate ?? show.frameRate
  const fixedFrame = isBreak ? 0 : undefined
  const weights = useLayerWeights(model, tempo, fps, fixedFrame)
  const nextName = next ? (next.type === 'show' ? next.show.name : next.label || 'Break') : 'nothing (end of rundown)'
  return (
    <div className={`show-main desk size-${size}${detached ? ' unlinked' : ''}${huge ? ' huge' : ''}`}>
      {/* Odmor: njegove opombe (kaj narediti pred naslednjo pesmijo) */}
      {isBreak ? <BreakStrip entry={entry} nextName={nextName} />
        : <SectionStrip fps={fps} endFrame={endFrame} model={model} tempo={tempo} locked={playing} disabled={false} desk
            onSeek={onSeek} onLocate={onLocate} />}
      <div className="show-main-row">
        <LayerNow model={model} fps={fps} tempo={tempo} laneStatus={laneStatus} fixedFrame={fixedFrame} preview={isBreak}
          weights={weights} desk />
        <Radar model={model} tempo={tempo} fps={fps} bars={RADAR_BARS} secs={RADAR_SECS} labels={false} weights={weights}
          fixedFrame={fixedFrame} title={isBreak && viewShow ? `GO OPENS WITH ${viewShow.name}` : undefined} />
        <ShowColumn show={viewShow} preview={isBreak} laneStatus={laneStatus} rundown={rundown} activeId={activeId}
          playing={playing} rundownBeside={huge} />
        {huge && <section className="sv-rundown-col" aria-label="Rundown"><div className="sv-colhead">RUNDOWN</div>
          <RundownList rundown={rundown} idx={rundown.findIndex(e => e.id === activeId)} /></section>}
        {detached && !isBreak && <HeldNote waits={relinkWaits} tempo={tempo} fps={fps} offsetFrames={offsetFrames} />}
      </div>
    </div>
  )
}

// UNLINKED: en stavek čez zatemnjeno sliko, kje timeline stoji in kaj naredi RELINK
function HeldNote({ waits, tempo, fps, offsetFrames }: { waits: boolean; tempo: Tempo | null; fps: number; offsetFrames: number }) {
  const frame = useFrameEvery(250)
  const at = tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : framesToSmpte(frame + offsetFrames, fps)
  return (
    <div className="sd-held-note" role="alert">
      <b>Unlinked: Arena plays on its own</b>
      <span>· held at {at} · PLAY goes on without timecode, from the strip above if you move the playhead · RELINK (⌘.) follows timecode{waits ? ' once it comes in' : ''}</span>
    </div>
  )
}
