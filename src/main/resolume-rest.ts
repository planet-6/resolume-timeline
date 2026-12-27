import type { ResolumeComposition } from '../shared/resolume'

export type { ResolumeComposition }

/** Id-ji in mesta pridejo iz showfila ali okna (tablica): v naslov zahtevka gre samo celo število, sicer
 *  bi besedilo kot "../.." zadelo drug ukaz Arene. */
const isId = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0

export class ResolumeRest {
  host: string
  port: number

  constructor(host = '127.0.0.1', port = 8080) {
    this.host = host
    this.port = port
  }

  get base() { return `http://${this.host}:${this.port}/api/v1` }

  setBase(host: string, port: number) { this.host = host; this.port = port }

  // Arene ni (poizvedba kompozicije pade) in ne predvajamo: branja za okno (readForWindow,
  // sličice) vrnejo null brez omrežja. Okno sicer sprašuje naprej (inšpektor vsakih 400 ms) in
  // drži povezavo z Areno, ki se zapira. Engine sam bere vedno; ukazi (PUT, POST) gredo vedno.
  // Nastavi EngineHost.
  quiet: () => boolean = () => false

  async getComposition(): Promise<ResolumeComposition | null> {
    return this.getJson<ResolumeComposition>('/composition')
  }

  /** Redna poizvedba (vsaki 2 s): kompozicija ali null. Povezava se po odgovoru zapre
   *  (Connection: close), da med poizvedbami do Arene, ki je ni ali se zapira, ne ostane odprta
   *  nobena. Kompozicija brez layerjev (Arena jo podira) ne šteje: Arena ima vedno vsaj enega. */
  async probe(): Promise<ResolumeComposition | null> {
    try {
      const res = await fetch(`${this.base}/composition`, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(3000) })
      if (!res.ok) return null
      const comp = JSON.parse((await res.text()).replace(/[\u0000-\u001f]/g, ' ')) as ResolumeComposition
      return Array.isArray(comp?.layers) && comp.layers.length > 0 ? comp : null
    } catch { return null }
  }

  // Resolume sometimes puts raw control characters into strings (clip names, paths), which
  // strict JSON parsers reject; blank them before parsing.
  async getJson<T = any>(path: string): Promise<T | null> {
    if (!/^\/[\w/-]+$/.test(path)) return null   // brez pik in %: glej isId
    try {
      const res = await fetch(`${this.base}${path}`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return null
      return JSON.parse((await res.text()).replace(/[\u0000-\u001f]/g, ' ')) as T
    } catch { return null }
  }

  /** Sproži clip po id-ju: true = sprejeto, false = Arena ga nima med naloženimi (drug deck, deck se
   *  še nalaga, clipa ni več), null = povezave ni. Zastoj (ni odgovora v 2 s) šteje za poslano: Arena
   *  zahtevo ima, drug connect bi clip zagnal znova; ali je res v etru, preveri engine. Po mestu tik po menjavi decka Arena odgovori
   *  204 in ne sproži ničesar ali pa clip drugega decka (izmerjeno 27. 12. 2026). */
  async connectClipById(id: number): Promise<boolean | null> {
    if (!isId(id)) return false
    try {
      const res = await fetch(`${this.base}/composition/clips/by-id/${id}/connect`, { method: 'POST', signal: AbortSignal.timeout(2000) })
      return res.ok ? true : res.status === 404 ? false : null
    } catch (e) { return (e as Error)?.name === 'TimeoutError' ? true : null }
  }

  /** Clip po id-ju: false = Arena ga nima med naloženimi (404), null = ni odgovora. */
  async clipById(id: number): Promise<any | false | null> {
    if (!isId(id)) return false
    try {
      const res = await fetch(`${this.base}/composition/clips/by-id/${id}`, { signal: AbortSignal.timeout(2000) })
      // Kot getJson: Arena v imenih včasih pošlje surov kontrolni znak
      return res.ok ? JSON.parse((await res.text()).replace(/[\u0000-\u001f]/g, ' ')) : res.status === 404 ? false : null
    } catch { return null }
  }

  /** Trigger the clip in a slot of the shown deck (layer/slot 1-based). */
  async connectClip(layer: number, slot: number): Promise<boolean> {
    if (!isId(layer) || !isId(slot)) return false
    try {
      const res = await fetch(`${this.base}/composition/layers/${layer}/clips/${slot}/connect`, { method: 'POST', signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch { return false }
  }

  /** Select a deck (1-based index). Only the selected deck's clips can be triggered. */
  async selectDeck(index: number): Promise<boolean> {
    if (!isId(index)) return false
    try {
      const res = await fetch(`${this.base}/composition/decks/${index}/select`, { method: 'POST', signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch { return false }
  }

  async getParamById(id: number): Promise<any | null> {
    return this.getJson(`/parameter/by-id/${id}`)
  }

  /** Branje za okno (inšpektor, sličice): utišano, ko Arene ni in ne predvajamo (quiet). Engine
   *  sam (priprava clipa: clipJsonOf, waitForSlot) bere vedno z getJson: brez tega bi GO tik po
   *  vrnitvi Arene spustil clip v eter nepavziran (review 21. 12.). */
  async readForWindow<T = any>(path: string): Promise<T | null> {
    return this.quiet() ? null : this.getJson<T>(path)
  }

  async getThumbnail(layerId: number, clipId: number): Promise<string | null> {
    if (this.quiet() || !isId(layerId) || !isId(clipId)) return null
    // Clip ids are unique across the composition; the layer-scoped by-id path returns 404
    const urls = [
      `${this.base}/composition/clips/by-id/${clipId}/thumbnail`,
      `${this.base}/composition/layers/by-id/${layerId}/clips/by-id/${clipId}/thumbnail`,
    ]
    for (const url of urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
        if (!res.ok) continue
        const ct = res.headers.get('content-type') ?? 'image/jpeg'
        const buf = await res.arrayBuffer()
        if (buf.byteLength < 100) continue // empty/invalid
        return `data:${ct};base64,${Buffer.from(buf).toString('base64')}`
      } catch { continue }
    }
    return null
  }

  async ping(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/composition`, { signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch { return false }
  }

  // Set a parameter by its path (works for layer-level REST params).
  async setParam(path: string, value: number): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}${path}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }), signal: AbortSignal.timeout(1500),
      })
      return res.ok
    } catch { return false }
  }

  async getParamRange(id: number): Promise<{ min: number; max: number } | null> {
    if (!isId(id)) return null
    try {
      const res = await fetch(`${this.base}/parameter/by-id/${id}`, { signal: AbortSignal.timeout(2000) })
      if (!res.ok) return null
      const p = await res.json() as { min?: unknown; max?: unknown }
      return typeof p.min === 'number' && typeof p.max === 'number' ? { min: p.min, max: p.max } : null
    } catch { return null }
  }

  /** Parameter back to its Resolume default (POST /parameter/by-id/{id}/reset, Arena 7.24;
   *  its animation settings are left alone). */
  async resetParam(id: number): Promise<boolean> {
    if (!isId(id)) return false
    try {
      const res = await fetch(`${this.base}/parameter/by-id/${id}/reset`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resetanimation: false }), signal: AbortSignal.timeout(2000),
      })
      return res.ok
    } catch { return false }
  }

  // Set any parameter by its Resolume internal ID. Real values: number for ranges, the exact
  // option string for choices, true/false for booleans (verified on Arena 7).
  async setParamById(id: number, value: number | string | boolean): Promise<boolean> {
    if (!isId(id)) return false
    try {
      const url = `${this.base}/parameter/by-id/${id}`
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // A hung Resolume would else hold the request for minutes (and what waits on it)
        body: JSON.stringify({ value }), signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        this.warn(`[REST] PUT ${url} → ${res.status}: ${body.slice(0, 80)}`)
      }
      return res.ok
    } catch (e) {
      this.warn(`[REST] setParamById error: ${(e as Error)?.message ?? e}`)
      return false
    }
  }

  // Failures come at the automation's rate while Resolume is away: one line every few seconds
  private warnedAt = 0
  private warn(msg: string) {
    const now = Date.now()
    if (now - this.warnedAt < 5000) return
    this.warnedAt = now
    console.warn(msg)
  }
}
