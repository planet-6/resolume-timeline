// LTC vodi timeline: STOP in PLAY ne naredita nic, izhod je UNLINK. PLAY po UNLINK nadaljuje na notranjo uro, kjer bi pesem
// zdaj bila (clipi v Areni medtem tecejo); LTC se ne uposteva do RELINK ali drugega timelinea.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const ltc = { clock: { source: 'ltc-a', offset: '01:00:00:00', freewheelFrames: 5 } }
  const cue = [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 300 }], lane = [{ layer: 1, slot: 1, deck: 1, param: 'opacity' as const, keys: [[0, 0], [200, 1]] as [number, number][] }]
  const w = await openWindow([makeShow('A', rig, cue, lane, ltc), makeShow('B', rig, cue, lane, ltc), makeShow('I', rig, cue, lane)]), { api, eng } = w
  const clip = mock.clipId(1, 1, 1), now = () => eng.transport.now() as number
  let run: any = null
  // Kot okno: slicice LTC tecejo skozi engine; from v sekundah pesmi
  const ltcFrom = (from: number) => { clearInterval(run); const t0 = performance.now(); run = setInterval(() => api.sendLtcFrame(sec(3600 + from) + Math.floor((performance.now() - t0) / 40)), 33) }
  const ltcEnd = () => { clearInterval(run); api.sendLtcStop() }
  const start = async (n: number, from: number) => { ltcEnd(); w.go(n); await sleep(300); ltcFrom(from); await sleep(1500) }

  await scenario('unlink/STOP in PLAY med LTC ne naredita nic', async () => {
    await start(0, 20); const cmds: string[] = [], off = eng.addSink((ch: string, p: any) => { if (ch === 'transport:cmd') cmds.push(p.cmd) })
    const led = api.getState().ltcLed, a = now(); api.stop(); const p1 = eng.transport.playing; await sleep(500); api.play(); await sleep(500); off()
    return { ok: led && p1 && eng.transport.playing && now() > a + 20 && !cmds.includes('stop'), detail: `${a} > ${now()}, ukazi ${cmds.join()}` }
  })
  await scenario('unlink/PLAY po UNLINK nadaljuje, kjer bi pesem bila; LTC ne vodi vec', async () => {
    await start(0, 20); const n = arena.connects(clip).length, a = now(); api.setDetached(true); const held = now(); await sleep(3000); const still = now()
    ltcFrom(150)   // timecode medtem skoci na napacno mesto
    // Slika: clip, ki igra, se ne sme vrniti na zacetek (najvecji skok nazaj v ms)
    let last = arena.clipState(clip)!.pos, drop = 0; const eye = setInterval(() => { const p = arena.clipState(clip)!.pos; if (p < last && last - p < 4500) drop = Math.max(drop, last - p); last = p }, 5)
    api.play(); const b = now(); await sleep(1500); clearInterval(eye); const s = api.getState(), c = now(), again = arena.connects(clip).length - n
    const ok = held - a <= 1 && still === held && Math.abs(b - a - sec(3)) <= 3 && Math.abs(c - b - sec(1.5)) <= 3 && !s.detached && s.ltcOff && !s.ltcLed && again === 0 && drop < 200
    return { ok, detail: `UNLINK na ${a}, PLAY na ${b}, po 1,5 s ${c}; clip znova sprozen ${again}x, slika nazaj ${Math.round(drop)} ms` }
  })
  await scenario('unlink/STOP po tem drzi, RELINK spet ujame timecode', async () => {
    api.stop(); const a = now(); await sleep(1500); const held = now() === a && !eng.transport.playing, off = api.getState().ltcOff
    api.setDetached(false); await sleep(500); const b = now(), s = api.getState()
    return { ok: held && off && b > sec(150) && s.ltcLed && !s.ltcOff, detail: `STOP na ${a}, po RELINK ${b}` }
  })
  await scenario('unlink/operater med UNLINK zamenja clip: PLAY vrne timelinovega', async () => {
    await start(0, 20); api.setDetached(true); await sleep(300); arena.connect(1, 3); api.play(); const soon = arena.isPlaying(clip); await sleep(2500); const quick = arena.isPlaying(clip)
    api.stop(); await start(0, 20); api.setDetached(true); await sleep(300); arena.connect(1, 3); await sleep(4000); api.play(); await sleep(1000); const late = arena.isPlaying(clip); api.stop()
    return { ok: quick && late, detail: `takoj ${soon}, po 2,5 s ${quick}; PLAY 4 s pozneje ${late}` }
  })
  await scenario('unlink/premik playheada med UNLINK: PLAY od tam, v Areno prej nic', async () => {
    await start(0, 20); api.setDetached(true); await sleep(300); const t0 = Date.now(); api.locate(sec(100)); await sleep(800)
    const sent = arena.writes.filter((x: any) => x.t > t0).length; api.play(); const b = now(); await sleep(300)
    return { ok: sent === 0 && b === sec(100), detail: `PLAY na ${b}, zapisov med UNLINK ${sent}` }
  })
  await scenario('unlink/GO konca UNLINK: naslednjo pesem spet vodi LTC', async () => {
    w.go(1); await sleep(300); const s = api.getState(); ltcFrom(40); await sleep(500)
    return { ok: !s.ltcOff && !s.detached && api.getState().ltcLed && now() > sec(40), detail: `na ${now()}` }
  })
  await scenario('unlink/timeline na notranji uri: PLAY je RELINK in nadaljevanje', async () => {
    ltcEnd(); w.go(2); await sleep(300); api.play(); await sleep(1500); const a = now(); api.setDetached(true); await sleep(1500); api.play(); const b = now(), s = api.getState(); api.stop()
    return { ok: Math.abs(b - a - sec(1.5)) <= 3 && !s.detached && !s.ltcOff, detail: `UNLINK na ${a}, PLAY na ${b}` }
  })
  ltcEnd(); w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
