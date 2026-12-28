import { useRef, useState } from 'react'
import type { LtcInputSettings } from '../../../shared/showfile'
import { ltcOffsetText, parseLtcOffset } from '../../../shared/ltcFollow'
import { NATIVE_PREFIX } from '../ltc-decoder'

// Rig settings: en vhod SMPTE (naprava, kanal, offset). Okno samo (getUserMedia) bere največ kanala 1 in 2;
// vsak vhod kartice bere CoreAudio pomočnik v enginu ("native:<UID>"). Ista kartica je v seznamu enkrat:
// izbira, shranjena prej kot vhod okna, kaže vse kanale kartice in na pomočnika preide z izbiro kanala 3+.

export interface NativeInput { uid: string; name: string; channels: number }

/** Kartica pomočnika za vhod okna ('' = privzeti vhod), po imenu; null = ni je ali ni enolična. */
export function nativeInputFor(device: string, inputs: MediaDeviceInfo[], native: NativeInput[]): NativeInput | null {
  if (device.startsWith(NATIVE_PREFIX)) return native.find(n => NATIVE_PREFIX + n.uid === device) ?? null
  // Chromium imenu doda vrsto: "BlackHole 2ch (Virtual)", "Scarlett 18i8 USB (1235:8214)", "Default - ..."
  const label = (inputs.find(d => d.deviceId === (device || 'default'))?.label ?? '').replace(/^Default - /, '')
  const hits = native.filter(n => label === n.name || label.startsWith(`${n.name} (`))
  const longest = Math.max(0, ...hits.map(n => n.name.length))
  const best = hits.filter(n => n.name.length === longest)
  return best.length === 1 ? best[0] : null
}

interface Props {
  label: string
  value: LtcInputSettings
  onChange: (v: LtcInputSettings) => void
  audioInputs: MediaDeviceInfo[]
  nativeInputs: NativeInput[]
  windowChannels: number | undefined   // kanali vhoda okna, ko ga pomočnik ne pozna
  base: number                         // sličic timecoda na sekundo
  offsetText: string
  onOffsetText: (t: string) => void
}

export function LtcInputRows({ label, value, onChange, audioInputs, nativeInputs, windowChannels, base, offsetText, onOffsetText }: Props) {
  const device = value.device ?? ''
  const native = nativeInputFor(device, audioInputs, nativeInputs)
  const channels = Math.max(native?.channels ?? windowChannels ?? 2, value.channel + 1)
  const setDevice = (id: string) => {
    const n = nativeInputFor(id, audioInputs, nativeInputs)
    // Privzeti vhod bere okno (kanala 1 in 2), dokler ni izbran kanal 3+
    onChange({ ...value, device: id || undefined, channel: Math.min(value.channel, id ? (n?.channels ?? value.channel + 1) - 1 : Math.min(1, (n?.channels ?? 2) - 1)) })
  }
  // Kanal 3+ bere samo pomočnik
  const setChannel = (channel: number) =>
    onChange({ ...value, channel, ...(channel > 1 && native ? { device: NATIVE_PREFIX + native.uid } : {}) })
  const others = audioInputs.filter(d => !nativeInputFor(d.deviceId, audioInputs, nativeInputs)
    && (!nativeInputs.length || d.deviceId === device))
  const frames = parseLtcOffset(offsetText, base)
  const step = (d: number) => onOffsetText(ltcOffsetText((frames ?? 0) + d, base))
  const [focused, setFocused] = useState(false)
  const typed = useRef(false)   // samo vpisan zapis se uredi, shranjen ostane, kot je
  return (
    <>
      <div className="modal-row">
        <span className="modal-label">{label}</span>
        <div className="modal-control">
          <select className="modal-inp modal-sel-wide" aria-label={`${label} device`}
            value={device && native ? NATIVE_PREFIX + native.uid : device} onChange={e => setDevice(e.target.value)}>
            <option value="">Default input</option>
            {nativeInputs.length > 0 && (
              <optgroup label="Audio interfaces">
                {nativeInputs.map(d => <option key={d.uid} value={NATIVE_PREFIX + d.uid}>{d.name} · {d.channels} ch</option>)}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label={nativeInputs.length ? 'Saved input (channels 1-2 only)' : 'Audio inputs'}>
                {others.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || `Audio input ${d.deviceId.slice(0, 8)}`}</option>)}
              </optgroup>
            )}
            {device.startsWith(NATIVE_PREFIX) && !native && <option value={device}>Not connected</option>}
          </select>
          <select className="modal-inp modal-sel" aria-label={`${label} channel`} value={value.channel} onChange={e => setChannel(Number(e.target.value))}>
            {Array.from({ length: channels }, (_, i) => <option key={i} value={i}>Ch {i + 1}</option>)}
          </select>
        </div>
      </div>
      <div className="modal-row">
        <span className="modal-label">Offset {label.slice(-1)}</span>
        <div className="modal-control" title="Added to the incoming timecode before anything else. + runs the timelines ahead (for timecode that comes late), - holds them back. Start TCs stay as they are.">
          <button type="button" className="btn modal-step" aria-label={`Offset ${label.slice(-1)} one frame back`} onClick={() => step(-1)}>-</button>
          <input className={`modal-inp modal-offset${frames === null ? ' invalid' : ''}`} aria-label={`Offset ${label.slice(-1)}`}
            value={offsetText} placeholder={focused ? '' : '00:00:00:00'} spellCheck={false}
            onFocus={() => setFocused(true)}
            onBlur={() => { setFocused(false); if (typed.current && frames !== null) onOffsetText(ltcOffsetText(frames, base)); typed.current = false }}
            onChange={e => { typed.current = true; onOffsetText(e.target.value) }} />
          <button type="button" className="btn modal-step" aria-label={`Offset ${label.slice(-1)} one frame ahead`} onClick={() => step(1)}>+</button>
          <span className="modal-hint inline">{frames === null ? 'HH:MM:SS:FF, with + or - in front' : '±HH:MM:SS:FF, or just frames'}</span>
        </div>
      </div>
    </>
  )
}
