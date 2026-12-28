import { useContext, useEffect, useRef } from 'react'
import { frameStore } from '../../frameStore'
import { T } from '../../theme'
import { barFrames, beatsToFrame, frameToBeats, type Tempo } from '../../grid'
import { clipAtFrame, clockText, countdown, inSpan, moveAt, sampleAt, type ShowModel } from '../../showModel'
import { MissingCues } from '../../missing'

// The next bars (or seconds) of the timeline, per layer, sliding towards the playhead: clips as
// blocks, the lanes as curves with their moves lit (blue = coming, mint = running now), the song
// sections as lines. One row per layer of the model, the same rows as the LAYER · NOW column
// beside it. Drawn from a requestAnimationFrame loop that reads frameStore, so the playhead never
// re-renders React; it repaints only when the frame, the size or the data change.

const BEHIND = 0.06   // of the window: a little of what just happened, left of the playhead
// Najmanjši premik slike (v pikslih zaslona), zaradi katerega se med predvajanjem riše znova: manjšega
// oko ne vidi, na 120 Hz zaslonu pa bi se zaradi njega vse risalo do 120-krat na sekundo
const MIN_STEP_PX = 0.5

interface Props {
  model: ShowModel
  tempo: Tempo | null
  fps: number
  bars: number          // window with a tempo
  secs: number          // window without one
  labels: boolean       // layer names inside the rows (no LAYER · NOW column beside it)
  fixedFrame?: number   // a preview at a fixed position (the next timeline during a break)
  title?: string        // over the preview
  weights?: number[]    // višine vrstic po vsebini (iste kot LAYER · NOW ob njem); brez: enake
}

export function Radar({ model, tempo, fps, bars, secs, labels, fixedFrame, title, weights }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  // Okno v taktih pri začetnem tempu (z avtomatizacijo tempa so oznake +BARS približne, črte taktov pa točne)
  const span = tempo ? bars * barFrames(tempo.bpm, fps, tempo.beatsPerBar) : secs * fps
  // Ticks above the rows, from the playhead: "+2 BARS +4 +6 +8" / "+5 s +10 s +15 s"
  const steps = tempo ? 4 : 3
  const ticks = Array.from({ length: steps }, (_, i) => {
    const k = i + 1
    const label = tempo ? `+${(bars / steps) * k}${k === 1 ? ' BARS' : ''}` : `+${(secs / steps) * k} s`
    return { label, pct: (BEHIND + (k / steps) * (1 - BEHIND)) * 100 }
  })
  const gone = useContext(MissingCues)
  const view = useRef({ model, tempo, fps, span, labels, fixedFrame, title, gone, weights, rowMin: 0, dirty: true })
  view.current = { model, tempo, fps, span: span / (1 - BEHIND), labels, fixedFrame, title, gone, weights, rowMin: view.current.rowMin, dirty: true }

  useEffect(() => {
    const canvas = canvasRef.current!
    let raf = 0, lastF = NaN, seenF = NaN, w = 0, h = 0
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1
      w = canvas.clientWidth; h = canvas.clientHeight
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr)
      view.current.dirty = true
    })
    ro.observe(canvas)
    const tick = () => {
      raf = requestAnimationFrame(tick)
      if (!frameStore.visible) return
      const v = view.current
      // Between engine frames the radar glides (smooth): it moves at the display's rate
      const f = v.fixedFrame ?? frameStore.smooth()
      // Playhead miruje (f enak kot v prejšnjem koraku): zadnji delček premika se še nariše
      const still = f === seenF
      seenF = f
      if (!v.dirty && (f === lastF || (!still && Math.abs(f - lastF) / v.span * canvas.width < MIN_STEP_PX))) return
      // Najmanjša višina vrstice iz CSS (@property: izračunani px), ob vsaki spremembi pogleda
      if (v.dirty) v.rowMin = parseFloat(getComputedStyle(canvas).getPropertyValue('--sv-row-min')) || 0
      v.dirty = false; lastF = f
      const ctx = canvas.getContext('2d')
      if (!ctx || !w || !h) return
      const dpr = window.devicePixelRatio || 1
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      draw(ctx, w, h, f, v)
    }
    raf = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(raf); ro.disconnect() }
  }, [])

  return (
    <section className="sv-radar" aria-label="What comes next, per layer">
      <div className="sv-colhead sv-radar-head">
        <span className="sv-tick now" style={{ left: `${BEHIND * 100}%` }}>NOW</span>
        {ticks.map(t => <span key={t.label} className="sv-tick" style={{ left: `${t.pct}%` }}>{t.label}</span>)}
      </div>
      <canvas ref={canvasRef} />
    </section>
  )
}

type View = { model: ShowModel; tempo: Tempo | null; fps: number; span: number; labels: boolean; title?: string; gone: ReadonlySet<string>; weights?: number[]; rowMin: number }

/** Višine vrstic kot flexbox (flex-basis 0, flex-grow = teža, min-height = min): vrstica, ki bi bila
 *  nižja od min, dobi min, ostanek se razdeli po teži med druge. Ko min ne gre vse, vrstice
 *  segajo čez dno (kot celice LAYER · NOW, ki jih stolpec odreže). */
export function rowHeights(total: number, weights: number[], min: number): number[] {
  const hs = weights.map(() => 0)
  const frozen = weights.map(() => false)
  for (;;) {
    let free = total, wSum = 0
    weights.forEach((w, i) => { if (frozen[i]) free -= min; else wSum += w })
    let again = false
    weights.forEach((w, i) => {
      if (frozen[i]) { hs[i] = min; return }
      hs[i] = wSum > 0 ? Math.max(0, free) * w / wSum : 0
      if (hs[i] < min) { frozen[i] = true; again = true }
    })
    if (!again) return hs
  }
}

function draw(ctx: CanvasRenderingContext2D, W: number, H: number, frame: number, v: View) {
  const { model, tempo, fps, span } = v
  const start = frame - span * BEHIND
  const x = (f: number) => (f - start) / span * W
  const xNow = x(frame)
  ctx.clearRect(0, 0, W, H)
  ctx.fillStyle = T.gutter; ctx.fillRect(0, 0, W, H)
  const n = model.layers.length
  if (!n) {
    ctx.fillStyle = T.monitor; ctx.fillRect(0, 0, W, H)
    ctx.fillStyle = T.textFaint; ctx.font = `14px ${T.fontUi}`; ctx.textAlign = 'center'
    ctx.fillText('No clips or automation on this timeline', W / 2, H / 2)
    ctx.textAlign = 'left'
    return
  }
  // Vrstice po teži, kot celice LAYER · NOW (flex-grow in min-height --sv-row-min)
  const ws = v.weights && v.weights.length === n ? v.weights : model.layers.map(() => 1)
  const hs = rowHeights(H - (n - 1), ws, v.rowMin)
  const ys: number[] = []
  for (let i = 0, y = 0; i < n; i++) { ys.push(y); y += hs[i] + 1 }
  const rowY = (i: number) => ys[i]

  for (let i = 0; i < n; i++) { ctx.fillStyle = T.lane; ctx.fillRect(0, rowY(i), W, hs[i]) }

  // Grid: bar lines (stronger every 4 bars), or every 5 seconds
  ctx.lineWidth = 1
  if (tempo) {
    // Vsaka črta takta posebej: z avtomatizacijo tempa takti niso enako dolgi
    let b = Math.ceil(frameToBeats(start, tempo) / tempo.beatsPerBar)
    for (let f = beatsToFrame(b * tempo.beatsPerBar, tempo); f < start + span; b++, f = beatsToFrame(b * tempo.beatsPerBar, tempo)) {
      ctx.strokeStyle = b % 4 === 0 ? T.splitter : T.track
      line(ctx, Math.round(x(f)) + 0.5, 0, H)
    }
  } else {
    const step = 5 * fps
    for (let f = Math.ceil(start / step) * step; f < start + span; f += step) { ctx.strokeStyle = T.track; line(ctx, Math.round(x(f)) + 0.5, 0, H) }
  }

  ctx.textBaseline = 'middle'
  // Lane names are drawn after the section lines, on their own background, so a line never crosses one
  const laneLabels: { text: string; x: number; y: number; color: string }[] = []
  model.layers.forEach((layer, i) => {
    const y0 = rowY(i), rowH = hs[i]
    ctx.save()
    ctx.beginPath(); ctx.rect(0, y0, W, rowH); ctx.clip()
    // Clips: a strip along the bottom of the row
    const ch = Math.max(14, Math.min(28, rowH * 0.34))
    const cy = y0 + rowH - ch - 3
    for (const c of layer.clips) {
      if (c.end <= start || c.start >= start + span) continue
      const x0 = Math.max(4, x(c.start)), x1 = Math.min(W, c.end === Infinity ? W : x(c.end))
      if (x1 - x0 < 1) continue
      // Its slot is empty in Arena (missing.ts): dark red, outlined, named EMPTY SLOT
      const empty = v.gone.has(c.id)
      ctx.fillStyle = empty ? T.dangerFill : c.color ?? layer.color ?? T.control
      ctx.fillRect(x0, cy, x1 - x0 - 1, ch)
      if (empty) { ctx.strokeStyle = T.danger; ctx.lineWidth = 2; ctx.strokeRect(x0 + 1, cy + 1, x1 - x0 - 3, ch - 2) }
      else if (frame >= c.start && frame < c.end) { ctx.strokeStyle = T.live; ctx.lineWidth = 2; ctx.strokeRect(x0 + 1, cy + 1, x1 - x0 - 3, ch - 2) }
      // Names only right of the playhead: the clip on air there, not split by it; a clip already
      // over shows no stub of its name in the dimmed past ("NEW…")
      const tx = Math.max(x0, xNow + 2)
      if (x1 - tx > 30) {
        ctx.save(); ctx.beginPath(); ctx.rect(tx, cy, x1 - tx - 4, ch); ctx.clip()
        ctx.fillStyle = T.textHi; ctx.font = `600 ${ch >= 22 ? 13 : 11}px ${T.fontUi}`
        ctx.fillText(empty ? `EMPTY SLOT · ${c.name}` : c.name, tx + 6, cy + ch / 2 + 1)
        ctx.restore()
      }
    }
    // Lanes: curves over the rest of the row (top = 1, bottom = 0)
    // Room at the top for the names (and the section names over the first row)
    const top = y0 + (v.labels ? 64 : 36), bottom = cy - 6   // portrait: under the layer name plate (y+20..40)
    if (bottom - top >= 10) {
      // Names on two lines: a second curve starting where another one does still gets its name
      const levels: number[][] = [[], []]
      const rowLabels: { name: string; run: boolean; x: number; n: number; label: { text: string } }[] = []
      for (const lane of layer.lanes) {
        // On the lane's own span: a move is as tall as the room, whatever the parameter's range
        const yv = (val: number) => bottom - inSpan(lane, val) * (bottom - top)
        const path = (f0: number, f1: number) => {
          ctx.beginPath()
          const xa = Math.max(0, x(f0)), xb = Math.min(W, x(f1))
          for (let px = xa; ; px += 3) {
            const p = Math.min(px, xb), s = sampleAt(lane, start + p / W * span)
            if (px === xa) ctx.moveTo(p, yv(s?.value ?? 0)); else ctx.lineTo(p, yv(s?.value ?? 0))
            if (p >= xb) break
          }
          ctx.stroke()
        }
        ctx.strokeStyle = 'rgba(154, 154, 154, 0.35)'; ctx.lineWidth = 1
        path(start, start + span)
        const named = new Set<object>()   // strobes already named on this row
        lane.moves.forEach((m, mi) => {
          if (m.to < start || m.from > start + span) return
          // A strobe (run of quick steps) is one thing: lit as a whole, named once ("Opacity ×8")
          const run = lane.runs.find(r => mi >= r.first && mi <= r.last)
          const running = run ? run.from <= frame && frame <= run.to : m.from <= frame && frame < m.to
          const ahead = run ? run.from > frame : m.from > frame
          const color = running ? T.live : ahead ? T.next : T.textFaint
          ctx.strokeStyle = color; ctx.lineWidth = 2
          if (m.to === m.from) {
            const xs = x(m.from)
            ctx.beginPath(); ctx.moveTo(xs, yv(m.values[0])); ctx.lineTo(xs, yv(m.values[1])); ctx.stroke()
          } else path(m.from, m.to)
          // Its name where it starts (or at the playhead while it runs), unless one is drawn close by
          // A strobe is named once, at its first step in the window
          if (run) { if (named.has(run)) return; named.add(run) }
          const lx = running ? xNow + 6 : x(m.from) + 4
          if (!(running || ahead) || lx >= W - 60) return
          // Isto ime na istem mestu (dve stezi "Opacity" istega layerja, F6 N16): ena oznaka "Opacity (2)",
          // ne dve ena nad drugo, ki se bereta kot podvojena beseda
          const same = !run && rowLabels.find(l => l.name === lane.name && !l.run && Math.abs(l.x - lx) < 70)
          if (same) { same.n++; same.label.text = `${lane.name} (${same.n})`; return }
          const level = levels.findIndex(xs => xs.every(x0 => Math.abs(lx - x0) >= 70))
          const ly = top - 11 + level * 16
          if (level >= 0 && ly + 8 < bottom) {
            const label = { text: run ? `${lane.name} ×${run.last - run.first + 1}` : lane.name, x: lx, y: ly, color }
            laneLabels.push(label)
            rowLabels.push({ name: lane.name, run: !!run, x: lx, n: 1, label })
            levels[level].push(lx)
          }
        })
      }
    }
    // Layer colour rail
    ctx.fillStyle = layer.color ?? T.splitter; ctx.fillRect(0, y0, 3, rowH)
    ctx.restore()
  })

  // What already happened: dimmed
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)'; ctx.fillRect(0, 0, xNow, H)

  // Song sections: a line through every row (its name comes after the playhead, on top)
  const secs = model.sections.filter(sc => sc.start >= start && sc.start <= start + span)
  for (const sc of secs) { ctx.strokeStyle = sc.marker.color; ctx.lineWidth = 2; line(ctx, Math.round(x(sc.start)), 0, H) }

  // Lane names on their own background: no line runs through one
  ctx.font = `700 12px ${T.fontUi}`
  for (const l of laneLabels) {
    ctx.fillStyle = T.lane; ctx.fillRect(l.x - 3, l.y - 8, ctx.measureText(l.text).width + 6, 16)
    ctx.fillStyle = l.color; ctx.fillText(l.text, l.x, l.y)
  }

  // Playhead
  ctx.fillStyle = T.live; ctx.fillRect(Math.round(xNow) - 1, 0, 2, H)

  // Section names at the top, over the playhead line
  ctx.font = `800 11px ${T.fontUi}`
  for (const sc of secs) {
    const xs = Math.round(x(sc.start))
    const label = `◆ ${sc.marker.name || 'Marker'}`, lw = ctx.measureText(label).width
    const lx = xs + lw + 10 > W ? xs - lw - 11 : xs + 1   // near the right edge: left of the line
    ctx.fillStyle = T.gutter; ctx.fillRect(lx, 0, lw + 10, 16)
    ctx.fillStyle = sc.marker.color; ctx.fillText(label, lx + 4, 9)
  }

  // Portrait: each layer's name and what it does, on a dark plate over everything (the playhead
  // runs under it; F4b: 14 px, the clip on air or what moves in mint, else what it waits for)
  // Za oknom radarja ura namesto taktov ("in 7:43", ne "in 234 BARS"), kot LAYER · NOW (F6, N9)
  const when = (d: number) => d <= span * (1 - BEHIND) ? countdown(d, v.tempo, v.fps, frame) : clockText(d, v.fps)
  if (v.labels) model.layers.forEach((layer, i) => {
    const y0 = rowY(i)
    const clip = clipAtFrame(layer, frame)
    const moving = layer.lanes.find(l => moveAt(l, frame))
    const nextClip = clip ? undefined : layer.clips.find(c => c.start > frame)
    const nextMove = clip || moving ? undefined : layer.lanes
      .flatMap(l => l.moves.filter(m => m.from > frame).slice(0, 1).map(m => ({ l, m }))).sort((a, b) => a.m.from - b.m.from)[0]
    const sub = clip ? { text: `▶ ${clip.name}`, color: T.live }
      : moving ? { text: moving.name, color: T.live }
      : nextClip && (!nextMove || nextClip.start <= nextMove.m.from) ? { text: `▶ ${nextClip.name} in ${when(nextClip.start - frame)}`, color: T.textFaint }
      : nextMove ? { text: `${nextMove.l.name} in ${when(nextMove.m.from - frame)}`, color: T.textFaint }
      : { text: 'nothing more in this song', color: T.textFaint }
    ctx.font = `700 13px ${T.fontTc}`
    const wTag = ctx.measureText(layer.tag).width
    ctx.font = `600 14px ${T.fontUi}`
    const wName = ctx.measureText(layer.name).width
    ctx.font = `13px ${T.fontUi}`
    const wSub = Math.min(ctx.measureText(sub.text).width, W - wTag - wName - 60)
    // Under the section names (they run across the top of the canvas)
    const ly = y0 + 20, x0 = 8
    ctx.fillStyle = 'rgba(10, 9, 9, 0.92)'; ctx.fillRect(x0, ly, wTag + wName + wSub + 32, 22)
    ctx.fillStyle = T.textFaint; ctx.font = `700 13px ${T.fontTc}`; ctx.fillText(layer.tag, x0 + 8, ly + 11)
    ctx.fillStyle = T.textHi; ctx.font = `600 14px ${T.fontUi}`; ctx.fillText(layer.name, x0 + 16 + wTag, ly + 11)
    ctx.save(); ctx.beginPath(); ctx.rect(x0 + 24 + wTag + wName, ly, wSub, 22); ctx.clip()
    ctx.fillStyle = sub.color; ctx.font = `13px ${T.fontUi}`; ctx.fillText(sub.text, x0 + 24 + wTag + wName, ly + 11)
    ctx.restore()
  })

  if (v.title) {
    ctx.font = `800 13px ${T.fontUi}`
    const tw = ctx.measureText(v.title).width
    ctx.fillStyle = T.next; ctx.fillRect(W / 2 - tw / 2 - 12, H / 2 - 16, tw + 24, 32)
    ctx.fillStyle = T.textOnLive; ctx.textAlign = 'center'; ctx.fillText(v.title, W / 2, H / 2 + 1); ctx.textAlign = 'left'
  }
}

function line(ctx: CanvasRenderingContext2D, x: number, y0: number, y1: number) {
  ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke()
}
