// Sinteticni showi za teste: clipi in steze, ki kazejo na clipe lazne Arene (mock-arena.cjs). Brez pravih podatkov.
import { framesToSmpte } from '@tree/main/transport'
// @ts-ignore: CommonJS brez tipov
import * as mock from './mock-arena.cjs'

export const FPS = 25
export const sec = (s: number) => Math.round(s * FPS)
export const smpte = (s: number) => framesToSmpte(Math.round(s * FPS), FPS)

export interface CueSpec { layer: number; slot: number; deck: number; start: number; dur: number; follow?: boolean }
export interface LaneSpec { layer: number; slot: number; deck: number; param: 'opacity' | 'Amount' | 'Size' | 'Mode'; keys: [number, number, string?][]; outside?: 'release' | 'hold' }

const PARAMS: Record<string, { path: string[]; label: string; min: number; max: number; kind: 'range' | 'choice'; options?: string[] }> = {
  opacity: { path: ['video', 'opacity'], label: 'Opacity', min: 0, max: 1, kind: 'range' },
  Amount: { path: ['video', 'sourceparams', 'Amount'], label: 'Amount', min: 0, max: 1, kind: 'range' },
  Size: { path: ['video', 'sourceparams', 'Size'], label: 'Size', min: 0, max: 100, kind: 'range' },
  Mode: { path: ['video', 'sourceparams', 'Mode'], label: 'Mode', min: 0, max: 1, kind: 'choice', options: ['Soft', 'Hard', 'Wild'] },
}

/** Show z clipi (cues) in stezami parametrov clipov. start / dur / ključi v sekundah. */
export function makeShow(name: string, rig: { host: string; oscPort: number; restPort: number; feedbackPort: number }, cues: CueSpec[], lanes: LaneSpec[] = [], extra: any = {}) {
  const tracks: any[] = []
  for (let l = 1; l <= mock.LAYERS; l++) {
    const cs = cues.filter(c => c.layer === l), ls = lanes.filter(a => a.layer === l)
    if (!cs.length && !ls.length) continue
    tracks.push({
      id: `layer-${mock.layerId(l)}`, name: `Layer ${l}`, type: 'layer', resolumeLayerId: mock.layerId(l), resolumeLayerIndex: l, expanded: true,
      clips: cs.map((c, i) => ({
        id: `c-${name}-${l}-${i}`, time: smpte(c.start), duration: smpte(c.dur), clipIndex: c.slot, clipId: mock.clipId(c.deck, l, c.slot),
        clipName: mock.clipName(c.deck, l, c.slot), release: true, mediaLength: sec(mock.LEN / 1000), deckId: mock.deckId(c.deck), deckIndex: c.deck, deckName: `Deck ${c.deck}`,
        ...(c.follow === false ? { follow: false } : {}),
      })),
      automations: ls.map((a, i) => {
        const p = PARAMS[a.param]
        return {
          id: `a-${name}-${l}-${a.slot}-${a.param}-${i}`, name: p.label, enabled: true, kind: p.kind, min: p.min, max: p.max,
          ...(p.options ? { options: p.options } : {}), ...(a.outside ? { outside: a.outside } : {}),
          target: `/composition/layers/${l}/clips/${a.slot}/${p.path.join('/').toLowerCase()}`,
          ref: { scope: 'clip', clipId: mock.clipId(a.deck, l, a.slot), path: p.path, label: p.label },
          keyframes: a.keys.map(([t, v, ease]) => ({ time: smpte(t), value: v, ease: ease ?? 'linear', ...(p.options ? { option: p.options[Math.round(v * (p.options.length - 1))] } : {}) })),
        }
      }),
    })
  }
  return {
    version: 1, name, frameRate: FPS, duration: '00:10:00:00', resolume: rig,
    clock: { source: 'internal', offset: '00:00:00:00', freewheelFrames: 5 }, markers: [], tracks, bpm: 120, ...extra,
  }
}
