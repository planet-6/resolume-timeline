import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'

// Dostop s tablice: strežnik aplikacije za brskalnik v istem omrežju (src/main/web-server.ts).
// F2a: ni več svojega čipa v zgornji vrstici; stanje kaže pilula Rig (RigStatus.tsx), ta plošča
// (stikalo, QR, povezava) pa je v njenem oknu.
export interface UsbDevice { serial: string; model: string; state: 'ready' | 'linking' | 'unauthorized' | 'offline' | 'error'; error?: string }

export interface RemoteInfo {
  enabled: boolean; running: boolean; port: number; error: string | null
  urls: string[]                                    // the first is the one to use (real network first)
  networks?: { name: string; virtual: boolean }[]   // per url: interface name, virtual (VM, Docker, VPN…)
  network?: boolean                                 // also on Wi-Fi / Ethernet (false: USB only)
  usbAutoOpen?: boolean                             // a tablet plugged in opens the show view by itself
  usbUrl?: string                                   // http://localhost:<port>/?k=… (the tablet on a USB cable)
  usb?: { adb: boolean; devices: UsbDevice[] }      // tablets on USB (usb-tablet.ts)
}

/** USB tablica, ki ima povezavo (adb reverse) nastavljeno. */
export const usbLinked = (info: RemoteInfo | null) => info?.running ? info.usb?.devices.filter(d => d.state === 'ready') ?? [] : []

const api = (window as any).timeline

/** Stanje strežnika za tablice; null = ga ni (brskalnik na razvojnem strežniku). `refresh`
 *  ga prebere znova (omrežje se lahko spremeni, ko je okno odprto). */
export function useTabletAccess() {
  const [info, setInfo] = useState<RemoteInfo | null>(null)
  const refresh = useCallback(() => {
    api.getRemoteServer?.().then((i: RemoteInfo | null) => setInfo(i), () => {})
  }, [])
  useEffect(() => { if (!api.__remote) refresh() }, [refresh])
  // USB tablica pride in odide brez klika: glavni proces pošlje novo stanje
  useEffect(() => api.__remote ? undefined : api.onRemoteChanged?.((i: RemoteInfo) => setInfo(i)), [])
  return { info, setInfo, refresh, remote: !!api.__remote }
}

export function TabletPanel({ info, setInfo }: { info: RemoteInfo; setInfo: (i: RemoteInfo) => void }) {
  const [busy, setBusy] = useState(false)
  const [qr, setQr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [others, setOthers] = useState(false)

  const url = info.urls[0] ?? null
  useEffect(() => {
    if (!url) { setQr(null); return }
    QRCode.toDataURL(url, { margin: 1, width: 168, color: { dark: '#111111', light: '#ffffff' } })
      .then(setQr, () => setQr(null))
  }, [url])

  const toggle = async () => {
    setBusy(true)
    try { setInfo(await api.setRemoteServer(!info.enabled)) } finally { setBusy(false) }
  }
  const toggleNetwork = async () => {
    setBusy(true)
    try { setInfo(await api.setRemoteNetwork(!network)) } finally { setBusy(false) }
  }
  const toggleAutoOpen = async () => {
    setBusy(true)
    try { setInfo(await api.setUsbAutoOpen(!autoOpen)) } finally { setBusy(false) }
  }
  const [openErr, setOpenErr] = useState<string | null>(null)
  const openOn = async (serial: string) => {
    setOpenErr(null)
    const err = await api.openOnUsbTablet?.(serial)
    if (err) setOpenErr(err)
  }
  const network = info.network !== false
  const autoOpen = info.usbAutoOpen !== false
  const usbDevices = info.usb?.devices ?? []
  const copy = (u: string) => {
    navigator.clipboard?.writeText(u).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200) }, () => {})
  }

  return (
    <div className="tablet-panel">
      <div className="tablet-head">
        <b>Tablet access</b>
        <button className={`tablet-switch ${info.enabled ? 'on' : ''}`} onClick={toggle} disabled={busy}
          aria-pressed={info.enabled}>{info.enabled ? 'ON' : 'OFF'}</button>
      </div>
      {!info.enabled && (
        <p className="tablet-note">Turn on to open this app in a browser on a tablet or another computer on the same network. Both show and edit the same timelines.</p>
      )}
      {info.error && <p className="tablet-note danger">Could not start: {info.error}</p>}
      {info.running && (
        <div className="tablet-sect">
          <div className="tablet-sub"><b>USB cable</b><span className="tablet-hint">steadiest: no network, Wake Lock works</span></div>
          {!info.usb?.adb ? (
            <p className="tablet-note">adb not found. Install Android platform tools (<span className="mono">brew install android-platform-tools</span>) to link a tablet on a USB cable.</p>
          ) : !usbDevices.length ? (
            <p className="tablet-note dim">Connect an Android tablet with USB debugging on: it links by itself{autoOpen ? ' and opens the show view in Chrome' : ''}. The link on the tablet:</p>
          ) : usbDevices.map(d => (
            <div key={d.serial} className="tablet-usb">
              <span className={`rig-dot ${d.state === 'ready' ? 'ok' : d.state === 'linking' ? 'off' : 'bad'}`} />
              <span className="tablet-usb-name">{d.model}</span>
              <span className="tablet-usb-state">{d.state === 'ready' ? 'linked' : d.state === 'linking' ? 'linking…'
                : d.state === 'unauthorized' ? 'allow USB debugging on the tablet' : d.state === 'offline' ? 'offline: unplug and plug in again'
                : `could not link: ${d.error ?? 'adb error'}`}</span>
              {d.state === 'ready' && <button className="rig-btn" onClick={() => openOn(d.serial)} title="Open the link in Chrome on this tablet">Open on tablet</button>}
            </div>
          ))}
          {openErr && <p className="tablet-note danger">Could not open: {openErr}</p>}
          {info.usb?.adb && <div className="tablet-sub">
            <span>Open when plugged in</span>
            <button className={`tablet-switch ${autoOpen ? 'on' : ''}`} onClick={toggleAutoOpen} disabled={busy} aria-pressed={autoOpen}
              title={autoOpen ? 'Turn off: the tablet only links, Open on tablet opens the show view' : 'Turn on: a tablet plugged in opens the show view in Chrome by itself'}>
              {autoOpen ? 'ON' : 'OFF'}</button>
          </div>}
          {info.usb?.adb && info.usbUrl && (
            <button className="tablet-url mono" onClick={() => copy(info.usbUrl!)} title="Copy the link (it works only on a tablet on the USB cable)">{info.usbUrl}</button>
          )}
        </div>
      )}
      {info.enabled && (
        <div className="tablet-sub">
          <b>Wi-Fi / Ethernet</b>
          <button className={`tablet-switch ${network ? 'on' : ''}`} onClick={toggleNetwork} disabled={busy} aria-pressed={network}
            title={network ? 'Turn off: only a tablet on the USB cable reaches the app' : 'Turn on: a browser on the same network reaches the app too'}>
            {network ? 'ON' : 'OFF'}</button>
        </div>
      )}
      {info.enabled && !network && <p className="tablet-note dim">Only a tablet on the USB cable reaches the app: nothing on the network can.</p>}
      {info.running && network && !url && <p className="tablet-note danger">This computer is not on a network.</p>}
      {info.running && network && url && (
        <>
          <div className="tablet-qr">{qr && <img src={qr} alt="QR code of the tablet link" width={168} height={168} />}</div>
          <p className="tablet-note">Scan with the tablet's camera, or open (on the same Wi-Fi):</p>
          <button className="tablet-url mono" onClick={() => copy(url)} title="Copy the link">{url}</button>
          {copied && <span className="tablet-copied">Copied</span>}
          {/* A Mac has more addresses (virtual machines, Docker, VPN, Internet Sharing): only if the first doesn't work */}
          {info.urls.length > 1 && (
            <>
              <button className="tablet-others" onClick={() => setOthers(o => !o)} aria-expanded={others}>
                {others ? '▾' : '▸'} Other networks ({info.urls.length - 1})
              </button>
              {others && info.urls.slice(1).map((u, i) => {
                const n = info.networks?.[i + 1]
                return (
                  <button key={u} className="tablet-url mono other" onClick={() => copy(u)} title="Copy the link">
                    {u}{n ? <span className="tablet-if">{n.name}{n.virtual ? ' · virtual' : ''}</span> : null}
                  </button>
                )
              })}
            </>
          )}
          <p className="tablet-note dim">LTC, the audio track and recording stay on this computer. The link holds an access key: share it only with your crew.</p>
        </>
      )}
    </div>
  )
}
