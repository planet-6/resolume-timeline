import { useEffect, useState } from 'react'
import type { Show } from '../../../../shared/show'
import type { RundownEntry } from '../../../../shared/concert'
import type { LaneStatusMap } from '../../laneStatus'
import { tempoOf } from '../../grid'
import { showModelOf } from '../../showModel'
import { Coming, EMPTY_MODEL, RundownList } from './ShowView'

// SHOW v slogu Desktop: desni stolpec z zavihki COMING | RUNDOWN kot na tablici: COMING, ko teče
// (med odmorom AFTER GO: s čim se odpre naslednji timeline), rundown, ko stoji; klik na drugi
// zavihek pokuka do naslednjega Play / Stop. Ko ima rundown svoj stolpec (široko okno), samo COMING.

export function ShowColumn({ show, preview, laneStatus, rundown, activeId, playing, rundownBeside }: {
  show: Show | null      // aktivni timeline, med odmorom naslednji
  preview: boolean       // odmor: naslednji timeline od začetka
  laneStatus: LaneStatusMap
  rundown: RundownEntry[]
  activeId: string
  playing: boolean
  rundownBeside: boolean // ≥ 1800 px: rundown ima svoj stolpec
}) {
  const model = show ? showModelOf(show) : EMPTY_MODEL
  const [peek, setPeek] = useState<'coming' | 'rundown' | null>(null)
  useEffect(() => setPeek(null), [playing])
  const side = rundownBeside ? 'coming' : peek ?? (playing || preview ? 'coming' : 'rundown')
  const idx = rundown.findIndex(e => e.id === activeId)
  return (
    <aside className="sv-side show-column" aria-label={side === 'coming' ? 'Coming' : 'Rundown'}>
      <div className="sv-tabs" role="tablist">
        <button role="tab" aria-selected={side === 'coming'} className={side === 'coming' ? `on${preview ? ' preview' : ''}` : ''}
          tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => setPeek('coming')}>{preview ? 'AFTER GO' : 'COMING'}</button>
        {!rundownBeside && <button role="tab" aria-selected={side === 'rundown'} className={side === 'rundown' ? 'on' : ''}
          tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => setPeek('rundown')}>RUNDOWN</button>}
      </div>
      {side === 'coming'
        ? <Coming model={model} tempo={show ? tempoOf(show) : null} fps={show?.frameRate ?? 25} laneStatus={laneStatus}
            max={12} fixedFrame={preview ? 0 : undefined} />
        : <RundownList rundown={rundown} idx={idx} />}
    </aside>
  )
}
