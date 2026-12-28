import { useState, useEffect, useRef } from 'react'
import { useEscape } from './useEscape'
import type { LtcInputSettings, ProjectSettings } from '../../../shared/showfile'
import { ltcBase, ltcOffsetText, parseLtcOffset } from '../../../shared/ltcFollow'
import { NATIVE_PREFIX } from '../ltc-decoder'
import { MAX_OUTPUT_CHANNELS } from '../audio-engine'
import { LtcInputRows, nativeInputFor, type NativeInput } from './LtcInputRows'

// ⚙ Project settings: what the whole showfile shares on this rig (Resolume's address, the LTC
// inputs, the audio output, decks, Follow TC). Saved in the showfile. Each timeline's own clock
// (which input it follows, start TC, fps, freewheel) is in ✎ Edit timeline.

interface Props {
  settings: ProjectSettings
  showfileName: string
  fps: number            // izbranega timelinea: sličice v offsetu
  onSave: (settings: ProjectSettings) => void
  onClose: () => void
}

// Opens the input briefly to read its channel count. Voice processing must be off,
// otherwise Chromium reports a folded-down mono/stereo capture.
async function probeInputChannels(deviceId: string): Promise<number | null> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId }, channelCount: { ideal: 32 },
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      },
    })
    const count = stream.getAudioTracks()[0]?.getSettings().channelCount ?? 1
    stream.getTracks().forEach(t => t.stop())
    return Math.max(1, count)
  } catch { return null }
}

async function probeOutputChannels(deviceId: string): Promise<number | null> {
  const ctx = new AudioContext()
  try {
    const ctxAny = ctx as any
    if (typeof ctxAny.setSinkId === 'function') await ctxAny.setSinkId(deviceId)
    return Math.min(MAX_OUTPUT_CHANNELS, Math.max(2, ctx.destination.maxChannelCount))
  } catch { return null } finally {
    ctx.close().catch(() => {})  // always release: Chromium limits open AudioContexts
  }
}

// "http://10.0.0.5:8080/ " → "10.0.0.5" (ports have their own fields); IPv6 literals stay as typed
function cleanHost(raw: string): string {
  let h = raw.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '')
  if ((h.match(/:/g) ?? []).length === 1) h = h.replace(/:\d*$/, '')
  return h || '127.0.0.1'
}

// Vrednost izbire "No output" (ni id naprave: ti so dolgi hash nizi ali "default")
const NO_OUTPUT = '__none__'

const savedOffset = (v: LtcInputSettings) => typeof v.offset === 'string' ? v.offset : ''

export function ClockSettingsModal({ settings, showfileName, fps, onSave, onClose }: Props) {
  useEscape(onClose)
  const base = ltcBase(fps)
  const [ltcA, setLtcA] = useState(settings.ltcA)
  const [ltcB, setLtcB] = useState(settings.ltcB)
  const [offsetA, setOffsetA] = useState(savedOffset(settings.ltcA))
  const [offsetB, setOffsetB] = useState(savedOffset(settings.ltcB))
  const offsets = { a: parseLtcOffset(offsetA, base), b: parseLtcOffset(offsetB, base) }
  const [audioOutputDevice, setAudioOutputDevice] = useState(settings.audioOut.device ?? '')
  const [audioOutputChannelL, setAudioOutputChannelL] = useState(settings.audioOut.left)
  const [audioOutputChannelR, setAudioOutputChannelR] = useState(settings.audioOut.right)
  // "No output": izbrana naprava ostane shranjena, da se ob ponovnem vklopu vrne
  const [audioOff, setAudioOff] = useState(!!settings.audioOut.off)
  const [playInShow, setPlayInShow] = useState(!!settings.audioOut.playInShow)
  const [host, setHost] = useState(settings.resolume.host)
  const [oscPort, setOscPort] = useState(settings.resolume.oscPort)
  const [restPort, setRestPort] = useState(settings.resolume.restPort)
  const [deckReturn, setDeckReturn] = useState(settings.deckReturn)
  const [followTc, setFollowTc] = useState(settings.followTc)
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([])
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([])
  const [channelCountByDevice, setChannelCountByDevice] = useState<Record<string, number>>({})
  // Izhodi posebej: id "default" imata lahko vhod in izhod; '' = privzeta naprava
  const [outputChannels, setOutputChannels] = useState<Record<string, number>>({})
  // Vhodi kartic prek CoreAudio pomočnika (engine): vsi kanali; okno samo (getUserMedia) da največ 2
  const [nativeInputs, setNativeInputs] = useState<NativeInput[]>([])
  useEffect(() => {
    let live = true
    const api = (window as any).timeline
    api?.ltcNativeInputs?.().then((list: NativeInput[]) => {
      if (live && Array.isArray(list)) setNativeInputs(list)
    }).catch(() => {})
    return () => { live = false }
  }, [])

  // Fetch all audio devices on mount (need media permission for labels)
  useEffect(() => {
    let mounted = true
    ;(async () => {
      try {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true })
          s.getTracks().forEach(t => t.stop())
        } catch {}
        const devices = await navigator.mediaDevices.enumerateDevices()
        if (!mounted) return
        setAudioInputs(devices.filter(d => d.kind === 'audioinput'))
        setAudioOutputs(devices.filter(d => d.kind === 'audiooutput'))
      } catch {}
    })()
    return () => { mounted = false }
  }, [])

  // Probe channel counts when a device is chosen. Channels are only clamped when the user
  // picks a different device; the saved device keeps its saved channel even if the probe
  // under-reports (some interfaces show 2 channels until they are opened natively).
  const channelsRef = useRef({ l: 0, r: 1 })
  channelsRef.current = { l: audioOutputChannelL, r: audioOutputChannelR }
  const initialDevices = useRef({ out: audioOutputDevice })
  // Kanali vhoda okna (samo ko ga pomočnik ne pozna: ta pove vse kanale sam)
  useEffect(() => {
    let cancelled = false
    for (const id of new Set([ltcA.device, ltcB.device])) {
      if (!id || id.startsWith(NATIVE_PREFIX) || channelCountByDevice[id] || nativeInputFor(id, audioInputs, nativeInputs)) continue
      probeInputChannels(id).then(n => { if (!cancelled && n != null) setChannelCountByDevice(prev => ({ ...prev, [id]: n })) })
    }
    return () => { cancelled = true }
  }, [ltcA.device, ltcB.device, audioInputs, nativeInputs])   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false
    probeOutputChannels(audioOutputDevice).then(n => {
      if (cancelled || n == null) return
      setOutputChannels(prev => ({ ...prev, [audioOutputDevice]: n }))
      if (audioOutputDevice !== initialDevices.current.out) {
        // Para na novi napravi ni: prva dva izhoda (ne oba na zadnjem)
        const c = channelsRef.current
        if (Math.max(c.l, c.r) >= n) { setAudioOutputChannelL(0); setAudioOutputChannelR(1) }
      }
    })
    return () => { cancelled = true }
  }, [audioOutputDevice])

  const ltcSettings = ({ offset: _o, ...v }: LtcInputSettings, saved: LtcInputSettings, text: string): LtcInputSettings => {
    // Nedotaknjen offset ostane, kot je (vpisan je bil morda na timelineu z drugim fps)
    const offset = text === savedOffset(saved) ? text : ltcOffsetText(parseLtcOffset(text, base) ?? 0, base)
    // Kanal 3+ prek okna ne gre: ista kartica prek pomočnika
    const native = v.channel > 1 && !v.device?.startsWith(NATIVE_PREFIX) ? nativeInputFor(v.device ?? '', audioInputs, nativeInputs) : null
    return { ...v, ...(native ? { device: NATIVE_PREFIX + native.uid } : {}), ...(offset ? { offset } : {}) }
  }
  const invalid = offsets.a === null || offsets.b === null
  const handleSave = () => {
    if (invalid) return
    onSave({
      // "http://10.0.0.5:8080/ " → "10.0.0.5": ports have their own fields
      resolume: { host: cleanHost(host), oscPort, restPort },
      ltcA: ltcSettings(ltcA, settings.ltcA, offsetA), ltcB: ltcSettings(ltcB, settings.ltcB, offsetB),
      audioOut: {
        device: audioOutputDevice || undefined, left: audioOutputChannelL, right: audioOutputChannelR,
        ...(audioOff ? { off: true } : {}), ...(playInShow ? { playInShow: true } : {}),
      },
      deckReturn, followTc,
    })
    onClose()
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">Project settings <span className="modal-title-sub">{showfileName}</span></span>
          <button className="btn ghost modal-close" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </div>

        <div className="modal-body">
          {/* ── Audio ── */}
          <div className="modal-section">
            <div className="modal-section-title">Audio</div>
            <Row label="Audio output">
              <select
                className="modal-inp modal-sel-wide" aria-label="Audio output device"
                value={audioOff ? NO_OUTPUT : audioOutputDevice}
                onChange={e => {
                  const v = e.target.value
                  setAudioOff(v === NO_OUTPUT)
                  if (v !== NO_OUTPUT) setAudioOutputDevice(v)
                }}
              >
                <option value={NO_OUTPUT}>No output</option>
                <option value="">— default device —</option>
                {audioOutputs.map(d => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Audio output ${d.deviceId.slice(0, 8)}`}
                  </option>
                ))}
              </select>
              {(() => {
                // Toliko, kot jih ima naprava; shranjen kanal ostane viden, tudi če je zdaj priklopljena druga
                const n = Math.max(outputChannels[audioOutputDevice] ?? 2, audioOutputChannelL + 1, audioOutputChannelR + 1)
                const opts = Array.from({ length: n }, (_, i) => <option key={i} value={i}>Ch {i + 1}</option>)
                return <>
                  <select className="modal-inp modal-sel" aria-label="Left output channel" value={audioOutputChannelL} disabled={audioOff}
                    onChange={e => setAudioOutputChannelL(Number(e.target.value))}
                    title="Left channel">{opts}</select>
                  <select className="modal-inp modal-sel" aria-label="Right output channel" value={audioOutputChannelR} disabled={audioOff}
                    onChange={e => setAudioOutputChannelR(Number(e.target.value))}
                    title="Right channel">{opts}</select>
                  <span className="modal-hint inline">L / R</span>
                </>
              })()}
            </Row>
            <Row label="In SHOW">
              <label className="modal-check" title="Off: the audio track goes silent when you switch to SHOW and plays again back in SETUP. The waveform stays, timecode and cues are not affected.">
                <input type="checkbox" checked={playInShow} disabled={audioOff} onChange={e => setPlayInShow(e.target.checked)} />
                <span>Play the audio track in SHOW mode</span>
              </label>
            </Row>
            <LtcInputRows label="SMPTE A" value={ltcA} onChange={setLtcA} offsetText={offsetA} onOffsetText={setOffsetA}
              audioInputs={audioInputs} nativeInputs={nativeInputs} windowChannels={channelCountByDevice[ltcA.device ?? '']} base={base} />
            <LtcInputRows label="SMPTE B" value={ltcB} onChange={setLtcB} offsetText={offsetB} onOffsetText={setOffsetB}
              audioInputs={audioInputs} nativeInputs={nativeInputs} windowChannels={channelCountByDevice[ltcB.device ?? '']} base={base} />
            <span className="modal-hint modal-hint-indent">
              SMPTE A/B are two separate LTC inputs. Which one a timeline follows, and from which start TC, is set per timeline in ✎ Edit timeline. The offset is added to all timecode on its input: + when it comes late, - when it comes early.
            </span>
            <Row label="Follow TC">
              <label className="modal-check" title="Incoming LTC selects the timeline whose start TC it belongs to (one song per TC range), and it plays from the right place. Also the FOLLOW TC chip next to the clock.">
                <input type="checkbox" checked={followTc} onChange={e => setFollowTc(e.target.checked)} />
                <span>Incoming LTC selects its timeline (no GO needed)</span>
              </label>
            </Row>
          </div>

          {/* ── Resolume ── */}
          <div className="modal-section">
            <div className="modal-section-title">Resolume</div>
            <Row label="Host">
              <input className="modal-inp modal-inp-mid" value={host}
                onChange={e => setHost(e.target.value)} />
            </Row>
            <Row label="OSC port">
              <input type="number" className="modal-inp modal-num" value={oscPort}
                onChange={e => setOscPort(Number(e.target.value))} />
            </Row>
            <Row label="REST port">
              <input type="number" className="modal-inp modal-num" value={restPort}
                onChange={e => setRestPort(Number(e.target.value))} />
            </Row>
            <Row label="Decks">
              <label className="modal-check" title="A cue from another deck makes Resolume show that deck to fire its clip. With this on, Resolume goes back to the deck it was showing; the clip keeps playing.">
                <input type="checkbox" checked={deckReturn} onChange={e => setDeckReturn(e.target.checked)} />
                <span>Return to the previous deck after firing a cue from another deck</span>
              </label>
            </Row>
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn modal-primary" disabled={invalid} title={invalid ? 'The offset must be HH:MM:SS:FF, with + or - in front' : undefined} onClick={handleSave}>Save</button>
        </div>
      </div>
    </div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="modal-row">
      <span className="modal-label">{label}</span>
      <div className="modal-control">{children}</div>
    </div>
  )
}
