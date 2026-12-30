// LTC (Linear Timecode) decoder using Web Audio API AudioWorklet.
// The worklet decodes bi-phase mark encoded SMPTE timecode from an audio input.

import { LTC_WORKLET_CODE } from '../../shared/ltcWorklet'

// AudioWorklet processor injected as a Blob URL to avoid build tool complications.
// Tested offline against a SMPTE 12M encoder: npm run test:ltc (scripts/ltc-test.mjs).
const WORKLET_CODE = LTC_WORKLET_CODE

/** Naprava LTC iz CoreAudio pomočnika (ProjectSettings ltcA.device = "native:<UID>"). */
export const NATIVE_PREFIX = 'native:'

/** Sličica z vhoda kartice: engine jo je že uporabil (F5c); okno jo samo prikaže. */
export interface EngineLtcFrame { outside: boolean; lostAfterMs?: number }
export type LTCFrameCallback = (ltcAbsFrame: number, hh: number, mm: number, ss: number, ff: number, engine?: EngineLtcFrame) => void

const NO_ACCESS = 'no access to the audio input (microphone permission or device missing)'

/** Napaka vhoda v besedah operaterja (brez imena vhoda: "LTC A: " doda App). Surovo besedilo
 *  (getUserMedia, AudioWorklet, CoreAudio pomočnik) gre samo v namig in konzolo. */
export function ltcErrorText(raw: string): string {
  const ch = /(\d+) channels?, channel (\d+)/.exec(raw)
  if (ch) return `the input has ${ch[1]} channel${ch[1] === '1' ? '' : 's'}, channel ${ch[2]} can't be read`
  if (/NotAllowed|Permission|permission|NotFound|not found|NotReadable|Overconstrained|no channels|could not open|no input unit/.test(raw)) return NO_ACCESS
  if (/helper is missing/.test(raw)) return 'the LTC input helper is missing (rebuild or reinstall the app)'
  if (/cannot read native/.test(raw)) return 'this window cannot read the audio interface input (only the app on the computer can)'
  if (/worklet/i.test(raw)) return 'the audio worklet could not start'
  return 'the audio input stopped or could not start'
}

export class LTCDecoder {
  private ctx: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private splitter: ChannelSplitterNode | null = null
  private merger: ChannelMergerNode | null = null
  private stream: MediaStream | null = null
  private worklet: AudioWorkletNode | null = null
  private _fps = 25

  onFrame?: LTCFrameCallback
  /** msg = besedilo za operaterja (ltcErrorText), raw = izvirna napaka za namig in konzolo. */
  onError?: (msg: string, raw: string) => void
  /** Opozorilo, ki ga sličice ne pobrišejo (fps signala ni fps projekta); brez njega gre v onError. */
  onWarning?: (msg: string) => void
  /** Signal je izginil (zaznano v workletu, po zvočni uri; enkrat do naslednje sličice). */
  onLost?: () => void
  private _lostMs = 400

  // Bumped by every start()/stop(); an in-flight start() that sees it change abandons its own resources
  private _gen = 0

  get isRunning() { return this.ctx !== null || this.nativeRunning }
  /** Vhod kartice: transport, Follow TC, izgubo in REC ARENA vodi engine; okno samo prikazuje. */
  get engineApplies() { return this.nativeRunning }

  // Vhod kartice prek CoreAudio pomočnika v enginu (naprava "native:<UID>"): vsak kanal, ne samo 1-2
  private nativeOff: (() => void) | null = null
  private get api() { return (window as any).timeline }

  async start(deviceId: string | undefined, channelIndex: number, fps: number): Promise<void> {
    const gen = ++this._gen
    await this._teardown()
    if (gen !== this._gen) return
    this._fps = fps
    if (deviceId?.startsWith(NATIVE_PREFIX)) { this.startNative(deviceId.slice(NATIVE_PREFIX.length), channelIndex, fps); return }

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // Voice processing would smear the LTC square wave and fold channels down
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          channelCount: { ideal: 32 },
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
      })
    } catch (e) {
      if (gen === this._gen) this.onError?.(NO_ACCESS, `getUserMedia: ${e}`)
      return
    }
    if (gen !== this._gen) { stream.getTracks().forEach(t => t.stop()); return }

    const ctx = new AudioContext({ latencyHint: 'interactive' })
    const abandon = () => { stream.getTracks().forEach(t => t.stop()); return ctx.close().catch(() => {}) }

    const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' })
    const url = URL.createObjectURL(blob)
    try {
      await ctx.audioWorklet.addModule(url)
    } catch (e) {
      if (gen === this._gen) this.onError?.('the audio worklet could not start', `AudioWorklet: ${e}`)
      await abandon()
      return
    } finally {
      URL.revokeObjectURL(url)
    }
    if (gen !== this._gen) { await abandon(); return }

    const source = ctx.createMediaStreamSource(stream)
    const worklet = new AudioWorkletNode(ctx, 'ltc-processor')
    worklet.port.postMessage({ fps, lostMs: this._lostMs })
    this.warnedFps = false
    worklet.port.onmessage = (e) => {
      if (e.data.lost) { this.onLost?.(); return }
      const { hh, mm, ss, ff, fps: ltcFps } = e.data
      // 50/60 fps projects are fed 25/30 fps LTC: one LTC frame spans two project frames
      const perLtcFrame = this._fps > 30 ? 2 : 1
      // A frame is decoded when its sync word ends, i.e. when the next frame starts: + 1 LTC frame
      const absFrame = ((hh * 3600 + mm * 60 + ss) * this._fps) + (ff + 1) * perLtcFrame
      if (ltcFps && !this.warnedFps && Math.round(this._fps / perLtcFrame) !== ltcFps) {
        this.warnedFps = true
        const w = `the signal is ${ltcFps} fps, the project ${this._fps} fps`
        if (this.onWarning) this.onWarning(w); else this.onError?.(w, w)
      }
      this.onFrame?.(absFrame, hh, mm, ss, ff)
    }

    // Route the selected channel to the worklet. source.channelCount is the AudioNode
    // attribute (always 2), not the device's channel count.
    const numCh = stream.getAudioTracks()[0]?.getSettings().channelCount ?? 2
    // Kanal, ki ga vhod ne da (Chromium odpre največ 2 kanala), se ne bere: prej je dekoder brez
    // opozorila bral kanal 1, torej lahko napačen signal
    if (channelIndex >= numCh) {
      this.onError?.(`the input has ${numCh} channel${numCh === 1 ? '' : 's'}, channel ${channelIndex + 1} can't be read`,
        `getUserMedia gave ${numCh} channel(s), channel ${channelIndex + 1} requested`)
      this.ctx = ctx; this.source = source; this.stream = stream; this.worklet = worklet
      return
    }
    if (channelIndex > 0 && numCh > channelIndex) {
      const splitter = ctx.createChannelSplitter(numCh)
      const merger = ctx.createChannelMerger(1)
      source.connect(splitter)
      splitter.connect(merger, channelIndex, 0)
      merger.connect(worklet)
      this.splitter = splitter
      this.merger = merger
    } else {
      source.connect(worklet)
    }

    this.ctx = ctx
    this.source = source
    this.stream = stream
    this.worklet = worklet
  }

  private startNative(uid: string, channelIndex: number, fps: number) {
    const api = this.api
    if (!api?.ltcNativeStart) { const raw = 'This window cannot read native LTC inputs'; this.onError?.(ltcErrorText(raw), raw); return }
    this.warnedFps = false
    this.nativeOff = api.onLtcNative((m: { hh?: number; mm?: number; ss?: number; ff?: number; fps?: number; lost?: boolean; error?: string; outside?: boolean; lostAfterMs?: number }) => {
      if (m.error) { this.onError?.(ltcErrorText(m.error), m.error); return }
      if (m.lost) { this.onLost?.(); return }
      if (m.hh === undefined) return
      const { hh, mm, ss, ff } = m as Required<typeof m>
      // Kot v AudioWorklet poti: 50/60 fps projekt dobi 25/30 fps LTC; sličica je dekodirana ob začetku naslednje
      const perLtcFrame = this._fps > 30 ? 2 : 1
      const absFrame = ((hh * 3600 + mm * 60 + ss) * this._fps) + (ff + 1) * perLtcFrame
      if (m.fps && !this.warnedFps && Math.round(this._fps / perLtcFrame) !== m.fps) {
        this.warnedFps = true
        const w = `the signal is ${m.fps} fps, the project ${this._fps} fps`
        if (this.onWarning) this.onWarning(w); else this.onError?.(w, w)
      }
      this.onFrame?.(absFrame, hh, mm, ss, ff, { outside: !!m.outside, lostAfterMs: m.lostAfterMs })
    })
    this.nativeRunning = true
    api.ltcNativeStart(uid, channelIndex, fps, this._lostMs)
  }
  private nativeRunning = false

  async stop(): Promise<void> {
    this._gen++
    await this._teardown()
  }

  private async _teardown(): Promise<void> {
    if (this.nativeRunning) { this.nativeRunning = false; this.nativeOff?.(); this.nativeOff = null; this.api?.ltcNativeStop?.() }
    // Detach synchronously so isRunning is false immediately and a later start() can't be clobbered
    const { ctx, source, splitter, merger, stream, worklet } = this
    this.ctx = null; this.source = null; this.splitter = null; this.merger = null
    this.stream = null; this.worklet = null
    worklet?.port.close()
    worklet?.disconnect()
    merger?.disconnect()
    splitter?.disconnect()
    source?.disconnect()
    stream?.getTracks().forEach(t => t.stop())
    if (ctx) { try { await ctx.close() } catch {} }
  }

  /** Drug timeline ali popravljen fps: opozorilo o fps signala se presodi znova. Dekoderja se ne dotakne:
   *  dolžino bita meri iz signala, nov fps bi mu meritev sredi signala pobrisal. */
  setFps(fps: number) {
    if (fps === this._fps) return
    this._fps = fps
    this.warnedFps = false
  }
  private warnedFps = false

  /** Po koliko ms brez sličice je signal izgubljen (freewheel timelinea). */
  setLostMs(ms: number) {
    if (!(ms > 0) || ms === this._lostMs) return
    this._lostMs = ms
    this.worklet?.port.postMessage({ lostMs: ms })
    if (this.nativeRunning) this.api?.ltcNativeSet?.({ lostMs: ms })
  }

  static async getAudioInputs(): Promise<MediaDeviceInfo[]> {
    // Request access first so labels are populated
    try { await navigator.mediaDevices.getUserMedia({ audio: true }).then(s => s.getTracks().forEach(t => t.stop())) } catch {}
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter(d => d.kind === 'audioinput')
  }
}
