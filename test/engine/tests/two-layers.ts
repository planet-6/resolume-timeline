// Dva layerja s cuei na dveh razlicnih deckih ob isti slicici: ustavljen skok, Play; 20 ponovitev: na obeh layerjih vedno pravi clip.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const id1 = mock.clipId(1, 1, 2), id2 = mock.clipId(2, 2, 3)     // layer 1: deck 1 rez 2; layer 2: deck 2 rez 3
  const show = makeShow('two', rig, [{ layer: 1, slot: 2, deck: 1, start: 5, dur: 30 }, { layer: 2, slot: 3, deck: 2, start: 5, dur: 30 }])
  const w = await openWindow([show]); const { api } = w
  await scenario('two-layers/20 ponovitev ustavljen skok + Play', async () => {
    const fails: string[] = []; let maxMs = 0
    for (let i = -1; i < 20; i++) {       // i = -1: ogrevanje (hladen zagon enginea, ne steje)
      api.stop(); await sleep(100); arena.resetTransport(); arena.select(1 + ((i + 1) % 3)); await sleep(400)
      api.locate(sec(5)); await sleep(100); api.play()
      const right = () => arena.playingOn(1) === id1 && arena.playingOn(2) === id2 && arena.isPlaying(id1) && arena.isPlaying(id2)
      const t = await until(right, 1500, 300, 30)
      if (t < 0 && i >= 0) fails.push(`#${i + 1} (deck ${1 + ((i + 1) % 3)}): layer 1 ${arena.playingOn(1) === id1 ? 'ok' : arena.playingOn(1) ?? 'prazen'}, layer 2 ${arena.playingOn(2) === id2 ? 'ok' : arena.playingOn(2) ?? 'prazen'}; sprozitve ${arena.log.filter(e => e.connect).map(e => `L${e.layer}S${e.slot}d${e.deck}${e.again ? 'again' : ''}`).join(',')}`); else if (i >= 0) maxMs = Math.max(maxMs, t)
    }
    return { ok: fails.length === 0, detail: fails.length ? `${fails.length}/20 napacnih: ${fails.slice(0, 4).join('; ')}` : `20/20 prav, najpocasneje ${maxMs} ms` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
