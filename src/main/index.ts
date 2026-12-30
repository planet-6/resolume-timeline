import { app, BrowserWindow, ipcMain, dialog, shell, powerSaveBlocker, Menu } from 'electron'
import { join } from 'path'
import { readFileSync, writeFileSync } from 'fs'
import crypto from 'crypto'
import { loadAudioFile, AUDIO_EXTENSIONS } from './audio-file'
import { EngineHost, appDataDir, showfilesDir, readShowfile, readShowJson } from './engine-host'
import { SHOWFILE_EXT, showfileFileName } from '../shared/showfile'
import { WebServer, lanAddresses } from './web-server'
import { UsbTablets } from './usb-tablet'
import { openMini, closeMini, setMiniLayout, miniState, onMiniChange, miniWindow, miniWasOpen, miniAppQuitting, type MiniOrientation, type MiniSize, type MiniEdge } from './mini-window'
import type { Show } from '../shared/show'
import { isValidShow } from '../shared/concert'
import { guardNavigation } from './navigation-guard'

// Nothing may stop the engine during a show: an error is logged, never a modal box (Electron's
// default for an uncaught error) that would also block the main process
let errorsLogged = 0
const logError = (kind: string) => (e: unknown) => { if (errorsLogged++ < 200) console.error(`[${kind}]`, e) }
process.on('uncaughtException', logError('uncaughtException'))
process.on('unhandledRejection', logError('unhandledRejection'))

// One engine per computer: a second launch only brings the running app to the front
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0) }

const host = new EngineHost()

let win: BrowserWindow | null = null
// Res zapiramo (Quit potrjen in clipi spuščeni): šele takrat se okno zapre, prej ga rdeči X samo skrije
let appQuitting = false
// Rdeči X v celozaslonskem načinu: okno se skrije, ko izhod iz tega načina konča
let hideAfterFs = false

host.addSink((channel, payload) => {
  // The main window and the mini show window both show the engine
  // Mini okno kompozicije ne uporablja (F2: 1 MB kopija vsaki 2 s manj)
  for (const w of channel === 'resolume:compositionUpdate' || channel === 'engine:clip' || channel === 'ltc:native' ? [win] : [win, miniWindow()]) {
    if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) {
      try { w.webContents.send(channel, payload) } catch {}
    }
  }
})

// ── IPC: engine calls (same names as the web RPC, see engine-host.ts) ─────────

const ENGINE_CHANNELS: Record<string, string> = {
  'engine:play': 'play', 'engine:stop': 'stop', 'engine:locate': 'locate', 'engine:getState': 'getState',
  'record:start': 'recordStart', 'record:stop': 'recordStop', 'record:publish': 'arenaRecPublish', 'clock:publish': 'clockPublish', 'clock:get': 'clockGet',
  'remote:command': 'remoteCommand',
  'show:loadDirect': 'loadShowDirect', 'show:select': 'selectShow', 'show:getCurrent': 'getCurrentShow',
  'session:get': 'sessionGet', 'session:set': 'sessionSet',
  'engine:loadShowDelta': 'loadShowDelta', 'ltc:nativeInputs': 'ltcNativeInputs', 'audio:stat': 'audioFileStat', 'ltc:nativeStart': 'ltcNativeStart', 'ltc:nativeSet': 'ltcNativeSet', 'ltc:nativeStop': 'ltcNativeStop', 'showfile:write': 'showfileWrite', 'showfile:writeSession': 'showfileWriteSession', 'showfile:defaultPath': 'showfileDefaultPath', 'showfile:rename': 'showfileRename',
  'resolume:getComposition': 'getComposition', 'resolume:getThumbnail': 'getThumbnail',
  'resolume:getLayerRaw': 'getLayerRaw', 'resolume:getGroupRaw': 'getGroupRaw',
  'resolume:getClipById': 'getClipById', 'resolume:getClipRaw': 'getClipRaw',
  'resolume:connect': 'connectResolume',
  'resolume:triggerClip': 'triggerClip', 'resolume:triggerColumn': 'triggerColumn',
  'resolume:clearLayer': 'clearLayer', 'resolume:sendOsc': 'sendOsc', 'resolume:selectDeck': 'selectDeck',
  'resolume:setParamById': 'setParamById', 'resolume:getParamById': 'getParamById', 'resolume:resetParam': 'resetParam', 'resolume:resetParams': 'resetParams',
  'engine:reenable': 'reenableAutomation', 'engine:setDetached': 'setDetached', 'engine:setRecordArmed': 'setRecordArmed', 'engine:setRecordParams': 'setRecordParams',
  'engine:setTargets': 'setTargets', 'cue:manualFire': 'fireCue', 'clip:fire': 'fireClip',
}
for (const [channel, method] of Object.entries(ENGINE_CHANNELS)) {
  ipcMain.handle(channel, (_e, ...args) => host.methods[method](...args))
}

// LTC timecode from the renderer's audio decoder (fire and forget, at frame rate)
ipcMain.on('ltc:frame', (_e, ltcAbsFrame: number) => { host.methods.sendLtcFrame(ltcAbsFrame) })
ipcMain.on('ltc:stop', () => { host.methods.sendLtcStop() })
ipcMain.on('ltc:tc', (_e, tc: string, input: string) => { host.methods.ltcTcPublish(tc, input) })

// ── IPC: files (native dialogs) ───────────────────────────────────────────────

const SHOW_FILTER = [{ name: 'Show JSON', extensions: ['json'] }]

ipcMain.handle('show:load', async () => {
  const { filePaths } = await dialog.showOpenDialog({ title: 'Open timeline', filters: SHOW_FILTER, properties: ['openFile'] })
  if (!filePaths[0]) return null
  try {
    const show = JSON.parse(readFileSync(filePaths[0], 'utf-8'))
    return isValidShow(show) ? host.loadShow(show) : null
  } catch (e) { console.error('show:load', e); return null }
})

ipcMain.handle('show:save', async (_e, show: Show) => {
  const { filePath } = await dialog.showSaveDialog({
    title: 'Save timeline', filters: SHOW_FILTER, defaultPath: `${show.name ?? 'show'}.json`,
  })
  if (!filePath) return null
  try { writeFileSync(filePath, JSON.stringify(show, null, 2)) } catch (e) { return { error: String((e as Error).message ?? e) } }
  return filePath
})

ipcMain.handle('show:open', async () => {
  const { filePaths } = await dialog.showOpenDialog({ title: 'Open timeline', filters: SHOW_FILTER, properties: ['openFile'] })
  // Only a timeline the app can run (a showfile or any other JSON would crash the editor)
  return filePaths[0] ? readShowJson(filePaths[0]) : null
})

// Showfile: open (also an old .concert.json, converted) and choose where to save it
ipcMain.handle('showfile:open', async () => {
  const { filePaths } = await dialog.showOpenDialog({
    title: 'Open showfile', defaultPath: showfilesDir(),
    filters: [{ name: 'Showfile', extensions: [SHOWFILE_EXT, 'json'] }], properties: ['openFile'],
  })
  return filePaths[0] ? readShowfile(filePaths[0]) : null
})

ipcMain.handle('showfile:saveAs', async (_e, name: string) => {
  const { filePath } = await dialog.showSaveDialog({
    title: 'Save showfile as', defaultPath: join(showfilesDir(), showfileFileName(name)),
    filters: [{ name: 'Showfile', extensions: [SHOWFILE_EXT] }],
  })
  return filePath || null
})

ipcMain.handle('audio:openFile', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({
    title: 'Open audio file', filters: [{ name: 'Audio', extensions: AUDIO_EXTENSIONS }], properties: ['openFile'],
  })
  if (canceled || !filePaths[0]) return null
  return loadAudioFile(filePaths[0])
})

// Reload a show's audio track by its saved path (switching shows, restoring autosave)
ipcMain.handle('audio:readFile', (_e, filePath: string) => loadAudioFile(filePath))

// ── Tablet access: the UI in a browser on the LAN or on a USB cable ───────────
// Off by default (a show network is not always a trusted one); the setting and the access
// key are kept in remote.json next to the session.
// USB: a tablet with USB debugging gets `adb reverse` (usb-tablet.ts) and opens
// http://localhost:<port>. network = false listens on 127.0.0.1 only: USB only, nothing on the LAN.
// usbAutoOpen: a tablet plugged in opens the show view in Chrome by itself.

interface RemoteSettings { enabled: boolean; port: number; key: string; network: boolean; usbAutoOpen: boolean }
const REMOTE_FILE = join(appDataDir(), 'remote.json')
const newKey = () => crypto.randomBytes(16).toString('hex')
const remote: RemoteSettings = (() => {
  const defaults = { enabled: false, port: 5180, key: newKey(), network: true, usbAutoOpen: true }
  let r = defaults
  try { r = { ...defaults, ...JSON.parse(readFileSync(REMOTE_FILE, 'utf8')) } } catch { /* first start */ }
  // A short or missing key (older settings, edited file) is replaced
  if (typeof r.key !== 'string' || r.key.length < 32) {
    r.key = newKey()
    try { writeFileSync(REMOTE_FILE, JSON.stringify(r, null, 2)) } catch (e) { console.warn('[remote]', e) }
  }
  return r
})()
let remoteSaveError: string | null = null
const saveRemote = () => {
  try { writeFileSync(REMOTE_FILE, JSON.stringify(remote, null, 2)); remoteSaveError = null }
  catch (e) { remoteSaveError = `Tablet settings could not be saved: ${(e as Error).message}`; console.warn('[remote]', e) }
}
const webServer = new WebServer(host, join(__dirname, '../renderer'))
const usb = new UsbTablets()
let remoteError: string | null = null

function remoteInfo() {
  const lan = webServer.running && remote.network ? lanAddresses() : []
  const urls = lan.map(a => `http://${a.address}:${remote.port}/?k=${remote.key}`)
  // urls[0] is the one to use (the QR code); the rest are other networks (virtual ones flagged)
  return { enabled: remote.enabled, running: webServer.running, port: remote.port, urls,
    networks: lan.map(a => ({ name: a.name, virtual: a.virtual })), error: remoteError ?? remoteSaveError,
    network: remote.network, usbAutoOpen: remote.usbAutoOpen, usbUrl: `http://localhost:${remote.port}/?k=${remote.key}`, usb: usb.status() }
}

const sendRemoteInfo = () => { if (win && !win.isDestroyed()) win.webContents.send('remote:changed', remoteInfo()) }
usb.onChange(sendRemoteInfo)

async function applyRemote() {
  const bind = remote.network ? '0.0.0.0' : '127.0.0.1'
  // Omrežje vklopljeno / izklopljeno: strežnik znova na drugem naslovu (tablica se sama poveže nazaj)
  if (webServer.running && (!remote.enabled || webServer.address !== bind)) webServer.stop()
  if (remote.enabled && !webServer.running) remoteError = await webServer.start(remote.port, remote.key, bind)
  if (!remote.enabled) remoteError = null
  usb.setAutoOpen(remote.usbAutoOpen ? `http://localhost:${remote.port}/?k=${remote.key}` : null)
  usb.setPorts(remote.enabled && webServer.running ? [remote.port] : [])
}

// ── Mini show window (one laptop, no tablet: floats over Resolume) ──────────────

const rendererFile = () => join(__dirname, '../renderer/index.html')
ipcMain.handle('mini:get', () => miniState())
const toggleMini = () => {
  if (miniWindow()) closeMini(); else openMini(process.env['ELECTRON_RENDERER_URL'], rendererFile())
  return miniState()
}
ipcMain.handle('mini:toggle', () => toggleMini())
ipcMain.handle('mini:layout', (_e, orientation: MiniOrientation, size: MiniSize | null, edge?: MiniEdge) => { setMiniLayout(orientation, size, edge); return miniState() })
onMiniChange(state => {
  if (win && !win.isDestroyed()) win.webContents.send('mini:state', state)
  buildMenu()   // the View menu's check mark
})

const menuCmd = (cmd: string) => () => { if (win && !win.isDestroyed()) win.webContents.send('menu:cmd', cmd) }
// A text field's own undo / redo (the window asks when one has the focus)
ipcMain.on('menu:native', (e, action: string) => {
  if (action === 'undo') e.sender.undo(); else if (action === 'redo') e.sender.redo()
})

// The app menu: the standard ones, and View › Mini Window (an option beside the main window,
// which always stays open). UI size (F2d): Bigger / Smaller / Auto send menu:cmd, the window
// sets its own zoom (VIEW › UI size; the page handles the keys first). Reload and DevTools only
// in development: a reload mid-show drops the LTC decoder and the audio track.
// Prvi ⌘Q samo opozori (okno se pokaže, spodaj sporočilo), drugi v 3 s zapre. Ponavljanje
// držane tipke ne šteje (before-input-event spodaj), zato držanje ⌘Q ne zapre appa.
const QUIT_WINDOW_MS = 3000
let quitArmedAt = 0
function menuQuit() {
  const now = Date.now()
  if (!win || win.isDestroyed() || now - quitArmedAt < QUIT_WINDOW_MS) { quitArmedAt = 0; app.quit(); return }
  quitArmedAt = now
  showWindow()
  win.webContents.send('menu:cmd', 'quit-hint')
}
// Samodejno ponavljanje ⌘Q (držana tipka) v nobenem oknu ne sproži menija
app.on('web-contents-created', (_e, wc) => {
  wc.on('before-input-event', (ev, input) => {
    if (input.type === 'keyDown' && input.isAutoRepeat && input.meta && input.key.toLowerCase() === 'q') ev.preventDefault()
  })
})

function buildMenu() {
  const mac = process.platform === 'darwin'
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    // Quit (⌘Q) zahteva drugi pritisk v 3 s: en zgrešen pritisk med showom ne ustavi vsega
    ...(mac ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const },
        { type: 'separator' as const },
        { role: 'services' as const },
        { type: 'separator' as const },
        { role: 'hide' as const }, { role: 'hideOthers' as const }, { role: 'unhide' as const },
        { type: 'separator' as const },
        { label: `Quit ${app.name}`, accelerator: 'Command+Q', click: () => menuQuit() },
      ],
    }] : []),
    // File and Edit run the app's own commands (the window's handlers): Edit › Undo undoes the
    // timeline, not only a text field. Keys reach the page first; these fire for a menu click,
    // or for a key the page left alone (⌘Z in a text field: its own undo, see menu:native)
    {
      label: 'File',
      submenu: [
        { label: 'New Showfile', click: menuCmd('new') },
        { label: 'Open Showfile…', accelerator: 'CmdOrCtrl+O', click: menuCmd('open') },
        { type: 'separator' as const },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: menuCmd('save') },
        { label: 'Save As…', accelerator: 'Shift+CmdOrCtrl+S', click: menuCmd('saveAs') },
        { label: 'Export Timeline…', click: menuCmd('export') },
        { type: 'separator' as const },
        { role: 'close' as const },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: menuCmd('undo') },
        { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: menuCmd('redo') },
        { type: 'separator' as const },
        { role: 'cut' as const }, { role: 'copy' as const }, { role: 'paste' as const },
        { role: 'selectAll' as const },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Mini Window', type: 'checkbox' as const, checked: miniState().open, accelerator: 'Shift+CmdOrCtrl+M', click: () => toggleMini() },
        { type: 'separator' as const },
        { label: 'Bigger UI', accelerator: 'CmdOrCtrl+Plus', click: menuCmd('ui-bigger') },
        { label: 'Smaller UI', accelerator: 'CmdOrCtrl+-', click: menuCmd('ui-smaller') },
        { label: 'UI Size Auto', accelerator: 'CmdOrCtrl+0', click: menuCmd('ui-auto') },
        { type: 'separator' as const },
        ...(app.isPackaged ? [] : [{ role: 'reload' as const }, { role: 'toggleDevTools' as const }, { type: 'separator' as const }]),
        { role: 'togglefullscreen' as const },
      ],
    },
    { role: 'windowMenu' as const },
  ]))
}

ipcMain.handle('remote:get', () => remoteInfo())
ipcMain.handle('remote:set', async (_e, enabled: boolean) => {
  remote.enabled = enabled
  saveRemote()
  await applyRemote()
  return remoteInfo()
})
ipcMain.handle('remote:network', async (_e, on: boolean) => {
  remote.network = !!on
  saveRemote()
  await applyRemote()
  return remoteInfo()
})
ipcMain.handle('remote:usbAutoOpen', async (_e, on: boolean) => {
  remote.usbAutoOpen = !!on
  saveRemote()
  await applyRemote()
  return remoteInfo()
})
// Odpre povezavo v Chromu na USB tablici (samo naprava s seznama, samo povezava te aplikacije)
ipcMain.handle('remote:openUsb', async (_e, serial: string) => {
  if (!usb.status().devices.some(d => d.serial === serial && d.state === 'ready')) return 'tablet not linked'
  return usb.openOnDevice(serial, remoteInfo().usbUrl)
})

// ── Window ────────────────────────────────────────────────────────────────────

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 860, minWidth: 1000, minHeight: 600,
    backgroundColor: '#16161d',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true, nodeIntegration: false,
      // The renderer decodes LTC and plays the audio track: it must not be throttled when
      // the window is hidden behind Resolume
      backgroundThrottling: false,
    },
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' } })
  // Spuščena datoteka ali povezava ne sme zamenjati strani appa
  guardNavigation(win.webContents)
  // The mini window lives with the main one (it closes when the app quits; the red X only hides)
  win.on('closed', () => { miniAppQuitting(); closeMini() })
  // The window runs the LTC decoder, the audio track and GO: a crashed one comes back at once
  // (the engine keeps playing meanwhile; the session brings the window back where it was)
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[RENDERER CRASH] reason:', details.reason, 'exitCode:', details.exitCode)
    if (details.reason !== 'clean-exit' && win && !win.isDestroyed()) setTimeout(() => win?.webContents.reload(), 500)
  })
  // Rdeči X (in ⌘W) okno samo skrije: app, engine in mini okno tečejo naprej, nazaj s klikom na
  // ikono v Docku. Zapre ga samo Quit. Okno v celozaslonskem načinu najprej zapusti ta način,
  // sicer bi za njim ostal prazen črn Space.
  // Samo na Macu: drugje skrito okno nima gumba v opravilni vrstici in appa ne bi bilo več mogoče zapreti
  win.on('leave-full-screen', () => { if (hideAfterFs) { hideAfterFs = false; win?.hide() } })
  win.on('show', () => { hideAfterFs = false })
  // Skrito, pomanjšano ali v celoti prekrito okno (Arena čez cel zaslon; macOS takrat prav tako sproži
  // 'hide'): stran ne riše, vse drugo teče naprej. backgroundThrottling: false pusti
  // document.hidden na false, zato strani to pove glavni proces
  const seen = (visible: boolean) => () => { if (win && !win.isDestroyed()) win.webContents.send('window:visible', visible) }
  win.on('hide', seen(false)); win.on('minimize', seen(false))
  win.on('show', seen(true)); win.on('restore', seen(true)); win.on('focus', seen(true))
  win.on('close', e => {
    if (appQuitting || !win || process.platform !== 'darwin') return
    e.preventDefault()
    if (hideAfterFs) return   // že zapušča celozaslonski način in se bo skrilo: drugi ⌘W ne sme znova preklopiti
    if (win.isFullScreen()) { hideAfterFs = true; win.setFullScreen(false) }
    else win.hide()
  })
}
// Skrito okno se vrne (Dock, drugi zagon, ⌘Q opozorilo)
function showWindow() {
  if (!win || win.isDestroyed()) return
  hideAfterFs = false   // klik v Docku med izhodom iz celozaslonskega načina: okno naj ostane
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  win.focus()
}

app.on('second-instance', () => showWindow())

app.whenReady().then(() => {
  // macOS App Nap would slow the engine's timers while the app is in the background
  powerSaveBlocker.start('prevent-app-suspension')
  // A regular app with its Dock icon (a mini window from an older version could have turned it
  // into a background-only one)
  if (process.platform === 'darwin') app.dock?.show()
  createWindow()
  buildMenu()
  applyRemote()
  // The mini window comes back if it was open when the app quit
  if (miniWasOpen()) openMini(process.env['ELECTRON_RENDERER_URL'], rendererFile())
  app.on('activate', () => { if (!win || win.isDestroyed()) createWindow(); else showWindow() })
})

// Vsa okna zaprta: samo med Quit (na Macu rdeči X okno skrije) ali drugje, kjer zapiranje konča app
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => { usb.stop(); webServer.stop(); host.dispose() })
// A paused clip (transport stopped) would stay paused in Resolume: give it its play direction
// back before the process exits
// Show safety: med predvajanjem Quit (meni, Dock, odjava) še vpraša. Ne sinhrono okno: ustavilo bi
// tick enginea (zgrešeni cueji), dokler kdo ne odgovori. Clipi se spustijo šele po potrditvi.
let clipsReleased = false, quitConfirmed = false, quitAsking = false
app.on('before-quit', e => {
  if (!quitConfirmed && host.transport.playing && win && !win.isDestroyed()) {
    e.preventDefault()
    if (quitAsking) return
    quitAsking = true
    showWindow()
    dialog.showMessageBox(win, {
      type: 'warning', buttons: ['Keep running', 'Quit'], defaultId: 0, cancelId: 0,
      message: 'The timeline is playing.', detail: 'Quitting stops the timeline and everything it sends to Resolume.',
    }).then(({ response }) => {
      quitAsking = false
      if (response === 1) { quitConfirmed = true; app.quit() }
    }, () => { quitAsking = false })
    return
  }
  miniAppQuitting()
  if (clipsReleased) { appQuitting = true; return }
  e.preventDefault()
  clipsReleased = true
  host.releaseClips().finally(() => app.quit())
})
