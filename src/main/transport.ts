import { performance } from 'perf_hooks'

export class Transport {
  fps: number
  playing = false
  private startPerf = 0
  private startFrame = 0
  frame = 0
  private ltcFrame: number | null = null
  private ltcAt = 0          // performance.now() when ltcFrame arrived (or was captured, native input)
  freewheelFrames = 5        // LTC, ki se vrne največ toliko (+1) sličic zadaj, ne premakne playheada nazaj
  coasting = false           // LTC se je izgubil med pesmijo: teče naprej na svojo uro (coastLtc)
  // LTC time never runs back a frame or two: an LTC frame that arrives late (the window's decoder
  // posts to the renderer's main thread) would else read as a jump back and recall everything mid-show
  private ltcShown = -Infinity
  private ltcShownExact = -Infinity

  constructor(fps: number) {
    this.fps = fps
  }

  play(atFrame = this.frame) {
    this.startPerf = performance.now()
    this.startFrame = atFrame
    this.frame = atFrame
    this.playing = true
    this.coasting = false
  }

  stop() {
    this.frame = this.now()
    this.playing = false
    this.coasting = false
  }

  locate(frame: number) {
    if (!Number.isFinite(frame)) return
    this.frame = Math.max(0, Math.min(frame, 1e8))   // 1e8 frames = 46 days at 25 fps
    if (this.playing) this.replay(this.frame)
  }

  // Called by LTC decoder every incoming frame. `at` = kdaj je bila sličica zajeta (performance.now()
  // tega procesa; vhod kartice, F5c): sličica, ki pride pozno (zanka zasedena), se tako ne zamakne.
  // Brez njega (vhod okna) velja čas prihoda.
  setLtcFrame(frame: number, at?: number) {
    if (!Number.isFinite(frame)) return
    // Spet LTC, medtem ko timeline teče: nekaj sličic razlike ga ne premakne nazaj
    if (this.ltcFrame === null) { this.ltcShown = this.playing ? this.now() : -Infinity; this.ltcShownExact = this.playing ? this.exactFrame() : -Infinity }
    const now = performance.now()
    this.ltcFrame = frame
    this.ltcAt = at !== undefined && Number.isFinite(at) && at <= now ? at : now
    this.playing = true
    this.coasting = false
  }

  /** Signal LTC se je izgubil: timeline teče naprej na svojo uro, brez skoka od zadnje sličice (odločitev
   *  31. 12.: pesem na odru se zaradi kabla ne ustavi). LTC, ki se vrne, spet prevzame. */
  coastLtc() {
    if (this.ltcFrame === null) return
    // Kar je bilo že prikazano (monotonic), se ne vrne nazaj
    const at = this.ltcFrame + ((performance.now() - this.ltcAt) / 1000) * this.fps, held = this.ltcShownExact - at
    this.startFrame = this.ltcFrame + (held > 0 && held <= this.freewheelFrames + 1 ? held : 0)
    this.startPerf = this.ltcAt
    this.ltcFrame = null
    this.coasting = true
  }

  // LTC ne velja več (drug timeline, UNLINK, tuj timecode): stop where it ended. Without this the
  // internal clock would resume from its stale play() baseline and jump.
  clearLtc() {
    if (this.ltcFrame !== null) {
      this.frame = this.now()
      this.playing = false
    }
    this.ltcFrame = null
  }

  /** When the last LTC frame came in (performance.now()); null without LTC. */
  get ltcArrivedAt() { return this.ltcFrame !== null ? this.ltcAt : null }

  // A small step back (within the freewheel) holds; a real jump back is taken
  private monotonic(v: number, exact: boolean) {
    const shown = exact ? this.ltcShownExact : this.ltcShown
    if (v < shown && shown - v <= this.freewheelFrames + 1) return shown
    if (exact) this.ltcShownExact = v; else this.ltcShown = v
    return v
  }

  now(): number {
    if (this.ltcFrame !== null) {
      // Izpad: teče naprej po uri, dokler LTC ne pride ali izguba ni potrjena (coastLtc)
      return this.monotonic(this.ltcFrame + Math.floor(((performance.now() - this.ltcAt) / 1000) * this.fps), false)
    }
    if (!this.playing) return this.frame
    const elapsedMs = performance.now() - this.startPerf
    return this.startFrame + Math.round((elapsedMs / 1000) * this.fps)
  }

  /** The playhead in fractional frames (clip positions are set from it, to the millisecond). */
  exactFrame(): number {
    if (this.ltcFrame !== null) {
      return this.monotonic(this.ltcFrame + ((performance.now() - this.ltcAt) / 1000) * this.fps, true)
    }
    if (!this.playing) return this.frame
    return this.startFrame + ((performance.now() - this.startPerf) / 1000) * this.fps
  }

  // Nov začetek štetja sredi predvajanja (premik, drug fps): coasting ostane
  private replay(at: number) { const c = this.coasting; this.play(at); this.coasting = c }

  setFps(fps: number) {
    // Ista sekunda v novih sličicah: timeline ob menjavi fps ostane na svojih sekundah (withFrameRate)
    const currentFrame = Math.round(this.now() * fps / this.fps)
    if (this.ltcFrame !== null) { this.ltcFrame = Math.round(this.ltcFrame * fps / this.fps); this.ltcShown = -Infinity; this.ltcShownExact = -Infinity }
    this.fps = fps
    if (this.playing) this.replay(currentFrame)
    else this.frame = currentFrame
  }
}

export function smpteToFrames(smpte: string, fps: number): number {
  const parts = smpte.split(':').map(Number)
  const [hh, mm, ss, ff] = parts
  return Math.round(((hh * 3600 + mm * 60 + ss) * fps) + ff)
}

export function framesToSmpte(frames: number, fps: number): string {
  const f = Math.max(0, Math.floor(frames))
  const ff = f % fps
  const totalSec = Math.floor(f / fps)
  const ss = totalSec % 60
  const mm = Math.floor(totalSec / 60) % 60
  const hh = Math.floor(totalSec / 3600)
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`
}

function pad(n: number) {
  return String(Math.floor(n)).padStart(2, '0')
}
