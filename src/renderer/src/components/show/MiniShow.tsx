import { useEffect, useMemo, useRef, useState } from 'react'
import { frameStore, useFrame, useFrameEvery } from '../../frameStore'
import type { Show, LayerTrack, EngineState } from '../../../../shared/show'
import type { RundownEntry } from '../../../../shared/concert'
import { applyDelta } from '../../../../shared/sessionDelta'
import type { ClockStatus } from '../../alarms'
import { framesToSmpte, smpteToFrames } from '../timeUtils'
import { formatBarBeat, frameToBarBeat, tempoOf, type Tempo } from '../../grid'
import { showModelOf, countdown, clockText, imminent, eventAtOrAfter, sectionAt, type ShowModel, type ShowEvent } from '../../showModel'
import { eventText, ORDER } from './ShowView'
import { useMedia } from './view'

// The mini show window (?mini=1): one laptop, no tablet. A strip (or a column) that floats over
// Resolume with what the show view says, small: NOW / NEXT, bar and section with its countdown,
// time to end, what comes next, and BACK · STOP · PLAY · GO. Its layout follows its shape (wider
// than tall: a strip; taller: a column) and every size inside follows the strip's height or the
// column's width (container query units). It has no state of its own: the session and the engine
// come from the main process, its buttons ask the main window (remote:cmd), which runs GO as the
// editor does. While a SHOW runs, STOP, GO and BACK take a second tap here, like everywhere.

const api = (window as any).timeline
const CONFIRM_MS = 2500
const CONFIRM_MIN_MS = 400   // the second tap of a double tap is not a confirmation

type Session = { rundown: RundownEntry[]; activeId: string; showMode?: boolean }
type Layout = { orientation: 'horizontal' | 'vertical'; size: 's' | 'm' | 'l' | null; edge?: 'top' | 'bottom' | 'left' | 'right' }

const entryName = (e: RundownEntry | undefined | null) => !e ? '—' : e.type === 'show' ? e.show.name : e.label || 'Break'

function useSession(): Session | null {
  const [s, setS] = useState<Session | null>(null)
  useEffect(() => {
    // Changes come as deltas on the revision before (sessionDelta.ts): without it, read it all
    let rev: number | null = null, base: RundownEntry[] | null = null
    const take = (d: Session, r: number | null) => { rev = r; base = d.rundown; setS(d) }
    const read = () => api.sessionGet?.().then((d: (Session & { rev?: number }) | null) => { if (d?.rundown) take(d, d.rev ?? null) }, () => {})
    read()
    const un = api.onSession?.(({ data, rev: r, prevRev }: { data: Session; rev: number; prevRev?: number }) => {
      if (!data?.rundown) return
      const rundown = applyDelta(data.rundown, prevRev != null && prevRev === rev ? base : null)
      if (rundown) take({ ...data, rundown }, r); else read()
    })
    const unRe = api.onReconnect?.(read)
    return () => { un?.(); unRe?.() }
  }, [])
  return s
}

/** The engine: the frame goes to frameStore (no re-render), play / Resolume state to React. */
function useEngine() {
  const [st, setSt] = useState({ playing: false, resolumeConnected: false, detached: false })
  useEffect(() => {
    const take = (e: EngineState) => {
      frameStore.set(e.frame)
      const detached = !!e.detached
      setSt(p => p.playing === e.playing && p.resolumeConnected === e.resolumeConnected && p.detached === detached ? p
        : { playing: e.playing, resolumeConnected: e.resolumeConnected, detached })
    }
    const read = () => api.getState?.().then(take, () => {})
    read()
    // A link back after a drop (browser mode): a Stop during the gap sent no tick, read the state again
    const unRe = api.onReconnect?.(read)
    const unTick = api.onTick?.(take)
    return () => { unTick?.(); unRe?.() }
  }, [])
  return st
}

function useClock(): ClockStatus | null {
  const [c, setC] = useState<ClockStatus | null>(null)
  useEffect(() => {
    api.clockGet?.().then((v: ClockStatus | null) => v && setC(v), () => {})
    return api.onClock?.((v: ClockStatus | null) => v && setC(v))
  }, [])
  return c
}

export function MiniShow() {
  const session = useSession()
  const { playing, resolumeConnected, detached } = useEngine()
  const clock = useClock()
  const vertical = useMedia('(orientation: portrait)')
  const [menu, setMenu] = useState(false)
  useEffect(() => {
    if (!menu) return
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false) }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [menu])
  const [layout, setLayout] = useState<Layout | null>(null)
  useEffect(() => { api.miniGet?.().then(setLayout, () => {}) }, [])

  // The second tap while a SHOW runs (STOP, GO, BACK): asked here, the main window just does it
  const [armed, setArmed] = useState<string | null>(null)
  const armTimer = useRef(0)
  useEffect(() => { setArmed(null) }, [playing, detached])
  const armedAt = useRef(0)
  const confirmFirst = (what: string, run: () => void) => {
    if (armed === what && performance.now() - armedAt.current < CONFIRM_MIN_MS) return   // double tap
    clearTimeout(armTimer.current)
    // Unlinked counts as running: Arena still plays the show
    if (session?.showMode && (playing || detached) && armed !== what) {
      armedAt.current = performance.now()
      setArmed(what); armTimer.current = window.setTimeout(() => setArmed(null), CONFIRM_MS)
      return
    }
    setArmed(null); run()
  }
  const send = (cmd: string) => api.remoteCommand?.(cmd)

  useEffect(() => {
    document.documentElement.classList.add('mini-window')
    return () => document.documentElement.classList.remove('mini-window')
  }, [])

  if (!session) return <div className="mini mini-wait">Connecting to the timeline…</div>
  const idx = session.rundown.findIndex(e => e.id === session.activeId)
  const entry = session.rundown[idx]
  const prev = session.rundown[idx - 1] ?? null
  const next = session.rundown[idx + 1] ?? null
  const show = entry?.type === 'show' ? entry.show : null
  const ltc = show && ['ltc', 'ltc-a', 'ltc-b'].includes(show.clock.source)
  const setLayoutTo = (o: Layout['orientation'], size: Layout['size'], edge?: Layout['edge']) => api.miniLayout?.(o, size, edge).then(setLayout, () => {})

  return (
    <div className={`mini ${vertical ? 'mini-v' : 'mini-h'}${session.showMode ? ' show-mode' : ''}${playing ? ' playing' : ''}${detached ? ' unlinked' : ''}`}>
      {/* Drag the window here (the rest is buttons) */}
      <div className="mini-grip" title="Drag to move">
        <span className={`mini-dot ${resolumeConnected ? 'ok' : 'bad'}`} title={resolumeConnected ? 'Resolume connected' : 'Resolume offline'} />
        {ltc && <span className={`mini-dot ${clock?.ltcActive ? 'ok' : 'bad'}`} title={clock?.ltcActive ? 'LTC arriving' : 'No LTC'} />}
        {session.showMode && <span className="mini-show">SHOW</span>}
      </div>

      <div className="mini-transport">
        {/* To the timeline's start: locked while a SHOW runs (the playhead moves only with the clock) */}
        <button className="mini-btn start" disabled={!!session.showMode && playing} title="To the start of the timeline" aria-label="To the start"
          onClick={() => send('start')}>⏮</button>
        <button className={`mini-btn stop${armed === 'stop' ? ' armed' : ''}`} title="Stop (twice while a SHOW runs)" aria-label={armed === 'stop' ? 'Again to stop' : 'Stop'}
          onClick={() => confirmFirst('stop', () => send('stop'))}>{armed === 'stop' ? 'AGAIN' : '■'}</button>
        {/* Only STOP stops: a second "did it register?" tap on PLAY must not end the show */}
        <button className={`mini-btn play${playing ? ' on' : ''}`} disabled={detached || (!playing && entry?.type === 'break')} title={playing ? 'Playing' : 'Play'} aria-label={playing ? 'Playing' : 'Play'}
          onClick={() => { if (!playing) send('play') }}>▶</button>
        {/* The emergency switch, straight to the engine (works while the main window is busy):
            one tap each way, UNLINK and RELINK */}
        <button className={`mini-btn unlink${detached ? ' on' : ''}`}
          title={detached ? 'Unlinked: Arena plays on its own. RELINK puts the timeline back on its clock; GO works as usual'
            : 'UNLINK (emergency): this timeline stops and lets go of Arena; its clips play on, timecode is ignored'}
          onClick={() => api.setDetached?.(!detached)}>
          {detached ? 'RELINK' : 'UNLINK'}</button>
      </div>

      <div className="mini-songs">
        <div className="mini-song"><span className={`mini-tag${playing ? ' live' : ''}`}>NOW</span><b>{entryName(entry)}</b></div>
        <div className="mini-next"><span className="mini-tag next">NEXT</span>{entryName(next)}</div>
      </div>

      {show ? <Position show={show} clock={clock} /> : <div className="mini-pos"><div className="mini-bar">BREAK</div></div>}
      {show ? <SectionBar show={show} /> : <div className="mini-section"><div className="mini-sec-row"><span className="mini-sec-now">GO starts {entryName(next)}</span></div></div>}
      {show && <Remaining show={show} playing={playing} />}
      {show && <Coming show={show} max={vertical ? 16 : 1} sections={vertical} />}

      {/* The rundown: back to the previous timeline beside GO to the next one */}
      <div className="mini-rundown">
        <button className={`mini-btn back${armed === 'back' ? ' armed' : ''}`} disabled={!prev} title={prev ? `Back to ${entryName(prev)}` : 'First entry'}
          onClick={() => confirmFirst('back', () => send('back'))}>{armed === 'back' ? 'AGAIN' : '←'}</button>
        <button className={`mini-btn go${armed === 'go' ? ' armed' : ''}`} disabled={!next} onClick={() => confirmFirst('go', () => send('go'))}
          title={next ? `GO: ${entryName(next)}` : 'End of rundown'}>
          <span className="mini-go-lb">{armed === 'go' ? 'AGAIN' : 'GO →'}</span>
          <span className="mini-go-sub">{next ? entryName(next) : 'end'}</span>
        </button>
      </div>

      <div className="mini-menu-anchor">
        <button className="mini-more" onClick={() => setMenu(m => !m)} aria-expanded={menu} title="Layout and size" aria-label="Layout and size">⋯</button>
        {menu && (
          <div className="mini-menu" onPointerDown={e => e.stopPropagation()}>
            <div className="mini-menu-row"><span>Layout</span>
              {(['horizontal', 'vertical'] as const).map(o => (
                <button key={o} className={`seg-btn${(layout?.orientation ?? (vertical ? 'vertical' : 'horizontal')) === o ? ' on' : ''}`}
                  onClick={() => setLayoutTo(o, layout?.size ?? 'm')}>{o === 'horizontal' ? 'Strip' : 'Column'}</button>
              ))}
            </div>
            <div className="mini-menu-row"><span>{vertical ? 'Width' : 'Height'}</span>
              {(['s', 'm', 'l'] as const).map(z => (
                <button key={z} className={`seg-btn${layout?.size === z ? ' on' : ''}`}
                  onClick={() => setLayoutTo(layout?.orientation ?? (vertical ? 'vertical' : 'horizontal'), z)}>{z.toUpperCase()}</button>
              ))}
            </div>
            {/* The bar spans the screen; it sits on this edge (dragged, it docks to the nearest one) */}
            <div className="mini-menu-row"><span>Edge</span>
              {((vertical ? ['left', 'right'] : ['top', 'bottom']) as NonNullable<Layout['edge']>[]).map(ed => (
                <button key={ed} className={`seg-btn${layout?.edge === ed ? ' on' : ''}`}
                  onClick={() => setLayoutTo(layout?.orientation ?? (vertical ? 'vertical' : 'horizontal'), null, ed)}>{ed[0].toUpperCase() + ed.slice(1)}</button>
              ))}
            </div>
            <div className="mini-menu-note">Or drag its inner edge for any size</div>
            <button className="mini-menu-close" onClick={() => { setMenu(false); api.miniToggle?.() }}>Close mini window</button>
            <button className="mini-menu-close done" onClick={() => setMenu(false)}>Done</button>
          </div>
        )}
      </div>
    </div>
  )
}

function Position({ show, clock }: { show: Show; clock: ClockStatus | null }) {
  const frame = useFrame()
  const tempo = tempoOf(show)
  const tc = framesToSmpte(frame + smpteToFrames(show.clock.offset || '00:00:00:00', show.frameRate), show.frameRate)
  const input = show.clock.source === 'ltc-b' ? 'B' : ['ltc', 'ltc-a'].includes(show.clock.source) ? 'A' : null
  return (
    <div className="mini-pos">
      <div className="mini-bar mono">{tempo ? `BAR ${formatBarBeat(frameToBarBeat(frame, tempo), 2)}` : tc}</div>
      {input ? <LtcIn input={input} clock={clock} /> : tempo && <div className="mini-tc mono">{tc}</div>}
    </div>
  )
}

/** An LTC timeline: the timecode coming in on its input, and whether it drives this timeline
 *  (green), belongs to another one (amber) or isn't there (red). */
function LtcIn({ input, clock }: { input: 'A' | 'B'; clock: ClockStatus | null }) {
  const [tc, setTc] = useState<{ tc: string; at: number } | null>(null)
  useEffect(() => api.onLtcTc?.((p: { tc: string; input: 'a' | 'b' }) => {
    if (p.input.toUpperCase() === input) setTc({ tc: p.tc, at: performance.now() })
  }), [input])
  useFrameEvery(250)   // the "no signal" state also comes from silence
  const live = !!tc && !!clock?.ltcActive && performance.now() - tc.at < 1000
  const state = !live ? 'none' : clock?.ltcNotHere ? 'away' : 'here'
  return (
    <div className={`mini-tc mini-ltc ${state} mono`} title={state === 'here' ? `LTC ${input} drives this timeline`
      : state === 'away' ? `LTC ${input} is coming in, but it is another timeline's timecode: this one doesn't run`
      : `No LTC on input ${input}`}>
      <span className="mini-ltc-tag">LTC {input}</span>{live ? tc!.tc : 'no signal'}{state === 'away' ? ' · not here' : ''}
    </div>
  )
}

/** The song section: where you are on the left, what comes on the right with its countdown, and
 *  how far into this section the playhead is (a bar of its own, in the section's colour). */
function SectionBar({ show }: { show: Show }) {
  const frame = useFrame()
  const model = showModelOf(show)
  const tempo = tempoOf(show)
  const end = useMemo(() => endOf(show), [show])
  const cur = sectionAt(model.sections, frame)
  const nextSec = model.sections.find(s => s.start > frame)
  if (!model.sections.length) return <div className="mini-section empty"><div className="mini-sec-row"><span className="mini-sec-now dim">No sections (add markers)</span></div></div>
  // Before the first marker the "section" runs from 0 to it; the last one to the timeline's end
  const from = cur?.start ?? 0
  const to = cur ? (cur.end === Infinity ? Math.max(end, from + 1) : cur.end) : nextSec!.start
  const p = Math.max(0, Math.min(1, (frame - from) / Math.max(1, to - from)))
  const color = cur?.marker.color ?? 'var(--text-faint)'
  return (
    <div className="mini-section">
      <div className="mini-sec-row">
        <span className="mini-sec-now" style={{ color }}>{cur ? cur.marker.name || 'Marker' : 'Start'}</span>
        {nextSec && <span className="mini-sec-next">
          <span style={{ color: nextSec.marker.color }}>◆ {nextSec.marker.name || 'Marker'}</span>
          <b className="mono">{countdown(nextSec.start - frame, tempo, show.frameRate, frame)}</b>
        </span>}
      </div>
      <div className="mini-sec-prog"><i style={{ width: `${p * 100}%`, background: color }} /></div>
    </div>
  )
}

// As App's endFrame: the clips and the audio track (its length as the app window last loaded it)
const endOf = (show: Show) => {
  let end = 0
  for (const t of show.tracks) if (t.type === 'layer')
    for (const c of (t as LayerTrack).clips) end = Math.max(end, smpteToFrames(c.time, show.frameRate) + smpteToFrames(c.duration, show.frameRate))
  const a = show.audioTrack
  if (a?.duration) end = Math.max(end, smpteToFrames(a.startOffset, show.frameRate) + Math.round(a.duration * show.frameRate))
  return end
}

function Remaining({ show, playing }: { show: Show; playing: boolean }) {
  const frame = useFrame()   // per frame: the same second as the editor shows
  const end = useMemo(() => endOf(show), [show])
  const left = Math.max(0, end - frame), s = left / show.frameRate
  const cls = end === 0 ? 'idle' : !playing ? '' : s <= 10 ? 'danger' : s <= 30 ? 'warn' : ''
  return (
    <div className="mini-remain">
      <div className={`mini-remain-big mono ${cls}`}>{end === 0 ? '—' : left === 0 ? 'END' : `−${clockText(left, show.frameRate, true)}`}</div>
      <div className="mini-prog"><i style={{ width: `${end > 0 ? Math.min(100, frame / end * 100) : 0}%` }} /></div>
    </div>
  )
}

// `sections` false (the strip): the section bar beside it already counts down to the next
// section, so the one slot here is the next other event
function Coming({ show, max, sections }: { show: Show; max: number; sections: boolean }) {
  const frame = useFrameEvery(100)
  const model: ShowModel = showModelOf(show)
  const tempo: Tempo | null = tempoOf(show)
  const groups: { frame: number; items: ShowEvent[] }[] = []
  for (let i = eventAtOrAfter(model.events, frame + 1); i < model.events.length; i++) {
    const ev = model.events[i], g = groups[groups.length - 1]
    if (!sections && ev.kind === 'section') continue
    if (g && g.frame === ev.frame) { g.items.push(ev); g.items.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]) }
    else if (groups.length < max) groups.push({ frame: ev.frame, items: [ev] })
    else break
  }
  if (!groups.length) return <div className="mini-coming"><div className="mini-ev empty">Nothing more on this timeline</div></div>
  return (
    <div className="mini-coming">
      {groups.map((g, i) => {
        const d = g.frame - frame
        return (
          <div key={g.frame} className={`mini-ev${i === 0 && imminent(d, tempo, show.frameRate, frame) ? ' imminent' : ''}`}>
            <span className="mini-cd mono">{countdown(d, tempo, show.frameRate, frame)}</span>
            <span className="mini-it">{eventText(g.items[0], {})}{g.items.length > 1 && <i> +{g.items.length - 1}</i>}</span>
          </div>
        )
      })}
    </div>
  )
}
