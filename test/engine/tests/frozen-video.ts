// Zamrznjen video: Stop sredi clipa s prikazanim deckom, odprem drug deck, menjava timelina, vrnitev, Play: smer '>' in pozicija se premika.
// Drugi primer: clip je ze shranjen s smerjo '||' (pred zagonom enginea).
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

const LAYER = 2, SLOT = 1, START = 2
const advancing = async (arena: any, id: number) => {
  const a = arena.clipState(id); await sleep(400); const b = arena.clipState(id)
  const d = (b.pos - a.pos + mock.LEN) % mock.LEN
  return a.on && a.dir === '>' && d > 250 && d < 550
}
async function setup(pre?: (arena: any, id: number) => void) {
  const arena = await mock.start({}), id = mock.clipId(1, LAYER, SLOT)
  pre?.(arena, id)
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const A = makeShow('A', rig, [{ layer: LAYER, slot: SLOT, deck: 1, start: START, dur: 40 }])
  const B = makeShow('B', rig, [{ layer: 3, slot: 1, deck: 2, start: 2, dur: 40 }])
  const w = await openWindow([A, B])
  return { arena, id, w }
}
async function main() {
  await scenario('frozen-video/Stop sredi clipa, drug deck, menjava timelina, Play', async () => {
    const { arena, id, w } = await setup(); const { api } = w
    try {
      if (!arena.isVideo(id)) return { ok: false, detail: 'preskus pricakuje video clip' }
      api.stop(); w.go(0); await sleep(300); arena.resetTransport(); arena.select(1); await sleep(900)
      api.locate(sec(START - 1)); api.play()
      if (await until(() => arena.isPlaying(id), 4000, 800) < 0) return { ok: false, detail: 'clip ni prisel v etar; log ' + JSON.stringify(arena.log.slice(-4)) }
      api.stop(); await sleep(800)
      const frozen = arena.stored(id, 'dir')
      arena.select(2); await sleep(900); w.go(1); await sleep(800); w.go(0); await sleep(500)
      api.locate(sec(START - 1)); api.play()
      const t = await until(() => advancing(arena, id), 5000, 0, 100)
      const x = arena.clipState(id)!
      return { ok: t >= 0, detail: t >= 0 ? `po Play se premika (ob Stop je bil '${frozen}')` : `po Play smer '${x.dir}', pozicija ${x.pos.toFixed(0)} (ob Stop '${frozen}')` }
    } finally { w.dispose(); await arena.stop() }
  })
  await scenario('frozen-video/clip ze shranjen ustavljen pred zagonom enginea', async () => {
    const { arena, id, w } = await setup((a, i) => a.setValue(i, 'dir', '||')); const { api } = w
    try {
      arena.select(1); await sleep(800)
      api.locate(sec(START - 1)); api.play()
      const t = await until(() => advancing(arena, id), 5000, 0, 100)
      const x = arena.clipState(id)!
      return { ok: t >= 0, detail: t >= 0 ? 'se premika' : `smer '${x.dir}', pozicija ${x.pos.toFixed(0)}` }
    } finally { w.dispose(); await arena.stop() }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
