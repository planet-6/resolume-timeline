// LTC z vsakega vhoda zvočne kartice: majhen CoreAudio pomočnik (native/ltc-capture.swift) bere
// izbrani kanal in ga pošilja sem kot Float32; tu ga dekodira ista koda kot v oknu
// (shared/ltcWorklet.ts, preverjena z npm run test:ltc), v blokih po 128 vzorcev kot AudioWorklet.
// Chromium (getUserMedia) v oknu odpre največ 2 kanala, zato LTC na vhodu 3+ ni šel.
//
// Sličice uporabi engine sam (F5c, EngineHost.onNativeLtc): vsaka nosi čas zajema (`at`), izpeljan iz
// položaja vzorca v toku, zato zamuda zanke ali okna sličice ne premakne.
import { spawn, execFile, type ChildProcess } from 'child_process'
import { performance } from 'perf_hooks'
import fs from 'fs'
import path from 'path'
import { LTC_WORKLET_CODE } from '../shared/ltcWorklet'

export interface NativeInput { uid: string; name: string; channels: number }
export type NativeLtcMsg =
  // at = performance.now() tega procesa, ko je bil zajet vzorec, s katerim se je sličica končala
  | { hh: number; mm: number; ss: number; ff: number; df?: boolean; fps?: number; at?: number }
  | { lost: true }
  | { error: string }

/** Pot do pomočnika: v appu Contents/MacOS, v razvoju build/native (npm run build:native). */
export function helperPath(): string | null {
  const candidates = [
    path.join(path.dirname(process.execPath), 'ltc-capture'),
    path.join(process.cwd(), 'build', 'native', 'ltc-capture'),
    path.join(__dirname, '..', '..', 'build', 'native', 'ltc-capture'),
  ]
  return process.platform === 'darwin' ? candidates.find(p => { try { return fs.statSync(p).isFile() } catch { return false } }) ?? null : null
}

/** Vhodi zvočnih kartic s številom kanalov (prazno, ko pomočnika ni). */
export function listInputs(): Promise<NativeInput[]> {
  const bin = helperPath()
  if (!bin) return Promise.resolve([])
  return new Promise(resolve => {
    execFile(bin, ['--list'], { timeout: 4000 }, (err, stdout) => {
      if (err) { resolve([]); return }
      try {
        const v = JSON.parse(stdout)
        resolve(Array.isArray(v) ? v.filter(x => typeof x?.uid === 'string' && Number.isInteger(x?.channels)) : [])
      } catch { resolve([]) }
    })
  })
}

type ProcCtor = new () => { port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: (m: unknown) => void }; process: (inputs: Float32Array[][]) => boolean }
function processorClass(sampleRate: number): ProcCtor {
  let registered: ProcCtor | null = null
  class AudioWorkletProcessor {
    port = { onmessage: null as ((e: { data: unknown }) => void) | null, postMessage: (_m: unknown) => {} }
  }
  // eslint-disable-next-line no-new-func
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', LTC_WORKLET_CODE)(
    AudioWorkletProcessor, (name: string, cls: ProcCtor) => { if (name === 'ltc-processor') registered = cls }, sampleRate)
  if (!registered) throw new Error('LTC processor did not register')
  return registered
}

/** Ura zajema: kdaj je bil zajet vzorec n (performance.now()). Kos vzorcev pride najprej takrat, ko je
 *  zajet njegov zadnji vzorec, in nikoli prej: prihod - (vzorcev do zdaj) / rate je zgornja meja
 *  začetka toka. Najmanjša vrednost v zadnjih 2 s je najboljša ocena; zamude (zasedena zanka, cev)
 *  jo samo zvišajo in zato ne štejejo. Okno 2 s sledi lezenju ure kartice in izpadlim vzorcem. */
export class CaptureClock {
  private q: { t: number; c: number }[] = []   // naraščajoči kandidati (monotona vrsta za minimum)
  private head = 0
  constructor(private rate: number, private windowMs = 2000) {}

  /** Kos je prišel ob `arrival`; vzorcev skupaj (s tem kosom) je `total`. */
  note(arrival: number, total: number) {
    const c = arrival - total / this.rate * 1000
    const q = this.q
    while (q.length > this.head && q[q.length - 1].c >= c) q.pop()
    q.push({ t: arrival, c })
    while (this.head < q.length - 1 && q[this.head].t < arrival - this.windowMs) this.head++
    if (this.head > 512) { this.q = q.slice(this.head); this.head = 0 }
  }

  /** Čas zajema vzorca s tem indeksom (0 = prvi vzorec toka). */
  at(sample: number): number | undefined {
    const first = this.q[this.head]
    return first ? first.c + sample / this.rate * 1000 : undefined
  }
}

/** Pomočnik, ki se je končal sam (odklopljena kartica), se poskusi znova zagnati na toliko ms. */
const RETRY_MS = 2000

export class NativeLtc {
  private proc: ChildProcess | null = null
  private gen = 0
  private fps = 25
  private lostMs = 400

  constructor(private onMsg: (m: NativeLtcMsg) => void) {}

  get running() { return this.proc !== null }
  /** Ta vhod že teče. */
  isInput(uid: string, channel: number) { return this.proc !== null && uid === this.uid && channel === this.channel }

  private uid = ''
  private channel = -1

  /** Isti vhod, ki že teče: samo nove nastavitve (okno, ki se znova naloži, ne prekine LTC). */
  start(uid: string, channel: number, fps: number, lostMs: number) {
    if (this.isInput(uid, channel)) { this.set({ fps, lostMs }); return }
    this.stop()
    this.uid = uid; this.channel = channel
    this.fps = fps; this.lostMs = lostMs
    this.lastError = ''
    this.launch()
  }

  private retry: ReturnType<typeof setTimeout> | null = null
  private lastError = ''
  // Ista napaka ob vsakem poskusu: samo enkrat
  private fail(error: string) { if (error !== this.lastError) { this.lastError = error; this.onMsg({ error }) } }

  private launch() {
    const { uid, channel } = this
    const bin = helperPath()
    if (!bin) { this.onMsg({ error: 'The LTC input helper is missing (npm run build:native)' }); return }
    const gen = ++this.gen
    const proc = spawn(bin, ['--device', uid, '--channel', String(channel)], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc = proc
    let errBuf = '', proc128: InstanceType<ProcCtor> | null = null, rate = 0
    let clock: CaptureClock | null = null
    let total = 0   // vzorcev, prebranih iz toka
    let reported = false   // pomočnik je že povedal, zakaj (splošno "stopped" bi to sporočilo prekrilo)
    let carry: Buffer = Buffer.alloc(0)
    const block = new Float32Array(128)
    let fill = 0
    proc.stderr!.on('data', (d: Buffer) => {
      errBuf += d.toString()
      let i
      while ((i = errBuf.indexOf('\n')) >= 0) {
        const line = errBuf.slice(0, i); errBuf = errBuf.slice(i + 1)
        try {
          const m = JSON.parse(line)
          if (m.error) { reported = true; if (gen === this.gen) this.fail(String(m.error)) }
          else if (m.rate && Number(m.rate) !== rate) {   // tudi: naprava je zamenjala frekvenco, dekoder znova
            rate = Number(m.rate); total = 0; fill = 0
            if (gen === this.gen) this.lastError = ''
            const P = processorClass(Number(m.rate))
            const p = new P()
            proc128 = p
            clock = new CaptureClock(Number(m.rate))
            // Dekoder si zapomni vzorec, s katerim se je sličica končala (lastSyncAt), preden jo pošlje
            p.port.postMessage = (msg: unknown) => {
              if (gen !== this.gen) return
              const pos = (p as unknown as { lastSyncAt?: number }).lastSyncAt
              const at = (msg as { hh?: number }).hh !== undefined && typeof pos === 'number' && pos >= 0 ? clock?.at(pos) : undefined
              this.onMsg(at !== undefined ? { ...(msg as object), at } as NativeLtcMsg : msg as NativeLtcMsg)
            }
            proc128.port.onmessage?.({ data: { fps: this.fps, lostMs: this.lostMs } })
          }
        } catch { /* ni JSON */ }
      }
    })
    proc.stdout!.on('data', (d: Buffer) => {
      if (!proc128) return
      // Float32 vzorci, lahko razrezani sredi števila: ostanek gre k naslednjemu kosu
      const buf = carry.length ? Buffer.concat([carry, d]) : d
      const n = Math.floor(buf.length / 4)
      carry = buf.subarray(n * 4)
      total += n
      clock?.note(performance.now(), total)
      for (let k = 0; k < n; k++) {
        block[fill++] = buf.readFloatLE(k * 4)
        if (fill === 128) { fill = 0; proc128.process([[block]]) }
      }
    })
    // 'close' (ne 'exit'): pride šele, ko je stderr prebran, zato je napaka pomočnika že tu
    proc.on('close', (code, signal) => {
      if (this.proc === proc) this.proc = null
      if (gen !== this.gen) return   // ustavili smo ga sami
      // Pomočnik je umrl (napaka, signal, sesutje): izguba signala takoj, ne šele čez watchdog
      if (code !== 0) {
        this.onMsg({ lost: true })
        if (!reported) this.fail(code === null ? `LTC input stopped (${signal ?? 'killed'})` : `LTC input stopped (${code})`)
      }
      // Kartica, ki se spet priklopi, nadaljuje sama (do stop() ali drugega vhoda)
      this.retry = setTimeout(() => { this.retry = null; if (gen === this.gen) this.launch() }, RETRY_MS)
    })
    proc.on('error', e => { if (gen === this.gen) this.onMsg({ error: String(e.message) }) })
    this.applyTo = (msg: unknown) => proc128?.port.onmessage?.({ data: msg })
  }

  private applyTo: (msg: unknown) => void = () => {}

  set(opts: { fps?: number; lostMs?: number }) {
    if (opts.fps) this.fps = opts.fps
    if (opts.lostMs) this.lostMs = opts.lostMs
    this.applyTo({ ...(opts.fps ? { fps: opts.fps } : {}), ...(opts.lostMs ? { lostMs: opts.lostMs } : {}) })
  }

  stop() {
    this.gen++
    if (this.retry) { clearTimeout(this.retry); this.retry = null }
    const p = this.proc
    this.proc = null
    this.uid = ''; this.channel = -1
    this.applyTo = () => {}
    if (p) { try { p.stdin?.end() } catch {} try { p.kill('SIGTERM') } catch {} }
  }
}
