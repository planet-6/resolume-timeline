// Izguba LTC med pesmijo: timeline tece naprej na svojo uro (brez skoka), PLAY in STOP se odkleneta; LTC, ki se vrne, spet prevzame.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec, smpte } from '../fixtures'
import { LtcFollower } from '@tree/shared/ltcFollow'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const ltc = { clock: { source: 'ltc-a', offset: '01:00:00:00', freewheelFrames: 5 } }
  // Pesem s 30 s clipa in stezo skupine do 3:00
  const withGroup: any = makeShow('G', rig, [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 30 }], [], ltc)
  withGroup.tracks.push({ id: 'group-1', name: 'Group', type: 'group', resolumeGroupId: 900, resolumeGroupIndex: 1, expanded: true,
    automations: [{ id: 'ga', name: 'Master', enabled: true, kind: 'range', min: 0, max: 1, target: '', keyframes: [{ time: smpte(0), value: 1, ease: 'linear' }, { time: smpte(180), value: 0, ease: 'linear' }] }] })
  const w = await openWindow([makeShow('A', rig, [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 300 }], [], ltc), makeShow('B', rig, [{ layer: 1, slot: 1, deck: 1, start: 0, dur: 30 }], [], ltc), withGroup]), { api, eng } = w
  const clip = mock.clipId(1, 1, 1), now = () => eng.transport.now() as number
  let run: any = null, t0 = 0, from = 0
  const song = () => sec(from) + (performance.now() - t0) / 40   // kje je pesem v resnici
  const feed = (late = 0) => { clearInterval(run); run = setInterval(() => api.sendLtcFrame(sec(3600) + Math.floor(song()) - late), 33) }
  const start = async (n: number, at: number) => { clearInterval(run); api.setDetached(false); w.go(n); await sleep(300); from = at; t0 = performance.now(); feed(); await sleep(1500) }
  const lose = async (ms: number) => { clearInterval(run); await sleep(400); api.sendLtcStop('lost'); await sleep(ms) }
  // Najvecji korak playheada nazaj in naprej (slicic na 10 ms)
  const watch = () => { let last = now(), back = 0, fwd = 0; const i = setInterval(() => { const n = now(); back = Math.max(back, last - n); fwd = Math.max(fwd, n - last); last = n }, 10); return () => { clearInterval(i); return { back, fwd } } }

  await scenario('ltc-loss/timeline tece naprej brez skoka, clip v Areni tudi', async () => {
    await start(0, 20); const n = arena.connects(clip).length, end = watch(); await lose(4000); const j = end(), s = api.getState(), dir = arena.clipState(clip)!.dir, off = Math.abs(now() - song())
    return { ok: s.playing && !s.ltcLed && !s.ltcOff && off <= 2 && j.back === 0 && j.fwd <= 3 && dir === '>' && arena.connects(clip).length === n, detail: `odstopanje ${off.toFixed(1)} slicic, korak nazaj ${j.back}, naprej ${j.fwd}, clip ${dir}` }
  })
  await scenario('ltc-loss/LTC se vrne tri slicice zadaj: brez skoka nazaj, spet vodi', async () => {
    await start(0, 20); await lose(2000); const end = watch(); feed(3); await sleep(1500); const j = end(), s = api.getState()
    return { ok: s.ltcLed && s.playing && j.back === 0, detail: `korak nazaj ${j.back}, na ${now()}, pesem ${song().toFixed(0)}` }
  })
  await scenario('ltc-loss/okno zastane 0,6 s in slicice pridejo naenkrat: brez skoka nazaj', async () => {
    await start(0, 20); clearInterval(run); const n = arena.connects(clip).length, end = watch()
    // Vsaka slicica nosi cas, ko je bila dekodirana
    const late: [number, number][] = []; for (let i = 0; i < 15; i++) { await sleep(40); late.push([sec(3600) + Math.floor(song()), Date.now()]) }
    for (const [f, at] of late) { api.sendLtcFrame(f, at); await sleep(2) } feed(); await sleep(800); const j = end(), off = Math.abs(now() - song())
    return { ok: j.back === 0 && off <= 2 && arena.connects(clip).length === n && api.getState().ltcLed, detail: `korak nazaj ${j.back}, odstopanje ${off.toFixed(1)}` }
  })
  await scenario('ltc-loss/okno zastane 8 s: stare slicice ne vrnejo playheada', async () => {
    await start(0, 20); clearInterval(run); const n = arena.connects(clip).length, late: [number, number][] = []
    for (let i = 0; i < 200; i++) { await sleep(40); late.push([sec(3600) + Math.floor(song()), Date.now()]) }
    const end = watch(); for (const [f, at] of late) { api.sendLtcFrame(f, at); await sleep(2) } feed(); await sleep(800); const j = end(), off = Math.abs(now() - song())
    return { ok: j.back === 0 && off <= 2 && arena.connects(clip).length === n && api.getState().ltcLed, detail: `korak nazaj ${j.back}, odstopanje ${off.toFixed(1)}` }
  })
  await scenario('ltc-loss/STOP in PLAY po izgubi delata', async () => {
    await start(0, 20); await lose(1000); api.stop(); const a = now(); await sleep(1000); const held = now() === a && !api.getState().playing; api.play(); await sleep(1000)
    return { ok: held && api.getState().playing && now() > a + 20, detail: `STOP na ${a}, po PLAY ${now()}` }
  })
  await scenario('ltc-loss/okno obvisi (brez sporocila o izgubi): tece naprej', async () => {
    await start(0, 20); clearInterval(run); await sleep(4000); const s = api.getState(), off = Math.abs(now() - song())
    return { ok: s.playing && !s.ltcLed && off <= 2, detail: `odstopanje ${off.toFixed(1)} slicic` }
  })
  await scenario('ltc-loss/UNLINK po izgubi in PLAY: kjer bi pesem bila', async () => {
    await start(0, 20); await lose(2000); api.setDetached(true); await sleep(2000); api.play(); const off = Math.abs(now() - song())
    return { ok: off <= 3 && api.getState().playing, detail: `odstopanje ${off.toFixed(1)} slicic` }
  })
  await scenario('ltc-loss/po izgubi pride timecode druge pesmi: ustavi se', async () => {
    await start(0, 20); const rundown: any = w.shows.map((show, i) => ({ id: String(i), type: 'show', show: i ? { ...show, clock: { ...show.clock, offset: '02:00:00:00' } } : show }))
    // Isto pravilo kot okno in vhod kartice: slicice odloca LtcFollower
    const f = new LtcFollower(), tc = (hh: number, ss: number) => { const d = f.frame(hh, 0, ss, 0, { rundown, activeId: '0', activeShow: w.shows[0], input: 'a', fps: 25, freewheelFrames: 5, followTc: false, detached: false, recArmedIdle: false, now: performance.now() }); if (d.stop) api.sendLtcStop('outside'); return d }
    tc(1, 21); await lose(1000); const was = api.getState().playing; tc(2, 5); await sleep(200)
    return { ok: was && !api.getState().playing, detail: `tekel ${was}, zdaj ${api.getState().playing}` }
  })
  await scenario('ltc-loss/po izgubi preklopljen na notranjo uro: LTC, ki se vrne, ga ne ustavi', async () => {
    await start(0, 20); await lose(1000); api.loadShowDirect({ ...w.shows[0], clock: { ...w.shows[0].clock, source: 'internal' } }); await sleep(300)
    api.sendLtcStop('outside'); await sleep(300); const ok = api.getState().playing; api.loadShowDirect(w.shows[0])
    return { ok, detail: `tece ${ok}` }
  })
  await scenario('ltc-loss/steza skupine cez zadnji clip: se ne ustavi prezgodaj', async () => {
    await start(2, 25); await lose(7000); return { ok: api.getState().playing && now() > sec(33), detail: `na ${now()}, tece ${api.getState().playing}` }
  })
  await scenario('ltc-loss/na koncu pesmi se ustavi sam', async () => {
    await start(1, 25); await lose(2000); const mid = api.getState().playing; await sleep(3500); const s = api.getState(), a = now()
    await start(0, 25); await lose(6000)
    return { ok: mid && !s.playing && a >= sec(30) && a < sec(31) && api.getState().playing, detail: `ustavljen na ${a} (konec ${sec(30)}); daljsa pesem tece ${api.getState().playing}` }
  })
  clearInterval(run); w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
