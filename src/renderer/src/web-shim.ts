// Browser fallback for `window.timeline` (normally exposed by the Electron preload).
// Talks to the engine over HTTP + Server-Sent Events (src/main/web-server.ts): the dev bridge
// (`npm run web`) or the app's tablet server. A page served by the tablet server runs as a
// remote (window.__TL_REMOTE__): the app on the computer keeps LTC, audio and the show sync.
// File dialogs are replaced with <input type=file> and downloads.
import type { Show } from '../../shared/show'
import { fillEntries, fillShow, isValidShow, rundownProblem } from '../../shared/concert'
import { SHOWFILE_FORMAT, isShowfile } from '../../shared/showfile'

const w = window as any

if (!w.timeline) {
  // Tablet server access key: from the link (?k=…), remembered for reloads without it
  const KEY_STORE = 'resolume-timeline:remoteKey'
  const fromUrl = new URLSearchParams(location.search).get('k')
  let key = fromUrl ?? ''
  try {
    if (fromUrl) localStorage.setItem(KEY_STORE, fromUrl)
    else key = localStorage.getItem(KEY_STORE) ?? ''
  } catch { /* private mode */ }
  const k = key ? `?k=${encodeURIComponent(key)}` : ''
  const clientId = `web-${Math.random().toString(36).slice(2, 10)}`

  // A call that never answers (a half-open link) must fail like a network error, or the
  // caller waits forever (App's session push would never run again). Whole-show and
  // composition transfers get longer.
  const RPC_TIMEOUT_MS = 4000, RPC_SLOW_MS = 20000
  const SLOW = new Set(['getComposition', 'loadShowDirect', 'loadShowDelta', 'selectShow', 'getCurrentShow', 'showfileWrite', 'showfileWriteSession', 'showfileRead', 'sessionGet', 'sessionSet', 'connectResolume'])
  const timeoutSignal = (ms: number): AbortSignal => {
    if (typeof (AbortSignal as any).timeout === 'function') return AbortSignal.timeout(ms)
    const c = new AbortController()   // older Safari (iPadOS < 16)
    setTimeout(() => c.abort(), ms)
    return c.signal
  }
  const rpc = async (method: string, ...args: unknown[]) => {
    const res = await fetch('/__tl/rpc', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TL-Key': key },
      body: JSON.stringify({ method, args }),
      signal: timeoutSignal(SLOW.has(method) ? RPC_SLOW_MS : RPC_TIMEOUT_MS),
    })
    const body = await res.json()
    if (body.error) throw new Error(body.error)
    return body.result
  }

  // Engine events. EventSource reconnects by itself after an error, but not after a 401 or a
  // bad response (it closes for good), and a half-open connection (Wi-Fi gone, an iPad waking
  // up) never errors at all: it is only silence. So the page watches the server's heartbeat
  // (every 3 s, web-server.ts) and makes a new EventSource when it stops, with the listeners
  // kept in a registry and attached again. Events sent in the gap are lost, so the app
  // re-reads the session after every reconnect (onReconnect).
  const LINK_TIMEOUT_MS = 7000
  const listeners = new Set<{ channel: string; h: (e: MessageEvent) => void }>()
  const reconnectCbs = new Set<() => void>()
  // Whether this page reaches the engine (a phone remote must show when its taps go nowhere)
  const linkCbs = new Set<(up: boolean) => void>()
  let linkUp = true
  const setLink = (up: boolean) => { if (up !== linkUp) { linkUp = up; linkCbs.forEach(cb => cb(up)) } }
  let events: EventSource | null = null
  let opened = false   // a stream opened before: the next open is a reconnect
  let lastBeat = Date.now()
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let backoff = 500
  // Replaces the stream after `delay` ms (the old one is closed at once)
  const reopen = (delay: number) => {
    clearTimeout(watchdog); clearTimeout(retry)
    events?.close(); events = null
    retry = setTimeout(connect, delay)
  }
  // Največ 1 s med poskusi: po izpadu Wi-Fi ali strežnika mora tablica nazaj v ≤ 1,5 s (F0)
  const retryLater = () => { setLink(false); reopen(backoff); backoff = Math.min(1000, backoff * 2) }
  // No open or heartbeat within the timeout: the stream is dead even if it says otherwise
  const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(retryLater, LINK_TIMEOUT_MS) }
  const beat = () => { lastBeat = Date.now(); setLink(true); arm() }
  function connect() {
    retry = undefined
    const es = new EventSource(`/__tl/events${k}`)
    events = es
    for (const l of listeners) es.addEventListener(l.channel, l.h)
    es.addEventListener('open', () => {
      if (es !== events) return
      backoff = 500
      if (opened) reconnectCbs.forEach(cb => cb())
      opened = true
      beat()
    })
    es.addEventListener('hb', () => { if (es === events) beat() })
    es.addEventListener('error', () => {
      if (es !== events) return
      if (es.readyState === EventSource.CLOSED) retryLater()
      else if (es.readyState !== EventSource.OPEN) setLink(false)   // reconnecting by itself
    })
    arm()
  }
  connect()
  // Back on a network, or the tablet woke up (timers were frozen): don't wait for the watchdog
  window.addEventListener('online', () => reopen(0))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastBeat > 4000) reopen(0)
  })
  const on = (channel: string) => (cb: (payload: any) => void) => {
    // Lasten odmev seje (to stran je spremenila) se ne razčlenjuje: App ga tako ali tako preskoči
    const own = channel === 'session:changed' ? `{"from":${JSON.stringify(clientId)},` : null
    const l = { channel, h: (e: MessageEvent) => cb(own && e.data.startsWith(own) ? { from: clientId, data: null } : JSON.parse(e.data)) }
    listeners.add(l)
    events?.addEventListener(channel, l.h)
    return () => { listeners.delete(l); events?.removeEventListener(channel, l.h) }
  }

  const pickFile = (accept: string) => new Promise<File | null>(resolve => {
    const input = document.createElement('input')
    input.type = 'file'; input.accept = accept
    input.onchange = () => resolve(input.files?.[0] ?? null)
    input.addEventListener('cancel', () => resolve(null))
    input.click()
  })

  const download = (name: string, data: unknown) => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob); a.download = name; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    return name
  }

  // Ista pravila kot engine (readShowJson, readShowfile): null = preklicano, { error } = zakaj ne gre
  const openShowFile = async (): Promise<{ show: Show; filePath: string } | { error: string } | null> => {
    const file = await pickFile('.json,application/json')
    if (!file) return null
    try {
      const show = fillShow(JSON.parse(await file.text()))
      return isValidShow(show) ? { show, filePath: file.name } : { error: `${file.name} is not a timeline` }
    } catch { return { error: `${file.name} is damaged (not valid JSON)` } }
  }

  // A tablet or phone (touch is its primary pointer) only ever shows the show view, and runs as a
  // remote like the tablet link: the computer keeps LTC, the audio track and the autosave. Also on
  // the dev server (the tablet over USB: adb reverse → localhost)
  const showOnly = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

  w.timeline = {
    __web: true,
    __remote: !!w.__TL_REMOTE__ || showOnly,
    __showOnly: showOnly,
    clientId,
    play: () => rpc('play', clientId),
    recordStart: () => rpc('recordStart'),
    recordStop: () => rpc('recordStop'),
    arenaRecPublish: (state: unknown) => rpc('arenaRecPublish', state),
    arenaRecGet: () => rpc('arenaRecGet'),
    onArenaRec: on('arena:rec'),
    onRecWatch: on('rec:watch'),
    clockPublish: (status: unknown) => rpc('clockPublish', status),
    clockGet: () => rpc('clockGet'),
    onClock: on('clock:status'),
    remoteCommand: (cmd: string) => rpc('remoteCommand', cmd, clientId),
    onRemoteCmd: on('remote:cmd'),
    stop: () => rpc('stop', clientId),
    setDetached: (on: boolean) => rpc('setDetached', on, clientId),
    locate: (frame: number) => rpc('locate', frame, clientId),
    getState: () => rpc('getState'),

    loadShow: async () => { const r = await openShowFile(); return r && 'show' in r ? r.show : null },
    saveShow: async (show: Show) => download(`${show.name ?? 'show'}.json`, show),
    openShowFile,
    loadShowDirect: (show: Show, seq?: number) => rpc('loadShowDirect', show, seq),
    loadShowDelta: (sent: unknown, baseSeq: number, seq: number) => rpc('loadShowDelta', sent, baseSeq, seq),
    ltcNativeInputs: () => rpc('ltcNativeInputs'),
    ltcNativeStart: (uid: string, channel: number, fps: number, lostMs: number) => rpc('ltcNativeStart', uid, channel, fps, lostMs),
    ltcNativeSet: (opts: { fps?: number; lostMs?: number }) => rpc('ltcNativeSet', opts),
    ltcNativeStop: () => rpc('ltcNativeStop'),
    onLtcNative: on('ltc:native'),
    selectShow: (show: Show, entryId?: string) => rpc('selectShow', show, clientId, entryId),
    onLtcFollow: on('ltc:follow'),
    onLtcRec: on('ltc:rec'),
    getCurrentShow: () => rpc('getCurrentShow'),
    sessionGet: () => rpc('sessionGet'),
    sessionSet: (data: unknown, baseRev: number | null) => rpc('sessionSet', data, clientId, baseRev),
    onSession: on('session:changed'),
    onSessionWritten: on('session:written'),
    onReconnect: (cb: () => void) => { reconnectCbs.add(cb); return () => { reconnectCbs.delete(cb) } },
    onLink: (cb: (up: boolean) => void) => { linkCbs.add(cb); cb(linkUp); return () => { linkCbs.delete(cb) } },
    onTransportCmd: on('transport:cmd'),
    getRemoteServer: async () => null,
    setRemoteServer: async () => null,
    setRemoteNetwork: async () => null,
    setUsbAutoOpen: async () => null,
    openOnUsbTablet: async () => 'not available in the browser',
    onRemoteChanged: () => () => {},

    // Showfiles: written by the engine into its folder; opened from a picked file (a
    // browser has no file paths, so an opened showfile is saved as a new one)
    showfileOpen: async () => {
      const file = await pickFile('.rtshow,.json,application/json')
      if (!file) return null
      try {
        const d = JSON.parse(await file.text()), data = { ...d, entries: fillEntries(d?.entries) }
        return isShowfile(data) ? { data, path: null }
          : { error: d?.format === SHOWFILE_FORMAT ? `${file.name}: ${rundownProblem(data.entries)}` : `${file.name} is not a showfile` }
      } catch { return { error: `${file.name} is damaged (not valid JSON)` } }
    },
    showfileSaveAs: async () => null,
    showfileWrite: (path: string, data: unknown) => rpc('showfileWrite', path, data),
    showfileWriteSession: (path: string, name: string, activeId: string, composition: string | undefined, rev: number) =>
      rpc('showfileWriteSession', path, name, activeId, composition, rev),
    showfileDefaultPath: (name: string) => rpc('showfileDefaultPath', name),
    showfileRename: (path: string, name: string) => rpc('showfileRename', path, name),

    openAudioFile: async () => {
      const file = await pickFile('audio/*,.wav')
      if (!file) return null
      return { filePath: file.name, data: new Uint8Array(await file.arrayBuffer()) }
    },

    readAudioFile: async (filePath: string) => {
      const res = await fetch(`/__tl/audio?path=${encodeURIComponent(filePath)}${key ? `&k=${encodeURIComponent(key)}` : ''}`)
      if (!res.ok) return null
      return { filePath, data: new Uint8Array(await res.arrayBuffer()) }
    },

    audioFileStat: (filePath: string) => rpc('audioFileStat', filePath),
    getComposition: () => rpc('getComposition'),
    getThumbnail: (layerId: number, clipId: number) => rpc('getThumbnail', layerId, clipId),
    getLayerRaw: (layerIndex: number) => rpc('getLayerRaw', layerIndex),
    getGroupRaw: (groupIndex: number) => rpc('getGroupRaw', groupIndex),
    getClipById: (clipId: number) => rpc('getClipById', clipId),
    getClipRaw: (layerIndex: number, clipIndex: number) => rpc('getClipRaw', layerIndex, clipIndex),

    triggerClip: (layer: number, clip: number) => rpc('triggerClip', layer, clip),
    triggerColumn: (column: number) => rpc('triggerColumn', column),
    clearLayer: (layer: number) => rpc('clearLayer', layer),
    sendOsc: (address: string, value: number) => rpc('sendOsc', address, value),
    selectDeck: (index: number) => rpc('selectDeck', index),
    setParamById: (id: number, value: number | string | boolean) => rpc('setParamById', id, value),
    resetParam: (id: number) => rpc('resetParam', id),
    resetParams: (ids: number[], refs?: unknown[]) => rpc('resetParams', ids, refs),
    getParamById: (id: number) => rpc('getParamById', id),
    setTargets: (map: Record<string, unknown>) => rpc('setTargets', map),
    reenableAutomation: (ids?: string[]) => rpc('reenableAutomation', ids),
    setRecordParams: (targets: unknown[]) => rpc('setRecordParams', targets),
    setRecordArmed: (armed: boolean) => rpc('setRecordArmed', armed),
    onOverrides: on('engine:overrides'),
    onRecord: on('engine:record'),
    onClip: on('engine:clip'),
    connectResolume: (host: string, oscPort: number, restPort: number) =>
      rpc('connectResolume', host, oscPort, restPort),

    fireCue: (cue: unknown, layer: number) => rpc('fireCue', cue, layer),
    fireClip: (cue: unknown, layer: number) => rpc('fireClip', cue, layer),

    sendLtcFrame: (ltcAbsFrame: number) => { rpc('sendLtcFrame', ltcAbsFrame).catch(() => {}) },
    sendLtcStop: () => { rpc('sendLtcStop').catch(() => {}) },
    sendLtcTc: (tc: string, input: string) => { rpc('ltcTcPublish', tc, input).catch(() => {}) },
    onLtcTc: on('ltc:tc'),

    onTick: on('engine:tick'),
    onResolumeStatus: on('resolume:status'),
    onCompositionUpdate: on('resolume:compositionUpdate'),
  }
}
