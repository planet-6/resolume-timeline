// Steza, ki se je koncala pred playheadom (fade-in 0 -> 1 na zacetku clipa) in plato med dvema enakima tockama:
// zacetek sredi clipa, vrednost v clipu, ki igra, mora biti pravilna v 500 ms po tem, ko je clip v eteru.
// Clip je v Areni shranjen z opacity 0 (kot ga je pustil prejsnji zagon / zacetek steze), da je vrednost treba res poslati.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec, LaneSpec } from '../fixtures'

const CUE_DECK = 2, LAYER = 2, SLOT = 1, START = 3
async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const id = mock.clipId(CUE_DECK, LAYER, SLOT)
  const cue = { layer: LAYER, slot: SLOT, deck: CUE_DECK, start: START, dur: 40 }
  const lane = (keys: LaneSpec['keys'], outside?: LaneSpec['outside']): LaneSpec => ({ layer: LAYER, slot: SLOT, deck: CUE_DECK, param: 'opacity', keys, outside })
  const w = await openWindow([makeShow('lanes', rig, [cue], [lane([[START, 0], [START + 1, 1]])])])
  const { api } = w
  const cases: [string, LaneSpec, number, number][] = [
    // [ime, steza, deck v Areni, playhead (s)]
    ['fade-in se je koncal (release), skrit deck', lane([[START, 0], [START + 1, 1]]), 1, 10],
    ['fade-in se je koncal (hold), skrit deck', lane([[START, 0], [START + 1, 1]], 'hold'), 1, 10],
    ['fade-in se je koncal (release), prikazan deck', lane([[START, 0], [START + 1, 1]]), 2, 10],
    ['plato med dvema enakima tockama, skrit deck', lane([[START, 1], [START + 25, 1]]), 1, 10],
  ]
  for (const [name, ln, arenaDeck, T] of cases) {
    await scenario(`lanes/${name}`, async () => {
      api.stop(); w.shows[0] = makeShow('lanes', rig, [cue], [ln]); w.go(0); await sleep(300)
      arena.resetTransport(); arena.setValue(id, 'opacity', 0); arena.select(arenaDeck); await sleep(900)
      api.locate(sec(T)); api.play()
      const on = await until(() => arena.isPlaying(id), 4000, 0)
      if (on < 0) return { ok: false, detail: 'clip ni prisel v etar' }
      const t0 = Date.now()
      const ok = await until(() => arena.playingValue(id, 'opacity') >= 0.99, 500, 250)
      const v = arena.playingValue(id, 'opacity')
      return { ok: ok >= 0, detail: ok >= 0 ? `opacity 1 po ${ok} ms od prihoda v etar` : `opacity ${v} (pricakovano 1) ${Date.now() - t0} ms po prihodu v etar` }
    })
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
