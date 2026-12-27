// Arena se znova zazene sredi clipa med predvajanjem: clip mora biti znova v eteru (smer '>', pozicija na playheadu) v 6 s po vrnitvi Arene.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, FPS, sec } from '../fixtures'

const CUE_DECK = 2, LAYER = 2, SLOT = 1, START = 3, DOWN_MS = 6000
async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const show = makeShow('restart', rig, [{ layer: LAYER, slot: SLOT, deck: CUE_DECK, start: START, dur: 60 }])
  const orig = JSON.parse(JSON.stringify(show))
  const w = await openWindow([show])
  const { api, eng } = w
  const id = mock.clipId(CUE_DECK, LAYER, SLOT)
  const good = () => {
    const x = arena.clipState(id)!, want = (((eng.transport.exactFrame() - sec(START)) / FPS) * 1000) % mock.LEN, off = Math.abs(x.pos - want)
    return x.on && x.dir === '>' && Math.min(off, mock.LEN - off) < 150
  }
  for (const [deckName, arenaDeck] of [['skrit deck', 1], ['prikazan deck', 2]] as [string, number][]) {
    await scenario(`restart/${deckName}/Arena zazenjena znova sredi clipa`, async () => {
      api.stop(); w.shows[0] = JSON.parse(JSON.stringify(orig)); w.go(0); await sleep(300)
      arena.resetTransport(); arena.select(arenaDeck); await sleep(900)
      api.locate(sec(START - 1)); api.play()
      if (await until(good, 4000, 1000) < 0) return { ok: false, detail: 'clip ni prisel v etar pred ponovnim zagonom' }
      await arena.restart(DOWN_MS); const tBack = Date.now()
      const t = await until(good, 6000, 300)
      return { ok: t >= 0, detail: t >= 0 ? `spet v etru ${t} ms po vrnitvi Arene` : `clip ni spet v etru 6 s po vrnitvi (on=${arena.clipState(id)!.on}, smer ${arena.clipState(id)!.dir}, pozicija ${arena.clipState(id)!.pos.toFixed(0)} ms, pricakovana ${((((eng.transport.exactFrame() - sec(START)) / FPS) * 1000) % mock.LEN).toFixed(0)}); dogodki po vrnitvi: ${JSON.stringify(arena.log.filter(e => e.t >= tBack).slice(0, 6).map(e => ({ ...e, t: e.t - tBack })))}` }
    })
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
