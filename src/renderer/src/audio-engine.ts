// AudioEngine — plays back a single audio track in sync with the timeline transport.
// Uses Web Audio API. The transport sync is driven externally (App calls play/stop/seek).

export interface WaveformInfo {
  data: Float32Array
  samplesPerPeak: number
  sampleRate: number
}

/** Dekodiran WAV: vzorci po kanalih (float -1..1). */
export interface WavChannels { sampleRate: number; channels: Float32Array[] }

// Pure-JS WAV decoder: PCM 8/16/24/32-bit and float 32/64, plain or WAVE_FORMAT_EXTENSIBLE.
// Samostojna (brez sklicev izven sebe): teče tudi v Workerju iz svojega besedila (parseWav.toString()).
export function parseWav(ab: ArrayBuffer): WavChannels | null {
  const dv = new DataView(ab)
  let numChannels = 0, sampleRate = 0, bitsPerSample = 0, audioFormat = 0
  let dataOffset = -1, dataSize = 0

  // Walk all RIFF chunks — handles JUNK, bext, and other non-standard chunks
  let pos = 12
  while (pos + 8 <= ab.byteLength) {
    const id = String.fromCharCode(dv.getUint8(pos), dv.getUint8(pos+1), dv.getUint8(pos+2), dv.getUint8(pos+3))
    const size = dv.getUint32(pos + 4, true)
    const start = pos + 8
    if (id === 'fmt ' && start + 16 <= ab.byteLength) {
      audioFormat  = dv.getUint16(start,      true)
      numChannels  = dv.getUint16(start + 2,  true)
      sampleRate   = dv.getUint32(start + 4,  true)
      bitsPerSample= dv.getUint16(start + 14, true)
      // WAVE_FORMAT_EXTENSIBLE: real format tag is the first 2 bytes of the sub-format GUID
      if (audioFormat === 0xFFFE && size >= 26 && start + 26 <= ab.byteLength) audioFormat = dv.getUint16(start + 24, true)
    } else if (id === 'data') {
      dataOffset = start
      // Truncated files / streaming writers (size 0xFFFFFFFF) declare more than is present
      dataSize   = Math.min(size, ab.byteLength - start)
      break
    }
    pos = start + size + (size & 1)  // word-align to next chunk
  }

  if (dataOffset < 0 || !numChannels || !sampleRate || !bitsPerSample) {
    console.error('[AudioEngine] WAV: invalid header', { numChannels, sampleRate, bitsPerSample, dataOffset })
    return null
  }

  // Container size; extensible 24-in-32 files declare 32 here with left-justified samples
  const bytesPerSample = (bitsPerSample + 7) >>> 3
  const numSamples = Math.floor(dataSize / (bytesPerSample * numChannels))
  const total = numSamples * numChannels
  const isPcm = audioFormat === 1, isFloat = audioFormat === 3
  if (!(isPcm && bytesPerSample <= 4) && !(isFloat && (bytesPerSample === 4 || bytesPerSample === 8))) {
    console.error(`[AudioEngine] WAV: unsupported format=${audioFormat} bits=${bitsPerSample}`)
    return null
  }
  if (!numSamples) {
    console.error('[AudioEngine] WAV: no sample data')
    return null
  }
  console.log(`[AudioEngine] WAV: ${numChannels}ch ${sampleRate}Hz ${bitsPerSample}bit format=${audioFormat} samples=${numSamples}`)

  const channels = Array.from({ length: numChannels }, () => new Float32Array(numSamples))
  const out = { sampleRate, channels }

  if (isPcm && bytesPerSample === 3) {
    const raw = new Uint8Array(ab, dataOffset, total * 3)
    for (let i = 0, j = 0; i < numSamples; i++) {
      for (let c = 0; c < numChannels; c++, j += 3) {
        const s = (raw[j] | (raw[j+1] << 8) | (raw[j+2] << 16)) << 8 >> 8
        channels[c][i] = s / 8388608
      }
    }
    return out
  }

  // Typed-array views need an element-aligned offset (data after an 18-byte fmt chunk isn't), else copy
  const view = <T>(C: new (b: ArrayBuffer, o: number, n: number) => T): T =>
    dataOffset % bytesPerSample === 0
      ? new C(ab, dataOffset, total)
      : new C(ab.slice(dataOffset, dataOffset + total * bytesPerSample), 0, total)
  let pcm: ArrayLike<number>, scale = 1, bias = 0
  if (isFloat) pcm = bytesPerSample === 4 ? view(Float32Array) : view(Float64Array)
  else if (bytesPerSample === 1) { pcm = new Uint8Array(ab, dataOffset, total); bias = -128; scale = 1 / 128 }
  else if (bytesPerSample === 2) { pcm = view(Int16Array); scale = 1 / 32768 }
  else { pcm = view(Int32Array); scale = 1 / 2147483648 }

  // Single-pass deinterleave
  for (let i = 0, j = 0; i < numSamples; i++) {
    for (let c = 0; c < numChannels; c++, j++) channels[c][i] = (pcm[j] + bias) * scale
  }
  return out
}

/** Dekodiran WAV kot AudioBuffer (na glavni niti). */
export function decodeWav(ab: ArrayBuffer, ctx: Pick<BaseAudioContext, 'createBuffer'>): AudioBuffer | null {
  return toAudioBuffer(parseWav(ab), ctx)
}

function toAudioBuffer(w: WavChannels | null, ctx: Pick<BaseAudioContext, 'createBuffer'>): AudioBuffer | null {
  if (!w || !w.channels.length) return null
  const b = ctx.createBuffer(w.channels.length, w.channels[0].length, w.sampleRate)
  w.channels.forEach((c, i) => b.copyToChannel(c as Float32Array<ArrayBuffer>, i))
  return b
}

// ── WAV v Workerju (F2): 4-minutni WAV je bil 78 ms dolga naloga na glavni niti, ravno ob GO ────
let wavWorker: Worker | null = null
let wavWorkerDead = false   // Worker se je sesul (npr. zmanjkalo pomnilnika): odslej na glavni niti
let wavSeq = 0
const WAV_CRASH = 'crash' as const
const wavPending = new Map<number, (r: WavChannels | null | typeof WAV_CRASH) => void>()
/** Worker se je sesul med dekodiranjem; datoteka je lahko v redu (App jo dekodira znova). */
class WavWorkerCrash extends Error {}
function getWavWorker(): Worker | null {
  if (wavWorker || wavWorkerDead) return wavWorker
  try {
    const src = `const parseWav = ${parseWav.toString()};
onmessage = (e) => {
  const { id, ab } = e.data
  let r = null
  try { r = parseWav(ab) } catch (err) { console.error('[wav worker]', err) }
  postMessage({ id, r }, r ? r.channels.map(c => c.buffer) : [])
}`
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'application/javascript' })))
    w.onmessage = (e: MessageEvent<{ id: number; r: WavChannels | null }>) => {
      wavPending.get(e.data.id)?.(e.data.r); wavPending.delete(e.data.id)
    }
    w.onerror = (ev) => {
      console.error('[wav worker] crashed:', ev.message)
      wavWorker = null; wavWorkerDead = true
      for (const cb of wavPending.values()) cb(WAV_CRASH)
      wavPending.clear()
      try { w.terminate() } catch { /* že mrtev */ }
    }
    wavWorker = w
  } catch { wavWorker = null }
  return wavWorker
}
/** WAV dekodiran v Workerju (ArrayBuffer se prenese tja); brez Workerja na glavni niti. */
export function parseWavOffThread(ab: ArrayBuffer): Promise<WavChannels | null | typeof WAV_CRASH> {
  const w = getWavWorker()
  if (!w) return Promise.resolve(parseWav(ab))
  const id = ++wavSeq
  return new Promise(res => { wavPending.set(id, res); w.postMessage({ id, ab }, [ab]) })
}

// Razlika med zvokom in playheadom, ki jo zvok še pusti (LTC skoki so precej večji), in najkrajši
// razmik med dvema skokoma zvoka (zvok, ki je ravno začel, ima prvih nekaj ms lahko zamik)
const FOLLOW_TOLERANCE_S = 0.2
const FOLLOW_GAP_MS = 400

/** Največ kanalov, ki jih Web Audio zmore na izhodu (createChannelMerger nad tem vrže napako). */
export const MAX_OUTPUT_CHANNELS = 32

export class AudioEngine {
  private ctx: AudioContext | null = null
  private buffer: AudioBuffer | null = null
  private source: AudioBufferSourceNode | null = null
  private gainNode: GainNode | null = null
  private _fps = 25
  private _startOffsetFrames = 0
  private _outputChannelL = 0
  private _outputChannelR = 1
  private _splitter: ChannelSplitterNode | null = null
  private _routingMerger: ChannelMergerNode | null = null
  private _waveformData: Float32Array | null = null
  private readonly _samplesPerPeak = 256
  private _waveformGen = 0

  onWaveformReady?: (info: WaveformInfo) => void

  // Dekodirani zvoki po poti (F2): trenutni in NEXT, da GO ne dekodira znova. Ta dva ostaneta vedno;
  // prejšnji (za vrnitev nazaj) samo, dokler so vsi skupaj pod CACHE_BYTES (4 min stereo je ~90 MB)
  private static readonly CACHE_MAX = 3
  private static readonly CACHE_BYTES = 256 * 1024 * 1024
  private cache = new Map<string, { buffer: AudioBuffer; waveform: Float32Array | null }>()
  private prefetching = new Set<string>()

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext()
      this.gainNode = this.ctx.createGain()
      this._rewireOutput()
      this._suspendIfMuted()
    }
    return this.ctx
  }

  private async decode(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureCtx()
    // WAV files: decode manually in pure JS to avoid Chromium SIGSEGV bug
    // with certain WAV files (known issue in Chromium 120 / Electron 28); v Workerju (F2)
    if (this._isWav(arrayBuffer)) {
      const r = await parseWavOffThread(arrayBuffer)
      if (r === WAV_CRASH) throw new WavWorkerCrash('WAV worker crashed')
      const decoded = toAudioBuffer(r, ctx)
      if (!decoded) throw new Error('WAV decode failed')
      return decoded
    }
    return await ctx.decodeAudioData(arrayBuffer)
  }

  private remember(key: string, buffer: AudioBuffer) {
    this.cache.delete(key)
    this.cache.set(key, { buffer, waveform: null })
    this.trimCache(key)
  }

  /** Odstrani najstarejše zvoke nad mejo; trenutnega (this.buffer) in `added` nikoli, vsaj dva ostaneta. */
  private trimCache(added: string) {
    const bytes = (b: AudioBuffer) => b.length * b.numberOfChannels * 4
    let total = 0
    for (const c of this.cache.values()) total += bytes(c.buffer)
    for (const [k, c] of [...this.cache]) {
      if (this.cache.size <= 2 || (this.cache.size <= AudioEngine.CACHE_MAX && total <= AudioEngine.CACHE_BYTES)) return
      if (k === added || c.buffer === this.buffer) continue
      this.cache.delete(k)
      total -= bytes(c.buffer)
    }
  }

  // Vsako nalaganje (load, useCached, unload) dobi svojo številko: dekodiranje, ki se konča za
  // novejšim nalaganjem, zvoka ne zamenja več (z Workerjem je dekodiranje asinhrono)
  private loadToken = 0
  /** Nobeno nalaganje na poti ne nastavi več zvoka (App ob preklopu timelinea). */
  cancelLoads() { this.loadToken++; this._waveformGen++ }   // tudi val prejšnjega zvoka

  /** Zvok iz datoteke (ArrayBuffer se porabi). `key` (pot) ga shrani za naslednjič. `again` da
   *  isto datoteko še enkrat, če se Worker sesuje (ArrayBuffer je že prenesen vanj): sicer bi bila
   *  dobra datoteka prikazana kot manjkajoča. */
  async load(arrayBuffer: ArrayBuffer, fps: number, startOffsetFrames = 0, key?: string, again?: () => ArrayBuffer): Promise<boolean> {
    const token = ++this.loadToken
    try {
      let buf: AudioBuffer
      try { buf = await this.decode(arrayBuffer) } catch (e) {
        if (!(e instanceof WavWorkerCrash) || !again) throw e
        buf = await this.decode(again())   // Worker je zdaj izklopljen: glavna nit
      }
      if (key) this.remember(key, buf)
      if (token !== this.loadToken) return false   // med tem drugo nalaganje: ta zvok ni več trenutni
      this._fps = fps
      this._startOffsetFrames = startOffsetFrames
      this.setBuffer(buf, key)
      return true
    } catch (e) {
      console.error('[AudioEngine] load failed:', e)
      return false
    }
  }

  /** Že dekodiran zvok (prejšnji GO ali vnaprej naložen NEXT); false = ga ni. */
  useCached(key: string, fps: number, startOffsetFrames = 0): boolean {
    const c = this.cache.get(key)
    if (!c) return false
    this.loadToken++
    this.ensureCtx()
    this._fps = fps
    this._startOffsetFrames = startOffsetFrames
    this.cache.delete(key); this.cache.set(key, c)   // nazadnje uporabljen
    this.setBuffer(c.buffer, key)
    return true
  }

  hasCached(key: string) { return this.cache.has(key) }
  /** Datoteka na tej poti je nova (zamenjana): stara dekodirana ne velja. */
  forget(key: string) { this.cache.delete(key) }

  /** Dekodira zvok vnaprej (NEXT timeline), ne da bi zamenjal trenutnega. */
  async prefetch(key: string, read: () => Promise<ArrayBuffer | null>) {
    if (this.cache.has(key) || this.prefetching.has(key)) return
    this.prefetching.add(key)
    try {
      const ab = await read()
      if (!ab || this.cache.has(key)) return
      const buf = await this.decode(ab)
      if (!this.cache.has(key)) { this.remember(key, buf); this._computeWaveformAsync(buf, key, -1).catch(() => {}) }
    } catch (e) { console.warn('[AudioEngine] prefetch failed:', e) }
    finally { this.prefetching.delete(key) }
  }

  private setBuffer(buf: AudioBuffer, key?: string) {
    this.buffer = buf
    const gen = ++this._waveformGen
    const known = key ? this.cache.get(key)?.waveform : null
    if (known) {
      this._waveformData = known
      // Kot ob izračunu: App posluša onWaveformReady (po koncu tega klica)
      queueMicrotask(() => { if (gen === this._waveformGen) this.onWaveformReady?.({ data: known, samplesPerPeak: this._samplesPerPeak, sampleRate: buf.sampleRate }) })
      return
    }
    this._waveformData = null
    this._computeWaveformAsync(buf, key, gen).catch(e => console.error('[AudioEngine] waveform error:', e))
  }

  private _isWav(ab: ArrayBuffer): boolean {
    if (ab.byteLength < 12) return false
    const dv = new DataView(ab)
    // "RIFF" at 0, "WAVE" at 8 (both big-endian ASCII read as uint32)
    return dv.getUint32(0, false) === 0x52494646 &&
           dv.getUint32(8, false) === 0x57415645
  }

  // gen -1 = vnaprej naložen zvok (ni trenutni): samo v predpomnilnik
  private async _computeWaveformAsync(buf: AudioBuffer, key: string | undefined, gen: number): Promise<void> {
    const live = () => gen === -1 ? !!key && this.cache.get(key)?.buffer === buf : gen === this._waveformGen
    const spp = this._samplesPerPeak
    const numPeaks = Math.ceil(buf.length / spp)
    const data = new Float32Array(numPeaks * 2)
    const channels: Float32Array[] = []
    for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c))
    const numCh = channels.length
    // Process in chunks of 1000 peaks (~5ms each), yielding between chunks
    const CHUNK = 1000
    for (let i = 0; i < numPeaks; i++) {
      if (!live()) return  // cancelled by new load
      if (i > 0 && i % CHUNK === 0) {
        await new Promise<void>(r => requestAnimationFrame(() => r()))
        if (!live()) return
      }
      let mn = 0, mx = 0
      const s = i * spp, e = Math.min(s + spp, buf.length)
      for (let j = s; j < e; j++) {
        let v = 0
        for (let c = 0; c < numCh; c++) v += channels[c][j]
        v /= numCh
        if (v < mn) mn = v
        if (v > mx) mx = v
      }
      data[i * 2] = mn
      data[i * 2 + 1] = mx
    }
    const c = key ? this.cache.get(key) : undefined
    if (c && c.buffer === buf) c.waveform = data
    if (gen !== -1 && gen === this._waveformGen) {
      this._waveformData = data
      this.onWaveformReady?.({ data, samplesPerPeak: spp, sampleRate: buf.sampleRate })
    }
  }

  get waveformInfo(): WaveformInfo | null {
    if (!this._waveformData || !this.buffer) return null
    return { data: this._waveformData, samplesPerPeak: this._samplesPerPeak, sampleRate: this.buffer.sampleRate }
  }

  setOutputChannels(l: number, r: number) {
    this._outputChannelL = l
    this._outputChannelR = r
    this._rewireOutput()
  }

  private _rewireOutput() {
    if (!this.ctx || !this.gainNode) return
    this.gainNode.disconnect()
    this._splitter?.disconnect()
    this._routingMerger?.disconnect()
    this._splitter = null
    this._routingMerger = null

    const l = this._outputChannelL
    const r = this._outputChannelR

    if (l === 0 && r === 1) {
      this.gainNode.connect(this.ctx.destination)
      return
    }

    const numOutputCh = Math.max(l, r) + 1
    const actualCh = Math.min(numOutputCh, this.ctx.destination.maxChannelCount, MAX_OUTPUT_CHANNELS)
    if (actualCh < 2) { this.gainNode.connect(this.ctx.destination); return }

    this.ctx.destination.channelCount = actualCh
    this.ctx.destination.channelCountMode = 'explicit'
    this.gainNode.channelCount = 2
    this.gainNode.channelCountMode = 'explicit'

    const splitter = this.ctx.createChannelSplitter(2)
    const merger = this.ctx.createChannelMerger(actualCh)
    this.gainNode.connect(splitter)
    if (l < actualCh) splitter.connect(merger, 0, l)
    if (r < actualCh) splitter.connect(merger, 1, r)
    merger.connect(this.ctx.destination)
    this._splitter = splitter
    this._routingMerger = merger
  }

  /** No output (a tablet UI: the app on the computer plays the audio track). */
  silent = false
  /** Utišano: "No output" v nastavitvah projekta ali SHOW način brez zvoka. Naloženo ostane (valovna oblika).
   *  AudioContext takrat miruje: sicer cel show računa tišino (1,8 % jedra). Nazaj je v nekaj ms. */
  get muted() { return this._muted }
  set muted(v: boolean) {
    if (v === this._muted) return
    this._muted = v
    this._suspendIfMuted()
    // Vedno, ne glede na ctx.state: suspend() od prej je lahko še na poti in stanje še "running"
    if (!v) this.ctx?.resume().catch(() => {})
  }
  private _muted = false
  private _suspendIfMuted() { if (this._muted) this.ctx?.suspend().catch(() => {}) }

  // Kje je predvajanje začelo: frame na timelineu in čas AudioContexta ob tem trenutku
  private _playFrame = 0
  private _playCtxTime = 0

  play(fromFrame: number) {
    if (this.silent || this.muted || !this.ctx || !this.buffer || !this.gainNode) { this.stop(); return }
    this.stop()
    const offsetSec = (fromFrame - this._startOffsetFrames) / this._fps
    if (offsetSec >= this.buffer.duration) return
    if (this.ctx.state === 'suspended') this.ctx.resume()
    this._playFrame = fromFrame
    this._playCtxTime = this.ctx.currentTime
    this.source = this.ctx.createBufferSource()
    this.source.buffer = this.buffer
    this.source.connect(this.gainNode)
    // Playhead before the audio's start offset: schedule the start for later
    if (offsetSec < 0) this.source.start(this.ctx.currentTime - offsetSec, 0)
    else this.source.start(0, offsetSec)
  }

  stop() {
    if (this.source) {
      try { this.source.stop(0) } catch {}
      this.source.disconnect()
      this.source = null
    }
  }

  /**
   * Sledi playheadu, od koderkoli pride (LTC, ki v Abletonu skače naprej in nazaj, tablica, Play):
   * zvok, ki ne igra, začne; zvok, ki se od playheada razlikuje za več kot FOLLOW_TOLERANCE_S,
   * skoči nanj. Majhne razlike (tresenje LTC, zamik dostave tickov) ostanejo, da zvok ne poskakuje.
   */
  follow(frame: number) {
    if (this.silent || this.muted || !this.buffer) return
    const pos = this.positionFrame()
    if (pos !== null && Math.abs(pos - frame) <= FOLLOW_TOLERANCE_S * this._fps) return
    const now = performance.now()
    if (now - this._followAt < FOLLOW_GAP_MS) return
    this._followAt = now
    this.play(frame)
  }
  private _followAt = -Infinity

  /** Frame na timelineu, ki ga zvok trenutno predvaja; null, ko ne igra. */
  positionFrame(): number | null {
    if (!this.source || !this.ctx) return null
    return this._playFrame + (this.ctx.currentTime - this._playCtxTime) * this._fps
  }

  get isPlaying() { return this.source !== null }

  seek(_frame: number) {
    // Only matters when playing; transport handles stop/play on seek
    this.stop()
  }

  setGain(v: number) {
    if (this.gainNode) this.gainNode.gain.value = Math.max(0, Math.min(2, v))
  }

  setStartOffsetFrames(frames: number) {
    if (frames === this._startOffsetFrames) return
    this._startOffsetFrames = frames
    // Med predvajanjem zvok takoj na novo mesto (F9: follow primerja sličico timelinea, premika
    // začetka zvoka ne vidi)
    const pos = this.positionFrame()
    if (pos !== null) this.play(pos)
  }

  setFps(fps: number) {
    this._fps = fps
  }

  async setOutputDevice(deviceId: string) {
    if (!this.ctx) return
    const ctxAny = this.ctx as any
    if (typeof ctxAny.setSinkId === 'function') {
      try { await ctxAny.setSinkId(deviceId) } catch (e) { console.warn('[AudioEngine] setSinkId:', e) }
    }
    this._rewireOutput()
  }

  get duration() { return this.buffer?.duration ?? 0 }
  get isLoaded() { return this.buffer !== null }
}
