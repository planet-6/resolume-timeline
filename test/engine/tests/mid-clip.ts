// Zacetek sredi clipa: ali clip, sredi katerega se znajde predvajanje, v Areni res igra, in to na pravem mestu loopa.
// 15 primerov, vsak za SKRIT deck (Arena kaze deck 1, clip je na decku 2) in za PRIKAZAN deck (Arena kaze deck 2).
// Pogoj: clip Connected, smer '>', pozicija loopa znotraj 100 ms od (playhead - zacetek clipa) mod dolzina; drzi 400 ms.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, FPS, sec } from '../fixtures'

const CUE_DECK = 2, LAYER = 2, SLOT = 1, OTHER_SLOT = 3
const START = 10, DUR = 40, T = START + 3           // playhead 3 s v clipu; clip je dolg 40 s, medij 5 s (loop)
async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const cue = { layer: LAYER, slot: SLOT, deck: CUE_DECK, start: START, dur: DUR }
  const other = { layer: LAYER, slot: OTHER_SLOT, deck: CUE_DECK, start: START + 45, dur: 10 }
  const show = makeShow('mid-clip A', rig, [cue, other])
  const show2 = makeShow('mid-clip B', rig, [{ layer: 1, slot: 1, deck: 1, start: 2, dur: 20 }])
  const orig = JSON.parse(JSON.stringify(show))
  const w = await openWindow([show, show2])
  const { api, eng } = w
  const clipId = mock.clipId(CUE_DECK, LAYER, SLOT), s = sec(START), Tf = sec(T)
  const state = () => arena.clipState(clipId)!
  const offset = () => {
    const x = state(), want = (((eng.transport.exactFrame() - s) / FPS) * 1000) % mock.LEN
    const off = Math.abs(x.pos - want); return Math.min(off, mock.LEN - off)
  }
  const good = () => { const x = state(); return x.on && x.dir === '>' && offset() < 100 }
  const setClips = (f: (c: any[]) => any[]) => w.setShow(0, sh => ({ ...sh, tracks: sh.tracks.map((t: any) => t.name === `Layer ${LAYER}` ? { ...t, clips: f(t.clips) } : t) }))
  const cueJ = () => orig.tracks.find((t: any) => t.name === `Layer ${LAYER}`).clips[0]

  const cases: [string, () => Promise<void>][] = [
    ['Play sredi clipa (skok ustavljen, Play cez 1 s)', async () => { api.locate(Tf); await sleep(1000); api.play() }],
    ['Skok in takoj Play', async () => { api.locate(Tf); api.play() }],
    ['Skok med predvajanjem', async () => { api.play(); await sleep(800); api.locate(Tf) }],
    ['Dva hitra skoka v isti clip med predvajanjem (150 ms)', async () => { api.play(); await sleep(800); api.locate(Tf); await sleep(150); api.locate(Tf + 60) }],
    ['Vlecenje playheada cez clip (10 skokov po 40 ms)', async () => { api.play(); await sleep(800); for (let i = 0; i < 10; i++) { api.locate(Tf + i * 35); await sleep(40) } }],
    ['Vlecenje ustavljen, takoj Play', async () => { for (let i = 0; i < 10; i++) { api.locate(Tf + i * 35); await sleep(40) } api.play() }],
    ['Skok, Play, Stop, Play hitro', async () => { api.locate(Tf); api.play(); await sleep(80); api.stop(); await sleep(60); api.play() }],
    ['LTC se zacne sredi clipa', async () => { w.ltcStart(Tf) }],
    ['Menjava pesmi, takoj LTC sredi clipa', async () => { w.go(1); await sleep(600); w.go(0); await sleep(60); w.ltcStart(Tf) }],
    ['LTC skoci za 40 slicic takoj po zacetku', async () => { w.ltcStart(Tf); await sleep(120); w.ltcStop(); w.ltcStart(Tf + 60) }],
    ['Layer pocisen v Areni ustavljen, cez 2 s Play', async () => { api.locate(Tf); await sleep(1200); arena.clear(LAYER); await sleep(2000); api.play() }],
    ['Drug clip z roko ustavljen, cez 2 s Play', async () => { api.locate(Tf); await sleep(1200); arena.connect(LAYER, 4); await sleep(2000); api.play() }],
    ['Unmute layerja sredi clipa med predvajanjem', async () => {
      w.setShow(0, sh => ({ ...sh, tracks: sh.tracks.map((t: any) => t.name === `Layer ${LAYER}` ? { ...t, muted: true } : t) })); await sleep(200)
      api.locate(Tf); api.play(); await sleep(1000)
      w.setShow(0, sh => ({ ...sh, tracks: sh.tracks.map((t: any) => t.name === `Layer ${LAYER}` ? { ...t, muted: false } : t) }))
    }],
    ['Clip postavljen pod playhead med predvajanjem', async () => { const c = cueJ(); setClips(cs => cs.filter(x => x.id !== c.id)); await sleep(100); api.locate(Tf); api.play(); await sleep(1000); setClips(cs => [...cs, c]) }],
    ['Zacetek clipa podaljsan nazaj cez playhead', async () => {
      const c = cueJ(); setClips(cs => cs.map(x => x.id === c.id ? { ...x, time: '00:00:09:00' } : x)); await sleep(100)
      api.locate(sec(START) + 30); api.play(); await sleep(700); setClips(cs => cs.map(x => x.id === c.id ? c : x))
    }],
  ]

  for (const [deckName, arenaDeck] of [['skrit deck', 1], ['prikazan deck', 2]] as [string, number][]) {
    for (const [name, run] of cases) {
      await scenario(`mid-clip/${deckName}/${name}`, async () => {
        w.ltcStop(); api.stop(); w.shows[0] = JSON.parse(JSON.stringify(orig)); w.go(0); await sleep(300)
        arena.resetTransport()
        arena.select(arenaDeck); await sleep(900)
        await run()
        const first = await until(good, 2000, 400)
        if (first >= 0) return { ok: true, detail: `igra po ${first} ms, odmik loopa ${offset().toFixed(0)} ms` }
        const x = state(), c = arena.connects(clipId).length
        return { ok: false, detail: x.on ? `igra, smer ${x.dir}, odmik loopa ${offset().toFixed(0)} ms` : c ? 'sprozen, potem ugasnil' : 'NI SPROZEN' }
      })
    }
  }
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
