import { useCallback, useEffect, useRef, useState } from 'react'
import type { LtcInputSettings } from '../../../shared/showfile'
import { useDismiss } from './useEscape'
import { useTabletAccess, TabletPanel, usbLinked } from './TabletAccess'
import { NATIVE_PREFIX } from '../ltc-decoder'

// Pilula Rig v zgornji vrstici (F2a): ● Arena · Deck 1 · Tablet on. Klik odpre okno s stanjem
// opreme: Arena (naslov, vrata, povezava, Reconnect), deck, dostop s tablice, vhoda LTC A / B
// (naprava in kanal iz nastavitev showfila) in "Rig settings…" (prej ⚙ Project settings).

export interface LtcRig {
  a: LtcInputSettings
  b: LtcInputSettings
  used: { a: boolean; b: boolean }   // ali ga uporablja kateri timeline
  input: 'a' | 'b'                   // vhod, ki ga dekoder zdaj bere
  active: boolean                    // timecode prihaja
}

interface Props {
  connected: boolean
  host: string; oscPort: number; restPort: number
  deck: { index: number; name: string; color: string; count: number } | null
  ltc: LtcRig
  playing: boolean
  settingsDisabled: boolean          // SHOW ali tablica: nastavitve se urejajo na računalniku v SETUP
  onReconnect: () => void
  onSettings: () => void
}

export function RigStatus({ connected, host, oscPort, restPort, deck, ltc, playing, settingsDisabled, onReconnect, onSettings }: Props) {
  const [open, setOpen] = useState(false)
  const [tabletOpen, setTabletOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, rootRef, close)
  const tablet = useTabletAccess()
  // Imena vhodnih naprav (brez dovoljenja za mikrofon jih brskalnik ne pove: takrat samo "Input device")
  const [labels, setLabels] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!open) { setTabletOpen(false); return }
    tablet.refresh()
    navigator.mediaDevices?.enumerateDevices?.().then(list => {
      const m: Record<string, string> = {}
      for (const d of list) if (d.kind === 'audioinput' && d.deviceId && d.label) m[d.deviceId] = d.label
      setLabels(p => ({ ...p, ...m }))
    }, () => {})
    // Kartice prek pomočnika ("native:<UID>") po imenu
    ;(window as any).timeline?.ltcNativeInputs?.().then((list: { uid: string; name: string }[]) => {
      if (Array.isArray(list)) setLabels(p => ({ ...p, ...Object.fromEntries(list.map(d => [NATIVE_PREFIX + d.uid, d.name])) }))
    }).catch(() => {})
  }, [open])   // eslint-disable-line react-hooks/exhaustive-deps

  const info = tablet.info
  const usbTabs = usbLinked(info)
  const tabletWord = tablet.remote ? 'Tablet view' : info ? (usbTabs.length ? 'Tablet USB' : info.running ? 'Tablet on' : 'Tablet off') : null
  // Vrstica pod "Access on": USB tablica in / ali naslov v omrežju
  const tabletWhere = info?.running
    ? [usbTabs.length ? `USB · ${usbTabs.map(d => d.model).join(', ')}` : '',
       info.network === false ? 'USB only' : info.urls[0] ? info.urls[0].replace(/^https?:\/\//, '').replace(/[/?].*$/, '') : ''].filter(Boolean).join(' · ')
    : ''

  const ltcRow = (k: 'a' | 'b') => {
    const cfg = ltc[k]
    const name = cfg.device ? labels[cfg.device] ?? 'Input device' : 'Default input'
    const reading = ltc.input === k && ltc.used[k]
    const state = !ltc.used[k] ? 'not used by any timeline'
      : !reading ? `not read now (the open timeline uses LTC ${ltc.input.toUpperCase()})`
      : ltc.active ? 'signal OK' : playing ? 'NO SIGNAL' : 'no signal (stopped)'
    const dot = reading && ltc.active ? 'ok' : reading && playing ? 'bad' : 'off'
    return (
      <div className="rig-row" key={k}>
        <span className="rig-label">LTC {k.toUpperCase()}</span>
        <div className="rig-body">
          <div className="rig-main"><span className={`rig-dot ${dot}`} />{name} · input {cfg.channel + 1}{cfg.offset ? ` · ${cfg.offset}` : ''}</div>
          <div className={`rig-sub mono${dot === 'bad' ? ' danger' : ''}`}>{state}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="menu-anchor rig" ref={rootRef}>
      <button className={`rig-pill${connected ? '' : ' offline'}`} aria-expanded={open} aria-haspopup="dialog"
        onClick={() => setOpen(o => !o)}
        title={`${connected ? `Arena connected (${host})` : 'Arena is unreachable'}${deck ? ` · Deck ${deck.index} of ${deck.count}` : ''}${tabletWord ? ` · ${tabletWord}` : ''}\nClick: rig status, Reconnect, Rig settings`}>
        <span className="rig-seg arena">
          {connected ? <><span className="rig-dot ok" />Arena</> : <>✕ Arena offline</>}
        </span>
        {deck && <>
          <span className="rig-sep" />
          <span className="rig-seg"><span className="rig-dot sq" style={{ background: deck.color }} />Deck {deck.index}</span>
        </>}
        {tabletWord && <>
          <span className="rig-sep" />
          <span className={`rig-seg dim${info?.running || tablet.remote ? ' on' : ''}`}>{tabletWord}</span>
        </>}
        <span className="rig-caret">▾</span>
      </button>

      {open && (
        <div className="rig-pop" role="dialog" aria-label="Rig status">
          <div className="rig-row">
            <span className="rig-label">Arena</span>
            <div className="rig-body">
              <div className="rig-main"><span className={`rig-dot ${connected ? 'ok' : 'bad'}`} />{connected ? 'Connected' : 'Not connected'} · {host}</div>
              <div className="rig-sub mono">OSC {oscPort} · REST {restPort}</div>
            </div>
          </div>
          <div className="rig-row">
            <span className="rig-label">Deck</span>
            <div className="rig-body">
              {deck ? <>
                <div className="rig-main"><span className="rig-dot sq" style={{ background: deck.color }} />Deck {deck.index} of {deck.count} · {deck.name}</div>
                <div className="rig-sub mono">the deck selected in Arena</div>
              </> : <>
                <div className="rig-main"><span className="rig-dot off sq" />No deck</div>
                <div className="rig-sub mono">{connected ? 'reading the composition…' : 'Arena is not connected'}</div>
              </>}
            </div>
          </div>
          {(info || tablet.remote) && (
            <div className="rig-row">
              <span className="rig-label">Tablet</span>
              <div className="rig-body">
                {tablet.remote ? <>
                  <div className="rig-main"><span className="rig-dot ok" />This is the tablet view</div>
                  <div className="rig-sub mono">LTC, audio and recording run on the computer</div>
                </> : <>
                  <div className="rig-main"><span className={`rig-dot ${info!.running ? 'ok' : 'off'}`} />Access {info!.running ? 'on' : 'off'}</div>
                  <div className="rig-sub mono">{info!.running ? tabletWhere || 'no network: connect a tablet on USB' : info!.error ? 'could not start' : 'a browser on the same network or a USB cable'}</div>
                </>}
              </div>
              {!tablet.remote && (
                <button className="rig-btn" aria-expanded={tabletOpen} onClick={() => setTabletOpen(o => !o)}
                  title="Turn tablet access on or off, QR code and link">{tabletOpen ? 'Hide' : info!.running ? 'Link…' : 'Set up…'}</button>
              )}
            </div>
          )}
          {tabletOpen && info && <div className="rig-tablet"><TabletPanel info={info} setInfo={tablet.setInfo} /></div>}
          {ltcRow('a')}
          {(ltc.used.b || ltc.b.device) && ltcRow('b')}
          <div className="rig-foot">
            <button className={`rig-btn${connected ? '' : ' strong'}`} onClick={onReconnect} title="Connect to Arena again (OSC and REST)">Reconnect</button>
            <span className="spacer" />
            <span>Per showfile</span>
            <button className="rig-btn strong" disabled={settingsDisabled}
              onClick={() => { setOpen(false); onSettings() }}
              title={settingsDisabled ? 'Rig settings are made in SETUP on the computer running the app'
                : 'Arena address and ports, LTC inputs, audio output, deck return, Follow TC (saved in the showfile)'}>
              Rig settings…
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
