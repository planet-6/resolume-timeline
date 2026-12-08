// MIDI kontroler za ukaze showa (UNLINK, GO, Play / Stop): Web MIDI v oknu appa, dodelitev z
// "learn" (pritisni gumb na kontrolerju). Isti kontroler lahko hkrati vodi Areno (macOS CoreMIDI
// pošlje vsako sporočilo vsem programom), zato za te ukaze izberi gumbe, ki jih Arena nima.
// Dodelitve so nastavitev tega računalnika (kontroler je priklopljen tu), ne showfila.

export type MidiAction = 'unlink' | 'go' | 'playStop'

export const MIDI_ACTIONS: { id: MidiAction; label: string; detail: string }[] = [
  { id: 'unlink', label: 'UNLINK / RELINK', detail: 'The emergency switch: the timeline lets go of Arena; again puts it back' },
  { id: 'go', label: 'GO', detail: 'The next timeline (SHOW mode while playing: twice)' },
  { id: 'playStop', label: 'Play / Stop', detail: 'Like Space (SHOW mode while playing: twice to stop)' },
]

/** Sporočilo, ki sproži ukaz: nota (note on) ali CC (prehod čez polovico navzgor). */
export interface MidiBinding { kind: 'note' | 'cc'; channel: number; number: number; input?: string }

export type MidiMap = Partial<Record<MidiAction, MidiBinding>>

const STORE = 'resolume-timeline:midi:v1'
export const MIDI_EVENT = 'tl:midi'   // VIEW meni odpre okno MIDI

export function loadMidiMap(): MidiMap {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? '{}')
    const out: MidiMap = {}
    for (const a of MIDI_ACTIONS) {
      const b = v?.[a.id]
      if (b && (b.kind === 'note' || b.kind === 'cc') && Number.isInteger(b.channel) && Number.isInteger(b.number))
        out[a.id] = { kind: b.kind, channel: b.channel, number: b.number, ...(typeof b.input === 'string' ? { input: b.input } : {}) }
    }
    return out
  } catch { return {} }
}

export function saveMidiMap(m: MidiMap) {
  try { localStorage.setItem(STORE, JSON.stringify(m)) } catch { /* zasebno okno: velja do zaprtja */ }
}

/** Surovo sporočilo v obliko za dodelitev; null = ni nota / CC (clock, sysex, note off). */
export function parseMidi(data: ArrayLike<number>): { kind: 'note' | 'cc'; channel: number; number: number; value: number } | null {
  if (data.length < 3) return null
  const st = data[0] & 0xf0, channel = (data[0] & 0x0f) + 1
  if (st === 0x90) return { kind: 'note', channel, number: data[1], value: data[2] }   // velocity 0 = note off
  if (st === 0x80) return { kind: 'note', channel, number: data[1], value: 0 }
  if (st === 0xb0) return { kind: 'cc', channel, number: data[1], value: data[2] }
  return null
}

export const bindingLabel = (b: MidiBinding) =>
  `${b.kind === 'note' ? 'Note' : 'CC'} ${b.number} · ch ${b.channel}${b.input ? ` · ${b.input}` : ''}`

const same = (b: MidiBinding, m: { kind: string; channel: number; number: number }, input: string) =>
  b.kind === m.kind && b.channel === m.channel && b.number === m.number && (!b.input || b.input === input)

/** Usmerjevalnik: sporočilo → ukaz. Sproži le "pritisk" (nota z velocity > 0, CC čez 64 navzgor),
 *  ne spusta, in ne ponovitve istega pritiska (gumb, ki pošilja CC 127 večkrat). */
export class MidiRouter {
  private ccHigh = new Map<string, boolean>()
  learn: MidiAction | null = null
  monitor = false   // okno MIDI je odprto: javi zadnje sporočilo (sicer nič, App se ne riše ob faderjih)
  constructor(public map: MidiMap, private onAction: (a: MidiAction) => void,
    private onLearned: (a: MidiAction, b: MidiBinding) => void) {}

  handle(data: ArrayLike<number>, input: string) {
    const m = parseMidi(data)
    if (!m) return
    let pressed = false
    if (m.kind === 'note') pressed = m.value > 0
    else {
      const key = `${input}|${m.channel}|${m.number}`
      const high = m.value >= 64, was = this.ccHigh.get(key) ?? false
      this.ccHigh.set(key, high)
      pressed = high && !was
    }
    if (!pressed) return
    if (this.learn) {
      const a = this.learn, b: MidiBinding = { kind: m.kind, channel: m.channel, number: m.number, input }
      this.learn = null
      // En gumb, en ukaz: prejšnja dodelitev istega gumba se sprosti
      for (const k of Object.keys(this.map) as MidiAction[]) if (k !== a && same(this.map[k]!, m, input)) delete this.map[k]
      this.map[a] = b
      this.onLearned(a, b)
      return
    }
    for (const a of MIDI_ACTIONS) {
      const b = this.map[a.id]
      if (b && same(b, m, input)) { this.onAction(a.id); return }
    }
  }
}

export interface MidiStatus { supported: boolean; error: string | null; inputs: string[]; last: string | null }

/** Odpre Web MIDI in posluša vse vhode (tudi kasneje priklopljene). Vrne funkcijo za zaprtje. */
export function startMidi(router: MidiRouter, onStatus: (s: MidiStatus) => void): () => void {
  const nav = navigator as Navigator & { requestMIDIAccess?: (o?: { sysex?: boolean }) => Promise<any> }
  let closed = false, access: any = null, last: string | null = null
  const status = (error: string | null = null) => {
    const inputs: string[] = []
    access?.inputs.forEach((i: any) => { if (i.state !== 'disconnected') inputs.push(i.name || 'MIDI input') })
    onStatus({ supported: !!nav.requestMIDIAccess, error, inputs, last })
  }
  const attach = () => {
    access?.inputs.forEach((i: any) => {
      i.onmidimessage = (e: { data: Uint8Array }) => {
        const m = router.monitor ? parseMidi(e.data) : null
        if (m && m.value > 0) { last = `${m.kind === 'note' ? 'Note' : 'CC'} ${m.number} · ch ${m.channel} · ${i.name}`; status() }
        try { router.handle(e.data, i.name || '') } catch (err) { console.error('[midi]', err) }
      }
    })
  }
  if (!nav.requestMIDIAccess) { status('This window has no Web MIDI'); return () => {} }
  nav.requestMIDIAccess({ sysex: false }).then(a => {
    if (closed) return
    access = a
    attach(); status()
    a.onstatechange = () => { attach(); status() }
  }, (e: unknown) => { if (!closed) status(`MIDI not available: ${String((e as Error)?.message ?? e)}`) })
  return () => {
    closed = true
    access?.inputs.forEach((i: any) => { i.onmidimessage = null })
    if (access) access.onstatechange = null
  }
}
