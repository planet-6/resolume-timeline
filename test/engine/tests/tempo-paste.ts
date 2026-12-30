// Lepljenje tempa (shared/tempo.ts): pred mestom lepljenja in za prilepljenim se nic ne premakne, kopiran prehod obdrzi naklon.
import { beatsAtFrame, compileTempoMap, copyTempo, pasteTempo, tempoAt } from '@tree/shared/tempo'
import { scenario, finish } from '../lib'

type P = { frame: number; bpm: number; ramp?: boolean }
const near = (a: number, b: number, tol = 0.05) => Math.abs(a - b) <= tol

async function main() {
  const src: P[] = [{ frame: 0, bpm: 120, ramp: true }, { frame: 1000, bpm: 170 }, { frame: 2000, bpm: 90 }, { frame: 2020, bpm: 100, ramp: true }, { frame: 2110, bpm: 160 }]
  const m = compileTempoMap(src, 25, 120)
  await scenario('tempo-paste/lepljenje sredi prehoda ne spremeni tempa in taktnic pred seboj', async () => {
    const r = compileTempoMap(pasteTempo(src, m, copyTempo(m, 1990, 2010)!, 500), 25, 120)
    const bad = [0, 100, 400, 498].filter(f => !near(tempoAt(r, f), tempoAt(m, f)) || !near(beatsAtFrame(r, f), beatsAtFrame(m, f), 0.01))
    return { ok: !bad.length && near(tempoAt(r, 700), tempoAt(m, 700)), detail: `400: ${tempoAt(r, 400).toFixed(2)} (prej ${tempoAt(m, 400).toFixed(2)}), 700: ${tempoAt(r, 700).toFixed(2)}` }
  })
  await scenario('tempo-paste/prehod, ki ga je konec izbire prerezal, obdrzi naklon', async () => {
    const r = compileTempoMap(pasteTempo(src, m, copyTempo(m, 2010, 2060)!, 3000), 25, 120)
    const bad = [0, 15, 30, 49].filter(d => !near(tempoAt(r, 3000 + d), tempoAt(m, 2010 + d), 0.1))
    return { ok: !bad.length && near(tempoAt(r, 3050), 160) && near(tempoAt(r, 2999), 160), detail: [0, 30, 49, 50].map(d => tempoAt(r, 3000 + d).toFixed(1)).join(' ') }
  })
  await scenario('tempo-paste/koraki brez prehoda: iste tocke kot prej', async () => {
    const s: P[] = [{ frame: 0, bpm: 120 }, { frame: 100, bpm: 130 }], sm = compileTempoMap(s, 25, 120)
    const r = pasteTempo(s, sm, copyTempo(sm, 90, 110)!, 200).map(p => `${p.frame}:${p.bpm}${p.ramp ? 'r' : ''}`).join(' ')
    return { ok: r === '0:120 100:130 200:120 210:130 220:130', detail: r }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
