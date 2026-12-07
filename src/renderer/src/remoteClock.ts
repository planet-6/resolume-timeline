import { frameStore } from './frameStore'

// Playhead na tablici (REMOTE). Ticki pridejo prek Wi-Fi v sunkih: nekaj časa nič, potem več
// framov naenkrat, zato bi playhead poskakoval. Med predvajanjem zato na tablici teče lokalna ura
// (fps enginea), ticki jo samo popravljajo: majhna razlika počasi, velika (locate, LTC skok) takoj.
// V sunku šteje samo najnovejši tick (starejši so zastareli že ob prihodu). Ustavljen transport
// pokaže točno frame enginea.

const JUMP_FRAMES = 6        // razlika naprej, pri kateri je to skok in ne zamik povezave
const BACK_JUMP_S = 1        // nazaj: šele toliko je skok (sunek zamude ni premik nazaj)
const CORRECTION = 0.15      // delež razlike, ki ga en popravek odpravi
const AHEAD_S = 0.5          // brez novih tickov ura ne beži dlje od zadnjega ticka (LTC drži, povezava stoji)

let playing = false
let fps = 25
let anchorFrame = 0, anchorAt = 0   // lokalna ura: frame ob času anchorAt
let lastTickFrame = 0
let pending: { frame: number; at: number } | null = null   // najnovejši tick, še ne upoštevan
let shown = 0                       // zadnji prikazan frame (med predvajanjem ne gre nazaj)
let raf = 0

const predicted = (now: number) => anchorFrame + ((now - anchorAt) / 1000) * fps

function anchor(frame: number, at: number) {
  anchorFrame = frame; anchorAt = at
  shown = frame
  frameStore.set(frame)
}

function loop() {
  raf = 0
  if (!playing) return
  if (pending) {
    const err = pending.frame - predicted(pending.at)
    if (err > JUMP_FRAMES || err < -BACK_JUMP_S * fps) anchor(pending.frame, pending.at)
    else anchorFrame += err * CORRECTION
    pending = null
  }
  const f = Math.floor(Math.min(predicted(performance.now()), lastTickFrame + AHEAD_S * fps))
  if (f > shown) { shown = f; frameStore.set(f) }
  raf = requestAnimationFrame(loop)
}

/** Stanje enginea na tablici (tick ali odgovor getState). */
export function remoteTick(state: { frame: number; playing: boolean; fps?: number }) {
  const now = performance.now()
  if (state.fps && state.fps > 0) fps = state.fps
  lastTickFrame = state.frame
  if (!state.playing) {
    playing = false; pending = null
    if (raf) { cancelAnimationFrame(raf); raf = 0 }
    shown = state.frame
    frameStore.set(state.frame)
    return
  }
  if (!playing) { anchor(state.frame, now); pending = null }   // začetek predvajanja
  else pending = { frame: state.frame, at: now }
  playing = true
  if (!raf) raf = requestAnimationFrame(loop)
}
