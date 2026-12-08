import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'

// Dostop s tablice: strežnik aplikacije za brskalnik v istem omrežju (src/main/web-server.ts).
// F2a: ni več svojega čipa v zgornji vrstici; stanje kaže pilula Rig (RigStatus.tsx), ta plošča
// (stikalo, QR, povezava) pa je v njenem oknu.
export interface RemoteInfo {
  enabled: boolean; running: boolean; port: number; error: string | null
  urls: string[]                                    // the first is the one to use (real network first)
  networks?: { name: string; virtual: boolean }[]   // per url: interface name, virtual (VM, Docker, VPN…)
}

const api = (window as any).timeline

/** Stanje strežnika za tablice; null = ga ni (brskalnik na razvojnem strežniku). `refresh`
 *  ga prebere znova (omrežje se lahko spremeni, ko je okno odprto). */
export function useTabletAccess() {
  const [info, setInfo] = useState<RemoteInfo | null>(null)
  const refresh = useCallback(() => {
    api.getRemoteServer?.().then((i: RemoteInfo | null) => setInfo(i), () => {})
  }, [])
  useEffect(() => { if (!api.__remote) refresh() }, [refresh])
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
      {info.running && !url && <p className="tablet-note danger">This computer is not on a network.</p>}
      {info.running && url && (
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
