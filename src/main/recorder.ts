// Arena's recorder (Record button), driven over OSC: /composition/recorder/record 1 = start,
// 0 = stop (verified on Arena 7.24: the file appears ~38 ms after the command, and the
// recording ends ~0 ms after the stop). Recording is not in the REST API.
// To start a recording exactly at the timeline start, the app sends the start command and
// starts the timeline only once Arena has created the file (watching the recordings folder).
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { OscClient } from './osc-client'

const PREFS = path.join(os.homedir(), 'Documents', 'Resolume Arena', 'Preferences', 'config.xml')
const DEFAULT_DIR = path.join(os.homedir(), 'Documents', 'Resolume Arena', 'Recorded')
const START_TIMEOUT_MS = 1500
const POLL_MS = 100
const WATCH_MS = 500
const STOP_AGAIN_MS = 300
// Toliko časa po začetku brez ene same zapisane slike: Arena najbrž čaka na naslednji clip. Piše v
// blokih po 256 KB, prvi pri povsem črni sliki 512x768 pride po 1,4 s
const NO_FRAMES_MS = 5000
const HEADER_BYTES = 64   // prazna datoteka (ftyp + glava mdat) ima 36 B

/** cancelled: med čakanjem na datoteko je prišel Stop (ali nov začetek); posnetka ni */
export interface RecordStart { ok: boolean; latencyMs: number; file: string | null; dir: string; cancelled?: boolean }

/** Kaj Arena med posnetkom naredi sama (njena plošča Recording ima svoje trajanje in začetek):
 *  ended = posnetek je zaključila pred našim Stop; waiting = datoteka je, slik še ni (Arm: Next Clip);
 *  lost = po Stop datoteke ni več (brez slik jo Arena izbriše). */
export type RecordWatch = { state: 'ended'; seconds: number } | { state: 'waiting'; on: boolean } | { state: 'lost' }

/** Ali je .mov zaključen: Arena kazalo (moov) zapiše šele ob koncu, med snemanjem je mdat brez dolžine. */
export async function movFinished(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, 'r')
  try {
    const { size } = await fh.stat(), b = Buffer.alloc(16)
    for (let at = 0, n = 0; at + 8 <= size && n < 16; n++) {
      const { bytesRead } = await fh.read(b, 0, 16, at)
      if (b.toString('latin1', 4, 8) === 'moov') return true
      const len = b.readUInt32BE(0) === 1 && bytesRead === 16 ? Number(b.readBigUInt64BE(8)) : b.readUInt32BE(0)
      if (len < 8) return false   // mdat z dolžino 0: še snema
      at += len
    }
    return false
  } finally { await fh.close() }
}

/** Arena's recordings folder (Preferences › Recording); its default when the stored one is gone. */
export function recordingsDir(): string {
  try {
    const xml = fs.readFileSync(PREFS, 'utf8')
    const m = /<RecordSettings>[\s\S]*?<OutputPath[^>]*Path="([^"]+)"/.exec(xml)
    if (m && fs.existsSync(m[1])) return m[1]
  } catch { /* no prefs: default */ }
  return DEFAULT_DIR
}

export class ArenaRecorder {
  private recording = false
  private watchTimer: NodeJS.Timeout | null = null
  private file: string | null = null
  private cancelStart: (() => void) | null = null   // začetek, ki še čaka na datoteko
  private take = 0          // posnetek, ki mu preverjanje pripada: pozen odgovor starega ne velja
  constructor(private osc: OscClient, private onWatch: (w: RecordWatch) => void = () => {}) {}

  get isRecording() { return this.recording }

  /** Start recording; resolves when Arena has created the file (or after a timeout, ok = false). */
  start(): Promise<RecordStart> {
    const dir = recordingsDir()
    const t0 = Date.now()
    this.unwatch()
    this.cancelStart?.()
    const take = ++this.take
    return new Promise(resolve => {
      let watcher: fs.FSWatcher | null = null
      let done = false
      const finish = (ok: boolean, file: string | null, cancelled = false) => {
        if (done) return
        done = true
        this.cancelStart = null
        clearTimeout(timer)
        clearInterval(poll)
        watcher?.close()
        if (ok && file && this.recording && take === this.take) this.watch(file, t0, take)
        resolve({ ok, latencyMs: Date.now() - t0, file, dir, ...(cancelled ? { cancelled } : {}) })
      }
      this.cancelStart = () => finish(false, null, true)
      const before = new Set(safeList(dir))
      try {
        watcher = fs.watch(dir, (_ev, f) => {
          const name = f?.toString()
          // Datoteka mora res biti tam: dogodek lahko zamuja za pravkar izbrisanim posnetkom ali velja za mapo
          if (name && !name.startsWith('.') && !before.has(name) && isFile(path.join(dir, name))) finish(true, path.join(dir, name))
        })
      } catch { /* folder missing: fall back to the timeout */ }
      const timer = setTimeout(() => finish(false, null), START_TIMEOUT_MS)
      // Sistem obvestilo o novi datoteki lahko izpusti (videno v preskusih): posnetek bi prekinili, čeprav
      // Arena snema. Mapo zato vsakih 100 ms pogledamo še sami
      const poll = setInterval(() => {
        const name = safeList(dir).find(n => !n.startsWith('.') && !before.has(n) && isFile(path.join(dir, n)))
        if (name) finish(true, path.join(dir, name))
      }, POLL_MS)
      this.recording = true
      console.info('[recorder] start → watching', dir)
      this.osc.send('/composition/recorder/record', 1)
    })
  }

  // Always sends: a stop while Arena isn't recording does nothing, a lost stop would keep it
  // recording (and a recorder created anew — app restart — wouldn't know it was recording)
  stop() {
    console.info('[recorder] stop', this.recording ? '' : '(was not marked recording)')
    this.recording = false
    this.osc.send('/composition/recorder/record', 0)
    // Stop, preden je Arena sploh začela (~40 ms): če je prvi ukaz spregledala, ga dobi še enkrat
    if (this.cancelStart) {
      this.cancelStart()
      const take = this.take
      setTimeout(() => { if (take === this.take && !this.recording) this.osc.send('/composition/recorder/record', 0) }, STOP_AGAIN_MS)
    }
    // Arena datoteko brez slik ob koncu izbriše: posnetka ni, čeprav je bilo videti, da snema
    const file = this.file, take = this.take
    this.unwatch()
    if (file) setTimeout(() => { if (take === this.take && !fs.existsSync(file)) this.onWatch({ state: 'lost' }) }, 1500)
  }

  /** Aplikacija se zapira. */
  dispose() { this.take++; this.unwatch() }

  private unwatch() {
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.watchTimer = null; this.file = null
  }

  // Asinhrono, ker teče na procesu enginea; veriga, ne interval (počasen disk ne nabira branj)
  private watch(file: string, t0: number, take: number) {
    this.file = file
    let waiting = false
    const current = () => take === this.take && this.file === file
    const next = () => { this.watchTimer = setTimeout(() => { void check() }, WATCH_MS) }
    const check = async () => {
      try {
        const st = await fs.promises.stat(file), ended = await movFinished(file)
        if (!current()) return
        if (ended) {
          console.warn('[recorder] Arena ended the recording by itself')
          this.recording = false
          this.unwatch()
          this.onWatch({ state: 'ended', seconds: Math.max(0, Math.round((st.mtimeMs - t0) / 1000)) })
          return
        }
        const w = st.size <= HEADER_BYTES && Date.now() - t0 >= NO_FRAMES_MS
        if (w !== waiting) { waiting = w; this.onWatch({ state: 'waiting', on: w }) }
      } catch { /* datoteke ta hip ni mogoče brati: znova čez WATCH_MS */ }
      if (current()) next()
    }
    next()
  }
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile() } catch { return false }
}

function safeList(dir: string): string[] {
  try { return fs.readdirSync(dir) } catch { return [] }
}
