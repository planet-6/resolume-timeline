// Prehodi steze za show view (shared/moves.ts): posnet pocasen fade (veliko drobnih korakov) je en prehod, mirovanje ni.
import { movesOf } from '@tree/shared/moves'
import { scenario, finish } from '../lib'

const kf = (pts: [number, number, string?][]) => pts.map(([frame, value, curve]) => ({ frame, value, curve: curve ?? 'linear' })) as any
const show = (pts: [number, number, string?][]) => movesOf(kf(pts)).map(m => `${m.from}-${m.to}:${m.values.map(v => v.toFixed(2)).join('>')}`).join(' ')
const ramp = (n: number, len: number, f = (x: number) => x, at = 0) => Array.from({ length: n + 1 }, (_, i) => [at + Math.round(i / n * len), f(i / n)] as [number, number])

async function main() {
  const cases: [string, [number, number, string?][], string][] = [
    ['fade z dvema kljucema', [[0, 0], [500, 1]], '0-500:0.00>1.00'],
    ['posnet fade 20 s, 200 korakov', ramp(200, 500), '0-500:0.00>1.00'],
    ['posnet fade gor in dol', [...ramp(200, 500), ...ramp(200, 500, x => 1 - x, 500).slice(1)], '0-1000:0.00>1.00>0.00'],
    ['mirovanje med prehodoma', [[0, 0], [25, 1], [100, 1], [125, 0]], '0-25:0.00>1.00 100-125:1.00>0.00'],
    ['drobna sprememba ni prehod', [[0, 0.5], [10, 0.505]], ''],
    ['posnetek po dolgem mirovanju se ne zacne prej', [[0, 0], [400, 0.005], ...ramp(100, 250, x => 0.005 + x * 0.9, 400).slice(1)], '400-650:0.01>0.91'],
    ['skok (hold)', [[0, 0, 'hold'], [50, 1]], '50-50:0.00>1.00'],
  ]
  for (const [name, pts, want] of cases) await scenario(`moves/${name}`, async () => { const got = show(pts); return { ok: got === want, detail: got || 'nic' } })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
