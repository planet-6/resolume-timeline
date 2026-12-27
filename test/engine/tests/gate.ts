// Zapornica za kompozicije (CompositionGate): enotni preskusi s sinteticnimi podatki, brez enginea in brez Arene.
import * as mock from '../mock-arena.cjs'
import { CompositionGate } from '@tree/main/composition-gate'
import { scenario, finish } from '../lib'

// kompozicija: izbran deck, id-ji clipov po layerjih, seznam deckov (id deckov so samo oznake)
const mk = (deck: number, clips: number[][], decks = [1, 2, 3, 4]) => ({ decks: decks.map(i => ({ id: i, selected: { value: i === deck } })), layers: clips.map(c => ({ clips: c.map(id => ({ id })) })) })
// po koliko ms (korak 100) zapornica sprejme to kompozicijo; -1 = nikoli v 6 s
const until = (g: CompositionGate, c: any, from: number) => { for (let ms = 0; ms <= 6000; ms += 100) if (g.accept(c, from + ms)) return ms; return -1 }

async function main() {
  const eq = (name: string, got: unknown, want: unknown) => scenario(`gate/${name}`, async () => ({ ok: got === want, detail: got === want ? '' : `${got} != ${want}` }))
  const h = new CompositionGate()
  await eq('prva kompozicija takoj', h.accept(mk(3, [[31, 32], [33]]), 0), true)
  await eq('ista takoj', h.accept(mk(3, [[31, 32], [33]]), 10), true)
  await eq('deck 4 izbran, id-ji decka 3: zadrzano', h.accept(mk(4, [[31, 32], [33]]), 20), false)
  await eq('nov deck 4 po 1 s', until(h, mk(4, [[41, 42], [43]]), 200), 1000)
  await eq('nazaj na deck 3 takoj', h.accept(mk(3, [[31, 32], [33]]), 3000), true)
  await eq('spet deck 4 takoj', h.accept(mk(4, [[41, 42], [43]]), 3300), true)
  await eq('dodan clip po 1 s', until(h, mk(4, [[41, 42, 44], [43]]), 5000), 1000)
  await eq('zamenjan vrstni red clipov takoj', h.accept(mk(4, [[42, 41, 44], [43]]), 9000), true)
  await eq('clip iz decka 3 prestavljen v 4 po 3 s', until(h, mk(4, [[42, 41, 44, 32], [43]]), 10000), 3000)
  await eq('kompozicija nalozena znova (vsi id-ji novi) po 3 s', until(h, mk(4, [[141, 142], [143]]), 20000), 3000)
  await eq('druga kompozicija (novi decki) po 1 s', until(h, mk(8, [[81, 82]], [7, 8]), 30000), 1000)
  await eq('en deck: vedno', h.accept(mk(1, [[1]], [1]), 40000), true)
  await eq('brez izbranega decka: zadrzano', h.accept(mk(0, [[81]], [7, 8]), 41000), false)
  await eq('brez izbranega decka: obvelja po 3 s', until(h, mk(0, [[82]], [7, 8]), 42000), 3000)

  // Sinteticni posnetek preklopov kot jih meri Arena: 100-280 ms mesanica (izbran je nov deck, id-ji clipov so stari), nato ustaljeno stanje.
  // Mesanica se ne sme sprejeti nikoli; ustaljena kompozicija se mora sprejeti.
  const slow = new CompositionGate(); slow.accept(mk(3, [[31, 32]]), 0)
  let at = 1000, n = 0; while (n < 20 && !slow.accept(mk(4, [[41, 42]]), at, at + 1500)) { at += 1500; n++ }
  await eq('pocasna Arena (branje 1.5 s) se ustali', n, 1)
  await scenario('gate/preklopi deckov: mesanica nikoli sprejeta, ustaljeno stanje vedno', async () => {
    const g = new CompositionGate(), D = [1, 2, 3], ids = (d: number) => [1, 2, 3].map(l => [1, 2, 3, 4].map(s => mock.clipId(d, l, s)))
    let t = 0, mixedAccepted = 0, settledHeld = 0, mixedSeen = 0
    const feed = (sel: number, from: number, ms: number) => g.accept(mk(sel, ids(from), D), t += ms)
    // vsak deck enkrat viden (neznani id-ji veljajo po 1 s enaki), kot ko operater prvic pogleda deck
    for (const d of [1, 2, 3, 1]) for (let k = 0; k < 14 && !g.accept(mk(d, ids(d), D), t += 100); k++);
    let cur = 1
    for (let sw = 0; sw < 40; sw++) {
      const next = sw % 2 ? (cur % 3) + 1 : ((cur + 1) % 3) + 1
      for (let k = 0; k < 4; k++) { mixedSeen++; if (feed(next, cur, 50 + k * 10)) mixedAccepted++ }       // mesanica
      for (let k = 0; k < 3; k++) if (!feed(next, next, 100)) settledHeld++                             // ustaljeno
      cur = next
    }
    return { ok: mixedAccepted === 0 && settledHeld === 0, detail: `mesanic ${mixedSeen}, sprejetih ${mixedAccepted}; ustaljenih zadrzanih ${settledHeld}` }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
