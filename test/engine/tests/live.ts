// Kar gre na oder (pregled 30. 12.): GO med tekocim LTC, zastoj Arene med prehodom, dva PLAY, skok sredi druge pesmi,
// GO s tablice, ki ji takoj zatem pade povezava.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const ltc = { clock: { source: 'ltc-a', offset: '01:00:00:00', freewheelFrames: 5 } }
  const A = makeShow('A', rig, [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 300 }], [{ layer: 1, slot: 1, deck: 1, param: 'opacity', keys: [[0, 0], [60, 1]] }], ltc)
  // B: prvi clip na 0, drugi tam, kjer je bila pesem A; layer 1 je po 5 s crn (steza se konca)
  const B = makeShow('B', rig, [{ layer: 2, slot: 1, deck: 1, start: 0, dur: 50 }, { layer: 2, slot: 2, deck: 1, start: 50, dur: 200 }])
  const C = makeShow('C', rig, [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 300 }], [{ layer: 1, slot: 1, deck: 1, param: 'opacity', keys: [[1, 1], [5, 0]] }], ltc)
  const w = await openWindow([A, B, C]), { api, eng } = w
  const first = mock.clipId(1, 2, 1), wrong = mock.clipId(1, 2, 2), faded = mock.clipId(1, 1, 1)

  await scenario('live/GO med tekocim LTC: nova pesem od zacetka', async () => {
    // Kot okno: slicice gredo skozi engine, ki jih na pesmi brez LTC ne uporabi
    const s0 = performance.now(), run = setInterval(() => api.sendLtcFrame(sec(3720) + Math.floor((performance.now() - s0) / 40)), 33)
    w.go(0); await sleep(1500); const t0 = Date.now(), was = eng.transport.now()
    w.go(1); const at = eng.transport.now(); await sleep(800); clearInterval(run); api.sendLtcStop('lost'); const after = eng.transport.now()
    const bad = arena.connects(wrong).filter((e: any) => e.t >= t0).length, good = arena.connects(first).filter((e: any) => e.t >= t0).length
    return { ok: was > sec(120) && at === 0 && after === 0 && bad === 0 && (good > 0 || arena.isPlaying(first)), detail: `na ${at}, po izgubi LTC ${after}, napacen clip ${bad}x, pravi ${good}x` }
  })
  await scenario('live/GO med tekocim LTC na pesem, ki je tudi na LTC', async () => {
    w.go(0); await sleep(300); const s0 = performance.now(), run = setInterval(() => api.sendLtcFrame(sec(3720) + Math.floor((performance.now() - s0) / 40)), 33)
    await sleep(1000); const was = eng.transport.now(); clearInterval(run); w.go(2); const at = eng.transport.now(); await sleep(300); const still = eng.transport.now()
    api.sendLtcFrame(sec(3602)); await sleep(100); const led = eng.transport.now(); api.sendLtcStop()
    return { ok: was > sec(120) && at === 0 && still === 0 && led >= sec(2) && led < sec(3), detail: `${was} > ${at} > ${still}, z novim LTC ${led}` }
  })
  await scenario('live/skok sredi pesmi: parameter koncane steze ne gre na default', async () => {
    w.go(0); await sleep(300); api.locate(sec(30)); await sleep(500)
    // kot okno: vrnitev parametrov prejsnje pesmi pride, ko je playhead ze sredi nove
    w.go(2); eng.transport.setLtcFrame(sec(60)); await sleep(500)
    const id = [...eng.scheduler.targets.values()][0]?.paramId; await api.resetParams([id], [null]); await sleep(700)
    const v = arena.playingValue(faded, 'opacity') ?? arena.stored(faded, 'opacity'); eng.transport.clearLtc()
    return { ok: v === 0, detail: `opacity ${v} (naj bo 0, default 1)` }
  })
  await scenario('live/Arena med prehodom zastane 1,2 s: steza ne gre v MANUAL', async () => {
    w.go(0); await sleep(500); const m = w.manual.length; api.play(); await sleep(1500); arena.holdWs(1200); await sleep(4000); api.stop()
    return { ok: w.manual.length === m, detail: `laznih MANUAL ${w.manual.length - m}` }
  })
  await scenario('live/drugi PLAY med predvajanjem ne vrne pesmi nazaj', async () => {
    w.go(1); await sleep(300); api.play(); await sleep(1500); const a = eng.transport.now(); api.play('tablica'); const b = eng.transport.now(); api.stop()
    return { ok: a > 30 && b >= a, detail: `${a} > ${b}` }
  })
  await scenario('live/GO s tablice: okno izve za pesem takoj', async () => {
    const got: any[] = [], off = eng.addSink((ch: string, p: any) => { if (ch === 'ltc:follow') got.push(p) })
    api.selectShow(w.shows[0], 'tablica-1', '0'); api.selectShow(w.shows[1], undefined, '1'); await sleep(50); off()
    return { ok: got.length === 1 && got[0].id === '0' && got[0].from === 'tablica-1', detail: JSON.stringify(got) }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
