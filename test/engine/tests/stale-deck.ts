// Zastarel deck: pesem na decku 2, vse mirno; operater izbere drug deck BREZ sporocila WebSocketa (engine ne ve); 300 ms kasneje
// se med predvajanjem zacne cue na decku 2. Noben clip drugega decka ne sme biti povezan, noben parameter njegovih clipov zapisan,
// pravi clip mora biti v eteru. Rok: 800 ms po zacetku cuea + (cas nalaganja decka - 200 ms), saj Arena pred koncem nalaganja ne more povezati.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

const CUE_DECK = 2, OTHER = 1, LAYER = 2, SLOT = 1, START = 6
async function main() {
  const arena = await mock.start({ initialDeck: CUE_DECK })
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const id = mock.clipId(CUE_DECK, LAYER, SLOT)
  const show = makeShow('stale', rig, [{ layer: LAYER, slot: SLOT, deck: CUE_DECK, start: START, dur: 30 }],
    [{ layer: LAYER, slot: SLOT, deck: CUE_DECK, param: 'opacity', keys: [[START, 0.3], [START + 20, 0.9]] }])
  const w = await openWindow([show]); const { api } = w
  for (const loadMs of [200, 600, 1200]) {
    await scenario(`stale-deck/deck se nalaga ${loadMs} ms`, async () => {
      api.stop(); w.go(0); await sleep(300)
      arena.setLoad(loadMs); arena.resetTransport(); arena.select(CUE_DECK); await sleep(loadMs + 1200)
      api.locate(sec(START - 2)); api.play(); await sleep(1700)       // playhead 300 ms pred cuejem
      const tSel = Date.now(); arena.select(OTHER, true)               // brez WS sporocila
      const tCue = tSel + 300, nWrites = arena.writes.length
      const deadline = 800 + Math.max(0, loadMs - 200)
      await sleep(Math.max(0, tCue - Date.now()))
      const t = await until(() => arena.isPlaying(id), deadline + 1500, 0, 20)
      const lateMs = t < 0 ? -1 : Date.now() - tCue - 0
      await sleep(600)
      const wrongConn = arena.log.filter(e => e.connect && e.t >= tSel && e.deck === OTHER).length
      const wrongWrites = arena.writes.slice(nWrites).filter(x => !x.dead && x.deck === OTHER).length
      const ok = wrongConn === 0 && wrongWrites === 0 && t >= 0 && lateMs - 0 <= deadline + 600 && lateMs >= 0
      // cas do etra, merjen od cuea (poll 20 ms)
      return { ok: wrongConn === 0 && wrongWrites === 0 && t >= 0 && t <= deadline, detail: `clipov drugega decka povezanih ${wrongConn}, pisanj vanje ${wrongWrites}, pravi clip ${t < 0 ? 'NI v eteru' : `v eteru ${t} ms po cueju (rok ${deadline})`}` }
    })
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
