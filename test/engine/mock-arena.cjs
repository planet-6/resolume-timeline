// Lazna Arena za teste engina (brez prave Arene, brez vrat 7000 / 8080).
// REST + WebSocket na enem vratih, OSC prek UDP. Vsi podatki so sinteticni, kompozicija je narejena v kodi:
// 3 decki x 3 layerji x 4 reze (iste reze na vsakem decku), nekatera imena clipov so enaka na vseh deckih.
//
// Obnasanje deckov, izmerjeno 26. 12. 2026 na Areni 7.24.1 (PROJECT.md "A deck switch returns a mixed composition"):
// - ob izbiri decka sta "selected" in IMENA clipov takoj nova, ID-ji clipov in parametri pa se LOAD ms stari (mesanica)
// - ob nalaganju decka dobijo vsi parametri nove id-je, id-ji clipov ostanejo
// - clip, ki igra, obdrzi svoje parametre tudi, ko njegov deck ni prikazan (by-id odgovarja, dokler igra)
// - vrednosti se shranijo v deck ob zapustitvi decka; clip, ki ugasne na skritem decku, spremembe izgubi
// - med nalaganjem sporocila WebSocketa obdela z zamudo (130-200 ms), branje REST odgovarja sproti
// Transport clipa: pozicija v ms, ki se zares premika, dokler je clip povezan (Connected), smer '>' in streznik tece;
// loop ovije pozicijo; smer '||' ustavi; speed mnozi; playmodeaway 'Restart' ob povezavi postavi pozicijo na 0
// (zakasnitev RESTART_LAG_MS: izmerjeno "pristane na naslednji sliki Arene").
// Kar je NAGIBANO (ni izmerjeno), je oznaceno z "UGANJENO" spodaj.
'use strict'
const http = require('http'), dgram = require('dgram'), net = require('net')
const { WebSocketServer } = require('ws')

const DECKS = 3, LAYERS = 3, SLOTS = 4, LEN = 5000       // dolzina medija vsakega clipa v ms
const RESTART_LAG_MS = 10
const clone = o => JSON.parse(JSON.stringify(o))

// Stalni id-ji (v Areni so id-ji clipov, layerjev in deckov stalni; parametri dobijo nove ob nalaganju decka)
const deckId = d => 5000000 + d
const layerId = l => 6000000 + l
const clipId = (d, l, s) => 7000000 + d * 1000 + l * 10 + s
// Ime: reze 1 in 2 imajo isto ime na vseh deckih (past za prevezavo po imenu), reze 3 in 4 so po deckih razlicne
const clipName = (d, l, s) => (s <= 2 ? `Loop L${l} S${s}` : `Deck ${d} L${l} S${s}`)
// Zacetne vrednosti: vsak clip svoje, da se tuja vrednost vedno pozna
const seedOf = (d, l, s) => (d - 1) * 12 + (l - 1) * 4 + (s - 1)

// Prosta vrata, prosta za TCP in UDP hkrati (REST/WS na TCP, OSC na UDP, ista stevilka za vsak primer: port in port + 1)
async function freePort() {
  for (let i = 0; i < 50; i++) {
    const port = await new Promise((ok, no) => { const s = net.createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)) }) })
    if (port === 7000 || port === 8080 || port === 7999) continue
    if (port > 65533) continue   // rabimo se port + 1 (OSC) in port + 2 (feedback)
    const udpFree = await new Promise(ok => { const u = dgram.createSocket('udp4'); u.once('error', () => ok(false)); u.bind(port + 1, '127.0.0.1', () => u.close(() => ok(true))) })
    const tcp2 = await new Promise(ok => { const s = net.createServer(); s.once('error', () => ok(false)); s.listen(port + 1, '127.0.0.1', () => s.close(() => ok(true))) })
    if (udpFree && tcp2) return port
  }
  throw new Error('no free port')
}

function makeComposition(opts = {}) {
  let pid = 1               // zacasni id-ji parametrov; prave dobijo ob nalaganju (reg)
  const P = (valuetype, value, extra = {}) => ({ id: pid++, valuetype, value, ...extra })
  const R = (min, max, value) => P('ParamRange', value, { min, max, in: min, out: max })
  const C = (value, options) => P('ParamChoice', value, { index: options.indexOf(value), options })
  const D = (o, def) => ({ ...o, default: def })   // privzeta vrednost (reset); vrednosti po seed-u se od nje razlikujejo
  const clipJson = (d, l, s) => {
    const k = seedOf(d, l, s)
    return {
      id: clipId(d, l, s),
      name: P('ParamString', clipName(d, l, s)),
      selected: P('ParamTrigger', false),
      connected: P('ParamState', 'Disconnected', { options: ['Empty', 'Disconnected', 'Previewing', 'Connected', 'Connected & previewing'], index: 1 }),
      transporttype: C('Timeline', ['Timeline', 'BPM Sync']),
      transport: {
        position: R(0, LEN, 0),
        controls: {
          playdirection: C('>', ['<', '||', '>']),
          playmode: C('Loop', ['Loop', 'Bounce', 'Random', 'Play Once & Clear', 'Play Once & Hold']),
          playmodeaway: C('Restart', ['Restart', 'Continue', 'Relative']),
          duration: R(0.001, 604800, LEN / 1000),
          speed: R(0, 10, 1),
        },
      },
      video: {
        opacity: D(R(0, 1, 1), 1),
        effects: [],
        fileinfo: { path: 'synthetic.mov', exists: true, duration_ms: LEN, width: 640, height: 360 },
        // 2 ParamRange + 1 ParamChoice (parameter izvora)
        sourceparams: {
          Amount: D(R(0, 1, round2(0.05 + 0.02 * k)), 0.5),
          Size: D(R(0, 100, 10 + k), 50),
          Mode: D(C(['Soft', 'Hard', 'Wild'][k % 3], ['Soft', 'Hard', 'Wild']), 'Soft'),
        },
      },
    }
  }
  const round2 = x => Math.round(x * 100) / 100
  const layerJson = (l, deckN) => ({
    id: layerId(l),
    name: P('ParamString', `Layer ${l}`),
    bypassed: P('ParamBoolean', false),
    solo: P('ParamBoolean', false),
    master: R(0, 1, 1),
    video: { opacity: R(0, 1, 1), effects: opts.layerEffect ? [{ id: 700 + l, name: opts.layerEffect, display_name: opts.layerEffect, mixer: null, params: { Amount: R(0, 1, 0) } }] : [] },
    transition: { duration: R(0, 10, 0), blend_mode: C('Alpha', ['Add', 'Alpha']) },
    clips: Array.from({ length: SLOTS }, (_, s) => clipJson(deckN, l, s + 1)),
  })
  // Skladisce: deck -> [layer][slot]; osnova: kompozicija brez clipov (layerji so isti na vseh deckih)
  const store = {}
  for (let d = 1; d <= DECKS; d++) store[d] = Array.from({ length: LAYERS }, (_, li) => layerJson(li + 1, d).clips)
  const base = {
    name: P('ParamString', 'Synthetic composition'),
    master: R(0, 1, 1),
    speed: R(0, 10, 1),
    decks: Array.from({ length: DECKS }, (_, i) => ({ id: deckId(i + 1), closed: false, name: P('ParamString', `Deck ${i + 1}`), selected: P('ParamTrigger', i === 0) })),
    columns: Array.from({ length: SLOTS }, (_, s) => ({ id: 8000000 + s, name: P('ParamString', `Column ${s + 1}`), connected: P('ParamState', 'Disconnected', { options: ['Disconnected', 'Connected'], index: 0 }) })),
    layergroups: [],
    tempocontroller: { tempo: R(20, 500, 120), resync: P('ParamEvent', null) },
    layers: Array.from({ length: LAYERS }, (_, li) => { const { clips, ...rest } = layerJson(li + 1, 1); return { ...rest, clips: [] } }),
  }
  return { base, store }
}

/**
 * opts: { port, oscPort (privzeto port + 1), load = [ms za deck 1, ms za druge], wsStall = ms (obdelava WS med nalaganjem),
 *         initialDeck = 1, opacity: { [clipId]: stored opacity } }
 */
async function start(opts = {}) {
  const port = opts.port ?? await freePort(), oscPort = opts.oscPort ?? port + 1
  const load = opts.load ?? [200, 200], wsStall = opts.wsStall ?? 0
  const isVideo = opts.video ?? ((d, l, s) => s <= 2)       // reze 1-2 so video clipi, 3-4 generatorji
  const videoIds = new Set(); for (let d = 1; d <= DECKS; d++) for (let l = 1; l <= LAYERS; l++) for (let s = 1; s <= SLOTS; s++) if (isVideo(d, l, s)) videoIds.add(clipId(d, l, s))
  const { base, store } = makeComposition(opts)
  for (const [id, v] of Object.entries(opts.opacity ?? {})) for (const d of Object.keys(store)) for (const cl of store[d]) for (const k of cl) if (k.id === Number(id)) k.video.opacity.value = v

  let nextId = 9e9
  const params = new Map()            // id parametra -> { o, deck, clip, li, s }
  const playing = new Map()           // layer (0-based) -> { deck, slot, k }
  const writes = [], log = [], subs = new Map()
  let selected = opts.initialDeck ?? 1, loaded = selected, live = null, loadTimer = null, stall = 0, up = true
  let server = null, wss = null, udp = null

  const walk = (o, f) => { if (!o || typeof o !== 'object') return; if (o.valuetype && o.id) f(o); for (const v of Object.values(o)) walk(v, f) }
  const reg = (k, deck, li, s) => walk(k, o => { o.id = nextId++; params.set(o.id, { o, deck, clip: k.id, li, s }) })
  const unreg = k => walk(k, o => params.delete(o.id))
  const isPlaying = k => [...playing.values()].some(p => p.k === k)

  const loadDeck = d => {
    // ob zapustitvi decka se vrednosti shranijo (tudi clipa, ki igra); clip, ki ne igra, izgubi id-je parametrov
    if (live) live.forEach((cl, li) => cl.forEach((k, s) => { store[loaded][li][s] = clone(k); if (!isPlaying(k)) unreg(k) }))
    loaded = d
    live = store[d].map((cl, li) => cl.map((k, s) => {
      const p = playing.get(li); if (p && p.deck === d && p.slot === s) return p.k   // clip, ki igra, ostane isti objekt
      const n = clone(k); if (n.connected.value !== 'Empty') n.connected.value = 'Disconnected'
      if (!videoIds.has(n.id)) n.transport.controls.playdirection.value = '>'   // generator: po nalaganju decka spet '>'; video clip drzi '||' kot vsak parameter
      reg(n, d, li, s); return n
    }))
  }
  // parametri layerjev in kompozicije: stalni id-ji (ne menjajo se z deckom)
  for (const l of base.layers) { const { clips, ...rest } = l; walk(rest, o => { o.id = nextId++; params.set(o.id, { o, deck: 0, clip: 0 }) }) }
  walk({ ...base, layers: undefined, decks: undefined }, o => { o.id = nextId++; params.set(o.id, { o, deck: 0, clip: 0 }) })
  for (const d of base.decks) walk(d, o => { o.id = nextId++; params.set(o.id, { o, deck: 0, clip: 0 }) })
  loadDeck(loaded)

  // ── WS: zakasnitev obdelave sporocil med nalaganjem ──
  // (casovnik samo, kadar kaj caka: stalen na 1 ms bi drzal skip-clock.cjs na korakih po 1 ms)
  let wsHold = 0, qTimer = null; const queue = []
  const drain = () => { qTimer = null; while (queue.length && Date.now() >= wsHold) queue.shift()(); if (queue.length) later() }
  const later = () => { qTimer ??= setTimeout(drain, Math.max(1, wsHold - Date.now())); qTimer.unref() }
  const big = () => { const m = JSON.stringify({ pad: 'x'.repeat(30000) }); for (const ws of subs.keys()) ws.send(m) }

  const pendingOsc = []    // OSC connect po slotu, poslan med nalaganjem decka: Arena ga drzi in sprozi reza NOVEGA decka, ko je ta nalozen
  let quiet = false     // operaterjev klik brez sporocila WebSocketa (Arena push ne poslje)
  const bigQ = () => { if (!quiet) big() }
  const select = (d, q = false) => {
    if (!up || !store[d]) return
    quiet = q
    if (d !== selected && wsStall) wsHold = Date.now() + wsStall
    selected = d; bigQ()
    clearTimeout(loadTimer)
    if (d !== loaded) loadTimer = setTimeout(() => { loadDeck(d); bigQ(); const held = pendingOsc.splice(0); for (const [li, s] of held) connect(li, s) }, d === 1 ? load[0] : load[1])
    else pendingOsc.length = 0
  }
  const comp = () => {
    const c = { ...base, decks: base.decks.map((x, i) => ({ ...x, selected: { ...x.selected, value: i + 1 === selected } })) }
    c.layers = base.layers.map((l, li) => ({ ...l, clips: live[li].map((k, s) => selected === loaded ? k : { ...k, name: { ...k.name, value: store[selected][li][s].name.value } }) }))
    return c
  }

  // ── povezovanje clipov ──
  const restartTimers = new Set()
  const rewind = k => { const p = k.transport.position; p.value = Number(p.in ?? p.min ?? 0) }
  const connect = (li, s) => {
    const k = live[li]?.[s]; if (!k || k.connected.value === 'Empty') return
    const old = playing.get(li)
    if (old && old.k === k) { rewind(k); log.push({ t: Date.now(), connect: `L${li + 1}S${s + 1}`, clip: k.id, deck: loaded, layer: li + 1, slot: s + 1, again: true }); return }   // ponovna povezava clipa, ki ze igra, ga požene znova (izmerjeno 27. 12.)
    clearLayer(li)
    playing.set(li, { deck: loaded, slot: s, k })
    // Connected se pokaze 10-45 ms po povezavi (izmerjeno 27. 12.); UGANJENO: 25 ms
    setTimeout(() => { if (playing.get(li)?.k === k) k.connected.value = 'Connected' }, 25)
    log.push({ t: Date.now(), connect: `L${li + 1}S${s + 1}`, clip: k.id, deck: loaded, layer: li + 1, slot: s + 1 })
    if (k.transport.controls.playmodeaway.value === 'Restart') { const tm = setTimeout(() => { restartTimers.delete(tm); if (playing.get(li)?.k === k) rewind(k) }, RESTART_LAG_MS); restartTimers.add(tm) }
  }
  const clearLayer = li => {
    const p = playing.get(li); if (!p) return
    playing.delete(li); p.k.connected.value = 'Disconnected'
    log.push({ t: Date.now(), clear: `L${li + 1}`, clip: p.k.id })
    if (!live[li].includes(p.k)) unreg(p.k)   // clip s skritega decka: parametri izginejo, nezapisane vrednosti tudi
  }

  // ── fizika transporta ──
  let lastTick = Date.now()
  const phys = setInterval(() => {
    const now = Date.now(), dt = now - lastTick; lastTick = now
    if (!up) return
    for (const [li, p] of [...playing]) {
      const k = p.k, c = k.transport.controls, pos = k.transport.position
      const dir = c.playdirection.value; if (dir === '||') continue
      const inM = Number(pos.in), outM = Number(pos.out), len = outM - inM
      let v = Number(pos.value) + (dir === '>' ? 1 : -1) * dt * Number(c.speed.value)
      const mode = c.playmode.value
      if (mode === 'Loop') v = inM + (((v - inM) % len) + len) % len
      else if (v >= outM || v <= inM) { if (mode === 'Play Once & Clear') { clearLayer(li); continue } v = Math.min(outM, Math.max(inM, v)) }
      pos.value = v
    }
  }, 5); phys.unref()

  // ── pisanje ──
  const nameOf = (k, o) => { let n = '?'; if (k.video.opacity === o) n = 'opacity'; for (const [a, b] of Object.entries(k.video.sourceparams ?? {})) if (b === o) n = a; if (k.transport.position === o) n = 'position'; return n }
  const push = (id, type, o) => { for (const [ws, set] of subs) if (set.has(id)) ws.send(JSON.stringify({ type, id, value: o.value, valuetype: o.valuetype })) }
  const allClips = () => [...live.flat(), ...[...playing.values()].map(p => p.k)]
  const write = (id, v, via) => {
    const e = params.get(id)
    if (!e) { writes.push({ t: Date.now(), id, dead: true, v, via }); return false }
    e.o.value = v
    const k = e.clip ? allClips().find(k => k.id === e.clip) : null
    writes.push({ t: Date.now(), id, clip: e.clip, deck: e.deck, p: k ? nameOf(k, e.o) : '-', v, via }); push(id, 'parameter_update', e.o); return true
  }

  // ── HTTP ──
  const body = r => new Promise(ok => { let b = ''; r.on('data', d => b += d); r.on('end', () => ok(b)) })
  const handler = async (req, res) => {
    const p = req.url.replace(/^\/api\/v1/, ''), b = req.method === 'GET' ? '' : await body(req); let m
    if (stall) await new Promise(r => setTimeout(r, stall))
    const send = o => { if (o === null || o === undefined) { res.statusCode = 404; return res.end() } res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o).replace(/\\u0001/g, '\x01')) }   // Arena kontrolni znak v imenu poslje surov
    if (req.method === 'GET') {
      if (p === '/composition') return send(comp())
      if ((m = p.match(/^\/composition\/layers\/(\d+)\/clips\/(\d+)$/))) return send(comp().layers[m[1] - 1]?.clips[m[2] - 1])
      if ((m = p.match(/^\/composition\/layers\/(\d+)$/))) return send(comp().layers[m[1] - 1])
      // by-id: clip prikazanega decka ali clip, ki igra (skrit deck)
      if ((m = p.match(/^\/composition\/clips\/by-id\/(\d+)$/))) { const id = Number(m[1]); return send(comp().layers.flatMap(l => l.clips).find(k => k.id === id) ?? [...playing.values()].find(x => x.k.id === id)?.k) }
      if ((m = p.match(/^\/parameter\/by-id\/(\d+)$/))) return send(params.get(Number(m[1]))?.o)
      return send(null)
    }
    if (process.env.MOCK_TRACE && req.method !== 'GET') console.log('REST', req.method, p)
    let ok = true
    if ((m = p.match(/^\/parameter\/by-id\/(\d+)\/reset$/))) { const e = params.get(Number(m[1])); ok = !!e; if (e) { const o = e.o; write(Number(m[1]), o.default ?? (o.valuetype === 'ParamBoolean' ? false : o.valuetype === 'ParamRange' ? o.min : (o.options ?? [])[0]), 'reset') } }
    else if ((m = p.match(/^\/parameter\/by-id\/(\d+)$/))) ok = write(Number(m[1]), JSON.parse(b).value, 'rest')
    else if ((m = p.match(/^\/composition\/layers\/(\d+)\/clips\/(\d+)\/connect$/))) { if (selected === loaded) connect(m[1] - 1, m[2] - 1); else log.push({ t: Date.now(), ignored: 'rest slot connect during load' }) }   // med nalaganjem: 204, a brez ucinka (izmerjeno 27. 12.)
    else if ((m = p.match(/^\/composition\/clips\/by-id\/(\d+)\/connect$/))) { const id = Number(m[1]); let hit = false; live.forEach((cl, li) => cl.forEach((k, s) => { if (k.id === id) { hit = true; connect(li, s) } })); ok = hit }   // 404, ce clip ni na nalozenem decku
    else if ((m = p.match(/^\/composition\/layers\/(\d+)\/clear$/))) clearLayer(m[1] - 1)
    else if ((m = p.match(/^\/composition\/decks\/(\d+)\/select$/))) select(Number(m[1]))
    res.statusCode = ok ? 204 : 404; res.end()
  }
  const onWs = ws => {
    subs.set(ws, new Set()); ws.on('close', () => subs.delete(ws))
    ws.on('message', d => {
      const x = JSON.parse(String(d)), id = Number(String(x.parameter).split('/').pop())
      queue.push(() => {
        const e = params.get(id)
        if (x.action === 'subscribe' && e) { subs.get(ws)?.add(id); ws.send(JSON.stringify({ type: 'parameter_subscribed', id, value: e.o.value })) }
        if (x.action === 'unsubscribe') subs.get(ws)?.delete(id)
        if (x.action === 'set') write(id, x.value, 'ws')
      })
      later()
    })
  }
  const openUdp = () => new Promise(ok => {
    udp = dgram.createSocket('udp4')
    udp.on('message', b => {
      const a = b.toString('latin1').split('\0')[0]; if (process.env.MOCK_TRACE) console.log('OSC', a, b.readInt32BE(b.length - 4), 'sel/loaded', selected, loaded); const on = b.readInt32BE(b.length - 4) !== 0; let m
      if (on && (m = a.match(/layers\/(\d+)\/clips\/(\d+)\/connect$/))) { if (selected === loaded) connect(m[1] - 1, m[2] - 1); else pendingOsc.push([m[1] - 1, m[2] - 1]) }
      if (on && (m = a.match(/layers\/(\d+)\/clear$/))) clearLayer(m[1] - 1)
    })
    udp.bind(oscPort, '127.0.0.1', ok)
  })
  const openServer = () => new Promise(ok => {
    server = http.createServer(handler)
    wss = new WebSocketServer({ server, path: '/api/v1' }); wss.on('connection', onWs)
    server.listen(port, '127.0.0.1', ok)
  })
  await openServer(); await openUdp()

  const api = {
    port, oscPort, writes, log, playing, store, params, DECKS, LAYERS, SLOTS, LEN,
    get selected() { return selected }, get loaded() { return loaded }, get up() { return up },
    holdWs: ms => { wsHold = Date.now() + ms },   // Arena zastane: zapise prek WebSocketa obdela pozneje, po vrsti
    setStall: ms => { stall = ms }, setLoad: ms => { load[0] = ms; load[1] = ms },
    // ── operater (1-based kot v Areni) ──
    select,                                                       // klik na zavihek decka
    clear: layer => clearLayer(layer - 1),                       // operater pocisti layer
    connect: (layer, slot) => connect(layer - 1, slot - 1),      // operater sprozi clip na PRIKAZANEM (nalozenem) decku
    // ── Arena odide in se vrne: vsi clipi odklopljeni, pozicije na 0, kompozicija znova nalozena (novi id-ji parametrov) ──
    down() {
      if (!up) return Promise.resolve()
      up = false
      for (const li of [...playing.keys()]) { const k = playing.get(li).k; clearLayer(li); rewind(k) }
      for (const t of restartTimers) clearTimeout(t); restartTimers.clear()
      wss.clients.forEach(c => c.terminate()); subs.clear()
      udp.close()
      return new Promise(ok => { server.close(() => ok()); server.closeAllConnections?.() })
    },
    async back() {
      if (up) return
      loadDeck(selected)    // znova nalozena kompozicija: novi id-ji parametrov (UGANJENO: Arena se vrne na deck, ki je bil izbran)
      await openServer(); await openUdp(); up = true; lastTick = Date.now()
    },
    async restart(downMs = 2000) { await api.down(); await new Promise(r => setTimeout(r, downMs)); await api.back() },
    // operater premakne clip v Areni (zamenja mesti dveh rež istega decka); clip obdrži id (vidi se v shranjenih .avc)
    move(deck, [l1, s1], [l2, s2]) {
      const g = deck === loaded ? live : store[deck], t = g[l1 - 1][s1 - 1]
      g[l1 - 1][s1 - 1] = g[l2 - 1][s2 - 1]; g[l2 - 1][s2 - 1] = t; big()
    },
    // isto med deckoma: [deck, layer, reza]
    moveDeck([d1, l1, s1], [d2, l2, s2]) {
      const g = d => d === loaded ? live : store[d], a = g(d1), b = g(d2), t = a[l1 - 1][s1 - 1]
      a[l1 - 1][s1 - 1] = b[l2 - 1][s2 - 1]; b[l2 - 1][s2 - 1] = t; big()
    },
    // ── stanje za teste ──
    comp,
    clipId, deckId, layerId, clipName,
    findClip: id => { for (const k of allClips()) if (k.id === id) return k; for (const d of Object.keys(store)) for (const cl of store[d]) for (const k of cl) if (k.id === id) return k },
    isPlaying: id => [...playing.values()].some(p => p.k.id === id && p.k.connected.value === 'Connected'),
    isVideo: id => videoIds.has(id),
    playingOn: layer => { const p = playing.get(layer - 1); return p ? p.k.id : null },
    // vrednost parametra clipa v shrambi decka (ne glede na to, ali je deck prikazan; clip, ki igra na skritem decku, vrne zivo vrednost)
    stored: (id, n) => { const p = [...playing.values()].find(p => p.k.id === id); const k = p ? p.k : (live.flat().find(k => k.id === id) ?? Object.values(store).flat(2).find(k => k.id === id)); return (n === 'opacity' ? k.video.opacity : n === 'dir' ? k.transport.controls.playdirection : k.video.sourceparams[n]).value },
    // stanje clipa, ki igra (ali clipa na prikazanem decku): { on, dir, pos, opacity, Amount, Size, Mode }
    clipState: id => {
      const k = api.findClip(id); if (!k) return null
      const sp = k.video.sourceparams, reachable = live.flat().includes(k) || [...playing.values()].some(p => p.k === k)   // clip skritega decka, ki ne igra, ni dosegljiv (by-id 404)
      return { on: reachable && String(k.connected.value).startsWith('Connected'), dir: k.transport.controls.playdirection.value, pos: Number(k.transport.position.value),
        opacity: k.video.opacity.value, Amount: sp.Amount.value, Size: sp.Size.value, Mode: sp.Mode.value }
    },
    playingValue: (id, n) => { const p = [...playing.values()].find(p => p.k.id === id); return p && (n === 'opacity' ? p.k.video.opacity : p.k.video.sourceparams?.[n])?.value },
    // vrednosti parametrov clipov deck-a (shranjene ali zive), brez povezave z id-ji parametrov
    values: d => {
      const cl = d === loaded ? live : store[d], o = {}
      cl.flat().forEach(k => { for (const [n, x] of Object.entries({ opacity: k.video.opacity, ...k.video.sourceparams })) o[`${k.id}|${n}`] = x.value })
      // clip s skritega decka, ki igra: njegove zive vrednosti
      for (const p of playing.values()) if (p.deck === d && d !== loaded) for (const [n, x] of Object.entries({ opacity: p.k.video.opacity, ...p.k.video.sourceparams })) o[`${p.k.id}|${n}`] = x.value
      return o
    },
    // izhodisce med primeri: vsi clipi spet kot na zacetku (smer '>', Restart, pozicija 0, brez ujetih ugasitev); vrednosti parametrov ostanejo
    resetTransport() {
      for (const li of [...playing.keys()]) clearLayer(li)
      const each = k => { const c = k.transport.controls; c.playdirection.value = '>'; c.playmodeaway.value = 'Restart'; c.playmode.value = 'Loop'; c.speed.value = 1; rewind(k) }
      live.flat().forEach(each); for (const d of Object.keys(store)) store[d].flat().forEach(each)
      log.length = 0; writes.length = 0
    },
    // vrednost parametra clipa (n: 'opacity' ali ime parametra izvora), shranjena in ziva
    setValue(id, n, v) {
      for (const k of [...allClips(), ...Object.values(store).flat(2)]) if (k.id === id) (n === 'opacity' ? k.video.opacity : n === 'dir' ? k.transport.controls.playdirection : k.video.sourceparams[n]).value = v
    },
    deadWrites: () => writes.filter(w => w.dead),
    connects: (clip) => log.filter(e => e.connect && (clip === undefined || e.clip === clip)),
    async stop() {
      clearInterval(phys); for (const t of restartTimers) clearTimeout(t); clearTimeout(loadTimer)
      if (up) { wss.clients.forEach(c => c.terminate()); server.close(); server.closeAllConnections?.(); udp.close() }
    },
  }
  return api
}

module.exports = { start, freePort, DECKS, LAYERS, SLOTS, LEN, clipId, deckId, layerId, clipName }
