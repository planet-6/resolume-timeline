// Operater ima prednost med predvajanjem: ko je nas clip ze >1 s v eteru in operater pocisti layer ali z roko sprozi drug clip,
// ga engine ne sme znova sprozati, dokler ne pride skok, Play ali naslednji cue. Za skrit in prikazan deck.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

const CUE_DECK = 2, LAYER = 2, SLOT = 1
async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const show = makeShow('operator', rig, [{ layer: LAYER, slot: SLOT, deck: CUE_DECK, start: 3, dur: 40 }])
  const orig = JSON.parse(JSON.stringify(show))
  const w = await openWindow([show])
  const { api } = w
  const id = mock.clipId(CUE_DECK, LAYER, SLOT)
  for (const [deckName, arenaDeck] of [['skrit deck', 1], ['prikazan deck', 2]] as [string, number][]) {
    for (const [what, act] of [
      ['operater pocisti layer', () => arena.clear(LAYER)],
      ['operater z roko sprozi drug clip', () => arena.connect(LAYER, arenaDeck === 2 ? 2 : 4)],
    ] as [string, () => void][]) {
      await scenario(`operator/${deckName}/${what}`, async () => {
        api.stop(); w.shows[0] = JSON.parse(JSON.stringify(orig)); w.go(0); await sleep(300)
        arena.resetTransport(); arena.select(arenaDeck); await sleep(900)
        api.locate(sec(2)); api.play()
        const on = await until(() => arena.isPlaying(id), 4000, 1300)           // clip je >1 s v eteru
        if (on < 0) return { ok: false, detail: 'clip ni prisel v etar (pred operaterjevim posegom)' }
        if (await until(() => arena.loaded === arenaDeck && arena.selected === arenaDeck, 3000, 0) < 0) return { ok: false, detail: 'engine ni vrnil decka operaterja' }
        const before = arena.connects(id).length, shownLayer = arena.playingOn(LAYER)
        act(); const t0 = Date.now()
        await sleep(3500)                                                       // operater je zadnji: nic ne sme biti sprozeno nazaj
        const again = arena.connects(id).filter(e => e.t > t0).length, now = arena.playingOn(LAYER)
        if (again) return { ok: false, detail: `engine je clip znova sprozil (${again}x), operater ga je odstranil; na layerju zdaj ${now ?? 'nic'}` }
        // skok naprej (vec kot 30 slicic): clip je spet timelinov
        api.locate(sec(20))
        const back = await until(() => arena.isPlaying(id), 2000, 200)
        return { ok: back >= 0, detail: `ni znova sprozen; po skoku ${back >= 0 ? `spet v etru po ${back} ms` : 'clip ostane izven etra'}` }
      })
    }
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
