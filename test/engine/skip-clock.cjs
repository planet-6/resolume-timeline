// Ura, ki preskoci cakanje. run.mjs jo nalozi (node -r) pred testom; --real-time jo izklopi.
//
// Preskusi skoraj ves cas samo cakajo (sleep, tick enginea, fizika lazne Arene). Engine, okno in lazna Arena tecejo v ISTEM
// procesu, zato se da vedeti, kdaj zares nihce nima dela: takrat cas skoci na naslednji casovnik. Medtem ko kdo dela ali je
// kaj na poti (REST, WebSocket, OSC, disk), tece cas normalno. Vrstni red in razmiki casovnikov so taki kot v pravem casu.
//
// Zamenjani so globalni setTimeout / setInterval, AbortSignal.timeout, Date in performance.now. AbortSignal.timeout zato, ker z njim
// engine omeji zahteve REST: v pravem casu bi zastoj lazne Arene minil, preden bi se zahteva iztekla. Casovniki v http in net ostanejo pravi.
// Ne velja za test, ki caka na drug proces ali na obvestila sistema (fs.watch): tak ima v prvih vrsticah "@real-time".
'use strict'
const dc = require('diagnostics_channel'), dgram = require('dgram')

const RealDate = Date, realPerf = performance.now.bind(performance), soon = setImmediate
const STUCK_MS = 50      // toliko pravega casa cakamo na nekaj, kar je na poti in ne pride (namenoma gluha povezava, izgubljen UDP)
const LATE_MS = 2.4      // pravi casovniki na macOS zamudijo 0,4 do 2,4 ms (izmerjeno). Brez zamude so intervali ves cas v isti fazi in dirka se vedno izide enako
let skipped = 0          // koliko ms je ura ze preskocila

// ── ura ──
const perfNow = () => realPerf() + skipped
const dateNow = () => Math.floor(RealDate.now() + skipped)
globalThis.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(dateNow()) }
  static now() { return dateNow() }
}
performance.now = perfNow

// ── casovniki: kopica po (cas, vrstni red) ──
const heap = []
const lastAt = new Map()   // zakasnitev -> zadnji cas: enako dolga casovnika se sprozita po vrsti, kot v Node.js (zamuda ju ne zamenja)
let seq = 0, driving = false
const before = (a, b) => a.at < b.at || (a.at === b.at && a.seq < b.seq)
function push(t) { let i = heap.push(t) - 1; while (i > 0) { const p = (i - 1) >> 1; if (!before(t, heap[p])) break; heap[i] = heap[p]; i = p } heap[i] = t }
function pop() {
  const top = heap[0], t = heap.pop(); if (!heap.length) return top
  let i = 0
  for (;;) { let c = 2 * i + 1; if (c >= heap.length) break; if (c + 1 < heap.length && before(heap[c + 1], heap[c])) c++; if (!before(heap[c], t)) break; heap[i] = heap[c]; i = c }
  heap[i] = t; return top
}
const byId = new Map()
class Timer {
  constructor(fn, ms, args, repeat) { this.fn = fn; this.ms = ms >= 1 && ms <= 2147483647 ? Math.trunc(ms) : 1; this.args = args; this.repeat = repeat; this.live = true; this.reffed = true; this.entry = null; this.arm() }
  arm() { const at = Math.max(perfNow() + this.ms + Math.random() * LATE_MS, lastAt.get(this.ms) ?? 0); lastAt.set(this.ms, at); this.entry = { at, seq: ++seq, timer: this }; push(this.entry); if (!driving) { driving = true; soon(drive) } }
  ref() { this.reffed = true; return this }
  unref() { this.reffed = false; return this }
  hasRef() { return this.reffed }
  refresh() { if (this.live) this.arm(); return this }
  close() { clear(this); return this }
  [Symbol.toPrimitive]() { this.id ??= ++seq; byId.set(this.id, this); return this.id }
}
const clear = t => { if (typeof t === 'number' || typeof t === 'string') t = byId.get(Number(t)); if (t instanceof Timer) { t.live = false; t.entry = null; if (t.id) byId.delete(t.id) } }
globalThis.setTimeout = (fn, ms, ...args) => new Timer(fn, ms, args, false)
globalThis.setInterval = (fn, ms, ...args) => new Timer(fn, ms, args, true)
globalThis.clearTimeout = globalThis.clearInterval = clear
AbortSignal.timeout = ms => { const c = new AbortController(); new Timer(() => c.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), ms, [], false); return c.signal }

// ── kaj je na poti ──
// TCP: oba konca vsake povezave sta v tem procesu. Kar je en konec poslal, mora drugi prebrati; zaprt konec mora drugi opaziti.
const ends = new Map()    // 'moja vrata>tuja vrata' -> vticnica
const fresh = new Set()   // vticnice, ki se se povezujejo
const track = s => {
  const add = () => { fresh.delete(s); if (s.destroyed || !s.localPort) return; const k = `${s.localPort}>${s.remotePort}`; ends.set(k, s); s.once('close', () => { if (ends.get(k) === s) ends.delete(k) }) }
  if (s.connecting || !s.localPort) { fresh.add(s); s.once('connect', add); s.once('close', () => fresh.delete(s)) } else add()
}
dc.subscribe('net.client.socket', m => track(m.socket))
dc.subscribe('net.server.socket', m => track(m.socket))
// UDP: paket na vrata, ki jih ima kdo v tem procesu, mora priti
const bound = new Map(); let udpOut = 0, udpIn = 0
const send = dgram.Socket.prototype.send, bind = dgram.Socket.prototype.bind
dgram.Socket.prototype.bind = function (...a) {
  this.once('listening', () => { const p = this.address().port; bound.set(p, this); this.once('close', () => { if (bound.get(p) === this) bound.delete(p) }) })
  this.on('message', () => { udpIn++ })
  return bind.apply(this, a)
}
dgram.Socket.prototype.send = function (...a) { const port = a.slice(1).find((x, i) => typeof x === 'number' && bound.has(x) && (i === 0 || i === 2)); if (port !== undefined) udpOut++; return send.apply(this, a) }

const BUSY = /^(FSReq|GetAddrInfo|GetNameInfo|ProcessWrap|TCPConnectWrap|WriteWrap|ShutdownWrap|FileHandleCloseReq)/
function inFlight() {
  if (fresh.size || udpIn < udpOut) return true
  for (const [k, s] of ends) {
    const [a, b] = k.split('>'), peer = ends.get(`${b}>${a}`)
    if (!peer) return true                                   // drugi konec se ni sprejet ali je ze zaprt in ta tega se ne ve
    if (s.bytesWritten !== peer.bytesRead) return true
    if (s.writableEnded && !peer.readableEnded) return true
  }
  return process.getActiveResourcesInfo().some(r => BUSY.test(r))
}

// ── pogon: en casovnik na obrat zanke (med njimi se iztecejo obljube in I/O) ──
let quiet = 0, stuckAt = 0
function drive() {
  while (heap.length && heap[0].timer.entry !== heap[0]) pop()          // preklicani in na novo nastavljeni
  if (!heap.length) { driving = false; return }
  const now = perfNow(), e = heap[0]
  if (e.at <= now) {
    pop(); quiet = 0
    const t = e.timer
    if (t.repeat) t.arm(); else { t.live = false; t.entry = null }
    soon(drive)                                                        // pred klicem: izjema v casovniku ne ustavi pogona
    t.fn(...t.args)
    return
  }
  if (inFlight()) {
    stuckAt ||= realPerf(); quiet = 0
    if (realPerf() - stuckAt < STUCK_MS) return void soon(drive)
    udpIn = udpOut
  } else stuckAt = 0
  // Dva mirna obrata: kar tece prek setImmediate (tokovi, zapiranje), pride na vrsto
  if (stuckAt || ++quiet >= 2) { quiet = 0; skipped += Math.max(0, e.at - perfNow()) }
  soon(drive)
}
