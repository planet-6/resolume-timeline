// Dev-only bridge: runs the real engine inside the Vite dev server so the renderer can be
// opened in a plain browser (Chrome) without Electron. Start with `npm run web`.
// The engine and the HTTP API are the app's own (src/main/engine-host.ts, web-server.ts).
import type { Plugin } from 'vite'
import { EngineHost } from '../main/engine-host'
import { handleTl } from '../main/web-server'
import { UsbTablets } from '../main/usb-tablet'

export function timelineBridge(): Plugin {
  // Isti engine tudi za `vite preview` (produkcijska gradnja okna: meritve brez razvojnega Reacta)
  const attach = (server: { config?: { server?: { port?: number }; preview?: { port?: number } }; middlewares: { use: (fn: (req: any, res: any, next: () => void) => void) => void }; httpServer?: { on: (ev: string, fn: () => void) => void } | null }) => {
    // As in the app (main/index.ts): an error is logged, the engine (and the dev server) stay
    process.on('unhandledRejection', e => console.error('[unhandledRejection]', e))
    process.on('uncaughtException', e => console.error('[uncaughtException]', e))
    const host = new EngineHost()
    server.middlewares.use((req, res, next) => {
      handleTl(host, req, res).then(handled => { if (!handled) next() }, next)
    })
    // Tablica na USB kablu (adb reverse) samo na izrecno željo: `TL_USB=1 npm run web`. Razvojni most
    // nima ključa in daje vse metode (tudi showfileWrite), prek preslikave pa bi ga dosegla vsaka
    // aplikacija na tablici. Zapakirana aplikacija vedno zahteva ključ.
    const usb = process.env['TL_USB'] === '1' ? new UsbTablets() : null
    if (usb) {
      const port = server.config?.server?.port ?? 5174
      usb.onChange(s => console.log('[usb]', s.adb ? s.devices.map(d => `${d.model}: ${d.state}${d.error ? ` (${d.error})` : ''}`).join(', ') || 'no device' : 'adb not found'))
      usb.setAutoOpen(`http://localhost:${port}/`)
      usb.setPorts([port])
    }
    server.httpServer?.on('close', () => { usb?.stop(); host.dispose() })
  }
  return {
    name: 'timeline-bridge',
    configureServer: attach,
    configurePreviewServer: attach,
  }
}
