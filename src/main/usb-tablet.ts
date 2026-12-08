// Tablica na USB kablu: ko je Android naprava priklopljena (USB debugging), ji `adb reverse`
// preslika localhost:<port> na ta računalnik. Tablica potem odpre http://localhost:<port>
// brez omrežja (brez hotspota, brez motenj v etru), localhost je varen kontekst (Wake Lock).
// Preslikava se izgubi ob izklopu kabla, ponovnem zagonu adb ali Maca: zato spremljamo naprave
// (`adb track-devices`) in jo ob vsaki napravi znova nastavimo, vsakih nekaj sekund pa preverimo.
import { spawn, execFile, type ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export interface UsbDevice {
  serial: string
  model: string                // "SM T733" (adb's model with _ as space)
  state: 'ready' | 'linking' | 'unauthorized' | 'offline' | 'error'
  error?: string
}

export interface UsbStatus {
  adb: boolean                 // adb found on this computer
  devices: UsbDevice[]
}

// Chrome odpre povezavo z istim application_id v zavihku, ki ga je že odprl: ob vsakem priklopu
// se stran osveži v istem zavihku, novi zavihki se ne kopičijo
const CHROME_APP_ID = 'resolume-timeline'
const KEYCODE_WAKEUP = '224'

const CHECK_MS = 5000          // reverse --list per device: the link can vanish without a device event
const RESTART_MS = 3000        // track-devices ended (adb server restarted / killed): start again

/** adb: the packaged app doesn't get the shell's PATH (Homebrew), so the usual places first. */
export function findAdb(): string | null {
  const env = process.env['ANDROID_HOME'] ?? process.env['ANDROID_SDK_ROOT']
  const candidates = [
    '/opt/homebrew/bin/adb', '/usr/local/bin/adb',
    join(homedir(), 'Library/Android/sdk/platform-tools/adb'),
    ...(env ? [join(env, 'platform-tools/adb')] : []),
    ...(process.env['PATH'] ?? '').split(':').filter(Boolean).map(d => join(d, 'adb')),
  ]
  return candidates.find(p => { try { return existsSync(p) } catch { return false } }) ?? null
}

const run = (adb: string, args: string[], timeoutMs = 4000) => new Promise<string>((resolve, reject) => {
  execFile(adb, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
    if (err) reject(new Error((stderr || err.message).trim().split('\n').pop() || 'adb failed'))
    else resolve(stdout)
  })
})

/** Spremlja USB naprave in jim nastavi `adb reverse tcp:<port> tcp:<port>` za vsak port. */
export class UsbTablets {
  private adb: string | null = null
  private proc: ChildProcess | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private checkTimer: NodeJS.Timeout | null = null
  private devices = new Map<string, UsbDevice>()
  private ports: number[] = []
  private running = false
  private listeners = new Set<(s: UsbStatus) => void>()
  private autoOpenUrl: string | null = null
  // Naprave, ki jim je stran že odprta: znova šele po izklopu kabla (ne ob ponovnem zagonu adb)
  private opened = new Set<string>()

  status(): UsbStatus {
    return { adb: !!this.adb, devices: [...this.devices.values()].map(d => ({ ...d })) }
  }

  onChange(cb: (s: UsbStatus) => void): () => void {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  /** Začne (ali spremeni porte). Prazen seznam portov = ustavi. */
  setPorts(ports: number[]) {
    const changed = ports.join(',') !== this.ports.join(',')
    this.ports = [...ports]
    if (!ports.length) { this.stop(); return }
    if (!this.running) this.start()
    else if (changed) for (const d of this.devices.values()) if (d.state !== 'unauthorized' && d.state !== 'offline') this.link(d.serial)
  }

  private start() {
    this.running = true
    this.adb = findAdb()
    if (!this.adb) { this.emit(); return }
    this.track()
    this.checkTimer = setInterval(() => this.check(), CHECK_MS)
  }

  stop() {
    this.running = false
    if (this.restartTimer) clearTimeout(this.restartTimer)
    if (this.checkTimer) clearInterval(this.checkTimer)
    this.restartTimer = this.checkTimer = null
    const p = this.proc
    this.proc = null
    try { p?.kill() } catch {}
    // Preslikav ne brišemo: tablica naj ostane povezana, dokler aplikacija teče ali ne izvlečeš kabla
    if (this.devices.size) { this.devices.clear(); this.emit() }
  }

  /** Ob priklopu (prva povezava naprave) samodejno odpri to stran na tablici; null = ne. */
  setAutoOpen(url: string | null) {
    this.autoOpenUrl = url
  }

  /** Odpre povezavo v Chromu na tablici (gumb v plošči Tablet in samodejno ob priklopu).
   *  Zbudi zaslon (ne odklene), stran pride v isti zavihek kot prejšnjič. */
  async openOnDevice(serial: string, url: string): Promise<string | null> {
    if (!this.adb) return 'adb not found'
    try {
      await run(this.adb, ['-s', serial, 'shell', 'input', 'keyevent', KEYCODE_WAKEUP]).catch(() => {})
      await run(this.adb, ['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url,
        '--es', 'com.android.browser.application_id', CHROME_APP_ID, 'com.android.chrome'])
      return null
    } catch (e) { return (e as Error).message }
  }

  // `adb track-devices -l`: ob vsaki spremembi celoten seznam, pred njim dolžina v 4 hex znakih
  private track() {
    if (!this.running || !this.adb) return
    let buf = ''
    let proc: ChildProcess
    try {
      proc = spawn(this.adb, ['track-devices', '-l'], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      this.scheduleRestart(); return
    }
    this.proc = proc
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        if (buf.length < 4) return
        const len = parseInt(buf.slice(0, 4), 16)
        if (!Number.isFinite(len)) { buf = ''; return }
        if (buf.length < 4 + len) return
        this.update(buf.slice(4, 4 + len))
        buf = buf.slice(4 + len)
      }
    })
    proc.on('error', () => {})
    proc.on('exit', () => {
      if (this.proc !== proc) return
      this.proc = null
      // adb server se je ustavil: preslikave so izgubljene, naprave pridejo znova z novim seznamom
      if (this.devices.size) { this.devices.clear(); this.emit() }
      this.scheduleRestart()
    })
  }

  private scheduleRestart() {
    if (!this.running || this.restartTimer) return
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.track() }, RESTART_MS)
  }

  private update(list: string) {
    const seen = new Set<string>()
    for (const line of list.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 2 || !parts[0]) continue
      const [serial, adbState] = parts
      // Samo naprave na kablu (usb:…): brezžični adb (ip:port) in emulator ne dobita povezave s ključem
      if (!parts.some(p => p.startsWith('usb:'))) continue
      seen.add(serial)
      const model = (parts.find(p => p.startsWith('model:'))?.slice(6) ?? serial).replace(/_/g, ' ')
      const prev = this.devices.get(serial)
      if (adbState === 'device') {
        if (!prev || prev.state === 'unauthorized' || prev.state === 'offline') {
          this.devices.set(serial, { serial, model, state: 'linking' })
          this.link(serial)
        }
      } else {
        this.devices.set(serial, { serial, model, state: adbState === 'unauthorized' ? 'unauthorized' : 'offline' })
      }
    }
    for (const s of [...this.devices.keys()]) if (!seen.has(s)) this.devices.delete(s)
    for (const s of [...this.opened]) if (!seen.has(s)) this.opened.delete(s)   // izklopljena: ob priklopu znova
    this.emit()
  }

  private async link(serial: string) {
    if (!this.adb) return
    let error: string | undefined
    for (const p of this.ports) {
      try { await run(this.adb, ['-s', serial, 'reverse', `tcp:${p}`, `tcp:${p}`]) } catch (e) { error = (e as Error).message }
    }
    this.set(serial, error ? { state: 'error', error } : { state: 'ready', error: undefined })
    if (!error && this.autoOpenUrl && !this.opened.has(serial) && this.devices.has(serial)) {
      this.opened.add(serial)
      this.openOnDevice(serial, this.autoOpenUrl)
    }
  }

  // Preslikava lahko izgine brez dogodka (npr. `adb reverse --remove-all` od drugje)
  private async check() {
    if (!this.adb) return
    for (const d of [...this.devices.values()]) {
      if (d.state !== 'ready' && d.state !== 'error') continue
      try {
        const list = await run(this.adb, ['-s', d.serial, 'reverse', '--list'])
        if (this.ports.some(p => !list.includes(`tcp:${p} tcp:${p}`))) this.link(d.serial)
        else if (d.state === 'error') this.set(d.serial, { state: 'ready', error: undefined })
      } catch { /* naprava ravno odhaja: track-devices jo odstrani */ }
    }
  }

  private set(serial: string, patch: Partial<UsbDevice>) {
    const d = this.devices.get(serial)
    if (!d) return
    const next = { ...d, ...patch }
    if (next.state === d.state && next.error === d.error) return
    this.devices.set(serial, next)
    this.emit()
  }

  private emit() {
    const s = this.status()
    for (const cb of this.listeners) { try { cb(s) } catch {} }
  }
}
