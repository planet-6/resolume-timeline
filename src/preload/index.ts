import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import type { Show, CueEvent, ClipCue, EngineState } from '../shared/show'
import type { ResolumeComposition } from '../shared/resolume'
import type { RecordWatch } from '../main/recorder'

interface RemoteInfo { enabled: boolean; running: boolean; port: number; urls: string[]; error: string | null; network: boolean; usbAutoOpen: boolean; usbUrl: string; usb: unknown }

// Identifies this UI in session / transport broadcasts (its own changes come back too)
const clientId = `app-${Math.random().toString(36).slice(2, 10)}`

const on = <T>(channel: string) => (cb: (payload: T) => void) => {
  const h = (_: unknown, p: T) => cb(p)
  ipcRenderer.on(channel, h)
  return () => { ipcRenderer.removeListener(channel, h) }
}

const api = {
  __remote: false,
  clientId,
  play: () => ipcRenderer.invoke('engine:play', clientId),
  recordStart: (): Promise<{ ok: boolean; latencyMs: number; file: string | null; dir: string; cancelled?: boolean }> => ipcRenderer.invoke('record:start'),
  recordStop: () => ipcRenderer.invoke('record:stop'),
  arenaRecPublish: (state: unknown) => ipcRenderer.invoke('record:publish', state),
  // Arena je posnetek zaključila sama, čaka na clip ali ga ni shranila (main/recorder.ts)
  onRecWatch: on<RecordWatch>('rec:watch'),
  clockPublish: (status: unknown) => ipcRenderer.invoke('clock:publish', status),
  clockGet: () => ipcRenderer.invoke('clock:get'),
  onClock: on<unknown>('clock:status'),
  // The mini show window: its commands go to the main window (remote:cmd), and its own layout
  remoteCommand: (cmd: string) => ipcRenderer.invoke('remote:command', cmd, clientId),
  miniGet: (): Promise<{ open: boolean; orientation: 'horizontal' | 'vertical'; size: 's' | 'm' | 'l' | null; edge: string }> => ipcRenderer.invoke('mini:get'),
  miniToggle: () => ipcRenderer.invoke('mini:toggle'),
  miniLayout: (orientation: 'horizontal' | 'vertical', size: 's' | 'm' | 'l' | null, edge?: string) => ipcRenderer.invoke('mini:layout', orientation, size, edge),
  onMiniState: on<{ open: boolean; orientation: 'horizontal' | 'vertical'; size: 's' | 'm' | 'l' | null }>('mini:state'),
  onRemoteCmd: on<{ cmd: string; from: string | null }>('remote:cmd'),
  stop: () => ipcRenderer.invoke('engine:stop', clientId),
  setDetached: (on: boolean) => ipcRenderer.invoke('engine:setDetached', on, clientId),
  locate: (frame: number) => ipcRenderer.invoke('engine:locate', frame, clientId),
  getState: (): Promise<EngineState> => ipcRenderer.invoke('engine:getState'),

  loadShow: (): Promise<Show | null> => ipcRenderer.invoke('show:load'),
  saveShow: (show: Show): Promise<string | { error: string } | null> => ipcRenderer.invoke('show:save', show),
  openShowFile: (): Promise<{ show: Show; filePath: string } | { error: string } | null> => ipcRenderer.invoke('show:open'),
  loadShowDirect: (show: Show, seq?: number): Promise<{ ok: boolean }> => ipcRenderer.invoke('show:loadDirect', show, seq),
  loadShowDelta: (sent: unknown, baseSeq: number, seq: number): Promise<{ ok: boolean }> => ipcRenderer.invoke('engine:loadShowDelta', sent, baseSeq, seq),
  // LTC z vhoda kartice prek CoreAudio pomočnika (vsak kanal)
  ltcNativeInputs: (): Promise<{ uid: string; name: string; channels: number }[]> => ipcRenderer.invoke('ltc:nativeInputs'),
  ltcNativeStart: (uid: string, channel: number, fps: number, lostMs: number) => ipcRenderer.invoke('ltc:nativeStart', uid, channel, fps, lostMs),
  ltcNativeSet: (opts: { fps?: number; lostMs?: number }) => ipcRenderer.invoke('ltc:nativeSet', opts),
  ltcNativeStop: () => ipcRenderer.invoke('ltc:nativeStop'),
  onLtcNative: on<Record<string, unknown>>('ltc:native'),
  // entryId: vnos rundowna (engine po njem ve, kateremu timelineu pripada LTC z vhoda kartice)
  selectShow: (show: Show, entryId?: string): Promise<null> => ipcRenderer.invoke('show:select', show, undefined, entryId),
  // Engine je z LTC z vhoda kartice sam izbral timeline (Follow TC) ali začel REC ARENA (F5c)
  onLtcFollow: on<{ id: string }>('ltc:follow'),
  onLtcRec: on<{ phase: 'starting' | 'cancelled' | 'started'; ok?: boolean; file?: string | null; dir?: string; cancelled?: boolean }>('ltc:rec'),
  getCurrentShow: (): Promise<Show | null> => ipcRenderer.invoke('show:getCurrent'),
  sessionGet: (): Promise<any> => ipcRenderer.invoke('session:get'),
  sessionSet: (data: unknown, baseRev: number | null): Promise<{ ok: boolean; rev: number; data?: any }> =>
    ipcRenderer.invoke('session:set', data, clientId, baseRev),
  onSession: on<{ data: any; from: string | null; rev: number }>('session:changed'),
  onSessionWritten: on<{ error: string | null }>('session:written'),
  onReconnect: (_cb: () => void) => () => {},   // IPC doesn't drop
  onTransportCmd: on<{ cmd: 'play' | 'stop' | 'locate'; frame: number; playing: boolean; from: string | null }>('transport:cmd'),
  getRemoteServer: (): Promise<RemoteInfo> => ipcRenderer.invoke('remote:get'),
  setRemoteServer: (enabled: boolean): Promise<RemoteInfo> => ipcRenderer.invoke('remote:set', enabled),
  setRemoteNetwork: (on: boolean): Promise<RemoteInfo> => ipcRenderer.invoke('remote:network', on),
  setUsbAutoOpen: (on: boolean): Promise<RemoteInfo> => ipcRenderer.invoke('remote:usbAutoOpen', on),
  openOnUsbTablet: (serial: string): Promise<string | null> => ipcRenderer.invoke('remote:openUsb', serial),
  onRemoteChanged: on<RemoteInfo>('remote:changed'),

  showfileOpen: (): Promise<{ data: any; path: string | null } | { error: string } | null> => ipcRenderer.invoke('showfile:open'),
  showfileSaveAs: (name: string): Promise<string | null> => ipcRenderer.invoke('showfile:saveAs', name),
  showfileWrite: (path: string, data: unknown): Promise<{ ok: boolean; savedAt?: number; error?: string }> =>
    ipcRenderer.invoke('showfile:write', path, data),
  showfileWriteSession: (path: string, name: string, activeId: string, composition: string | undefined, rev: number): Promise<{ ok: boolean; stale?: boolean; savedAt?: number; error?: string }> =>
    ipcRenderer.invoke('showfile:writeSession', path, name, activeId, composition, rev),
  showfileDefaultPath: (name: string): Promise<string> => ipcRenderer.invoke('showfile:defaultPath', name),
  showfileRename: (path: string, name: string): Promise<{ ok: boolean; path: string }> => ipcRenderer.invoke('showfile:rename', path, name),

  openAudioFile: (): Promise<{ filePath: string; data: Uint8Array } | null> =>
    ipcRenderer.invoke('audio:openFile'),
  readAudioFile: (filePath: string): Promise<{ filePath: string; data: Uint8Array } | null> =>
    ipcRenderer.invoke('audio:readFile', filePath),
  // Pot spuščene datoteke na disku (od Electrona 32 File.path ne obstaja več); prazno, ko je ni
  filePathOf: (file: File): string => { try { return webUtils.getPathForFile(file) } catch { return '' } },
  audioFileStat: (filePath: string): Promise<{ size: number; mtimeMs: number } | null> => ipcRenderer.invoke('audio:stat', filePath),

  getComposition: (): Promise<ResolumeComposition | null> => ipcRenderer.invoke('resolume:getComposition'),
  getThumbnail: (layerId: number, clipId: number): Promise<string | null> =>
    ipcRenderer.invoke('resolume:getThumbnail', layerId, clipId),
  getLayerRaw: (layerIndex: number): Promise<any> => ipcRenderer.invoke('resolume:getLayerRaw', layerIndex),
  getGroupRaw: (groupIndex: number): Promise<any> => ipcRenderer.invoke('resolume:getGroupRaw', groupIndex),
  getClipById: (clipId: number): Promise<any> => ipcRenderer.invoke('resolume:getClipById', clipId),
  getClipRaw: (layerIndex: number, clipIndex: number): Promise<any> =>
    ipcRenderer.invoke('resolume:getClipRaw', layerIndex, clipIndex),

  triggerClip: (layer: number, clip: number) => ipcRenderer.invoke('resolume:triggerClip', layer, clip),
  triggerColumn: (column: number) => ipcRenderer.invoke('resolume:triggerColumn', column),
  clearLayer: (layer: number) => ipcRenderer.invoke('resolume:clearLayer', layer),
  sendOsc: (address: string, value: number) => ipcRenderer.invoke('resolume:sendOsc', address, value),
  selectDeck: (index: number): Promise<boolean> => ipcRenderer.invoke('resolume:selectDeck', index),
  setParamById: (id: number, value: number | string | boolean): Promise<boolean> =>
    ipcRenderer.invoke('resolume:setParamById', id, value),
  resetParam: (id: number): Promise<boolean> => ipcRenderer.invoke('resolume:resetParam', id),
  resetParams: (ids: number[], refs?: unknown[]): Promise<boolean> => ipcRenderer.invoke('resolume:resetParams', ids, refs),
  // VIEW › Scale in the app window: the page zoom (pointer coordinates stay consistent)
  setUiZoom: (factor: number) => webFrame.setZoomFactor(factor),
  getParamById: (id: number): Promise<any> => ipcRenderer.invoke('resolume:getParamById', id),
  setTargets: (map: Record<string, unknown>) => ipcRenderer.invoke('engine:setTargets', map),
  reenableAutomation: (ids?: string[]) => ipcRenderer.invoke('engine:reenable', ids),
  setRecordParams: (targets: unknown[]) => ipcRenderer.invoke('engine:setRecordParams', targets),
  setRecordArmed: (armed: boolean) => ipcRenderer.invoke('engine:setRecordArmed', armed),
  onOverrides: (cb: (map: Record<string, number>) => void) => {
    const h = (_: unknown, m: Record<string, number>) => cb(m)
    ipcRenderer.on('engine:overrides', h)
    return () => ipcRenderer.removeListener('engine:overrides', h)
  },
  // Clip skritega decka, ki ga je engine pravkar sprožil: njegovi veljavni id-ji parametrov
  onClip: (cb: (clip: any) => void) => {
    const h = (_: unknown, c: any) => cb(c)
    ipcRenderer.on('engine:clip', h)
    return () => ipcRenderer.removeListener('engine:clip', h)
  },
  onRecord: (cb: (e: { laneId: string; value: number; option?: string; paramId?: number; wait?: boolean }) => void) => {
    const h = (_: unknown, e: { laneId: string; value: number; option?: string; paramId?: number; wait?: boolean }) => cb(e)
    ipcRenderer.on('engine:record', h)
    return () => ipcRenderer.removeListener('engine:record', h)
  },
  connectResolume: (host: string, oscPort: number, restPort: number): Promise<boolean> =>
    ipcRenderer.invoke('resolume:connect', host, oscPort, restPort),

  fireCue: (cue: CueEvent, layer: number) => ipcRenderer.invoke('cue:manualFire', cue, layer),
  fireClip: (cue: ClipCue, layer: number) => ipcRenderer.invoke('clip:fire', cue, layer),
  // The app menu's File / Edit commands, and a text field's own undo / redo
  onMenuCmd: (cb: (cmd: string) => void) => {
    const h = (_: unknown, cmd: string) => cb(cmd)
    ipcRenderer.on('menu:cmd', h)
    return () => ipcRenderer.removeListener('menu:cmd', h)
  },
  nativeEdit: (action: 'undo' | 'redo') => ipcRenderer.send('menu:native', action),

  sendLtcFrame: (ltcAbsFrame: number) => ipcRenderer.send('ltc:frame', ltcAbsFrame),
  sendLtcStop: () => ipcRenderer.send('ltc:stop'),
  sendLtcTc: (tc: string, input: 'a' | 'b') => ipcRenderer.send('ltc:tc', tc, input),
  onLtcTc: on<{ tc: string; input: 'a' | 'b' }>('ltc:tc'),

  // Glavno okno je na zaslonu (false: skrito, pomanjšano ali prekrito)
  onWindowVisible: on<boolean>('window:visible'),
  onTick: (cb: (state: EngineState) => void) => {
    const h = (_: unknown, s: EngineState) => cb(s)
    ipcRenderer.on('engine:tick', h)
    return () => ipcRenderer.removeListener('engine:tick', h)
  },
  onResolumeStatus: (cb: (s: { connected: boolean }) => void) => {
    const h = (_: unknown, s: { connected: boolean }) => cb(s)
    ipcRenderer.on('resolume:status', h)
    return () => ipcRenderer.removeListener('resolume:status', h)
  },
  onCompositionUpdate: (cb: (comp: ResolumeComposition) => void) => {
    const h = (_: unknown, comp: ResolumeComposition) => cb(comp)
    ipcRenderer.on('resolume:compositionUpdate', h)
    return () => ipcRenderer.removeListener('resolume:compositionUpdate', h)
  },
}

contextBridge.exposeInMainWorld('timeline', api)
export type TimelineAPI = typeof api
