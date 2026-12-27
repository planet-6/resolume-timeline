// Vrnitev na default: parametri clipa, ki jih je avtomatiziral timeline A, morajo biti v decku A spet na defaultu, ko je operater pred menjavo
// timelina odprl drug deck (nato spet pokazemo deck A in primerjamo); tudi ko je clip A ob menjavi se igral skrit.
// Parametri brez steze obdrzijo rocno vrednost. Okno poklice resetParams kot releaseRef v App.tsx (id 0 + ref za clip skritega decka).
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

const DEF = { opacity: 1, Amount: 0.5 }
async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const idA = mock.clipId(1, 2, 1)
  const A = makeShow('A', rig, [{ layer: 2, slot: 1, deck: 1, start: 2, dur: 40 }], [
    { layer: 2, slot: 1, deck: 1, param: 'opacity', keys: [[2, 0.2], [30, 0.1]] }, { layer: 2, slot: 1, deck: 1, param: 'Amount', keys: [[2, 0.9], [30, 0.8]] }])
  const B = makeShow('B', rig, [{ layer: 3, slot: 1, deck: 2, start: 2, dur: 40 }], [{ layer: 3, slot: 1, deck: 2, param: 'opacity', keys: [[2, 0.7], [30, 0.7]] }])
  const origA = JSON.parse(JSON.stringify(A))
  const w = await openWindow([A, B]); const { api } = w
  for (const [name, playing] of [['clip A ustavljen, deck skrit ob menjavi', false], ['clip A se igra skrit ob menjavi', true]] as [string, boolean][]) {
    await scenario(`reset-default/${name}`, async () => {
      api.stop(); w.shows[0] = JSON.parse(JSON.stringify(origA)); w.go(0); await sleep(300)
      arena.resetTransport(); arena.setValue(idA, 'opacity', 1); arena.setValue(idA, 'Amount', 0.5); arena.setValue(idA, 'Size', 77)   // Size: rocna vrednost brez steze
      arena.select(1); await sleep(900)
      if (playing) { api.locate(sec(1)); api.play(); if (await until(() => arena.isPlaying(idA), 4000, 600) < 0) return { ok: false, detail: 'clip A ni prisel v etar' } }
      else { api.locate(sec(8)); await sleep(1000) }
      const driven = arena.stored(idA, 'Amount')
      if (Math.abs(driven - 0.5) < 0.1) return { ok: false, detail: `izhodisce: steza ni zapisala Amount (${driven})` }
      arena.select(2); await sleep(900)                 // operater odpre drug deck
      w.go(1); await sleep(1500)                        // menjava timelina (releaseRef)
      arena.select(1); await sleep(2500)                // deck A spet prikazan
      const o = arena.stored(idA, 'opacity'), a = arena.stored(idA, 'Amount'), sz = arena.stored(idA, 'Size')
      const ok = Math.abs(o - DEF.opacity) < 0.01 && Math.abs(a - DEF.Amount) < 0.01 && sz === 77
      return { ok, detail: `opacity ${o} (default 1), Amount ${a} (default 0.5), Size brez steze ${sz} (rocno 77)` }
    })
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
