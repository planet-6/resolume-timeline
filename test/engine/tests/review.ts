// Napake, ki jih je 27. 12. 2026 nasel pregled kode: manjkajoc clip ne sme zadrzati drugih cuejev, zastoj Arene ne sme
// clipa zagnati znova, UNLINK in menjava pesmi prekliceta connect, ki se caka (oboje ima tudi nasprotni preskus), roka na skakajoci stezi je MANUAL.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const missing = makeShow('missing', rig, [{ layer: 1, slot: 1, deck: 3, start: 3, dur: 20 }, { layer: 2, slot: 1, deck: 1, start: 3.2, dur: 20 }, { layer: 3, slot: 1, deck: 1, start: 5, dur: 20 }])
  Object.assign(missing.tracks[0].clips[0], { clipId: 987654321, clipName: 'Tega clipa ni' })
  const one = makeShow('one', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 60, follow: false }])
  const hid = makeShow('hid', rig, [{ layer: 2, slot: 1, deck: 2, start: 0, dur: 60 }])
  const muted = makeShow('muted', rig, [{ layer: 2, slot: 2, deck: 1, start: 0, dur: 60 }]); muted.tracks[0].muted = true
  const steps: [number, number, string][] = Array.from({ length: 100 }, (_, i) => [3 + i * .2, i % 2 ? .9 : .2, 'hold'])
  const step = makeShow('step', rig, [{ layer: 2, slot: 1, deck: 1, start: 2, dur: 30 }], [{ layer: 2, slot: 1, deck: 1, param: 'opacity', keys: steps }])
  const swapped = makeShow('swapped', rig, [{ layer: 3, slot: 2, deck: 3, start: 2, dur: 60 }]); swapped.tracks[0].clips[0].clipId = 987654322
  const w = await openWindow([missing, one, hid, muted, step, swapped]), { api } = w
  const A = mock.clipId(1, 2, 1), H = mock.clipId(2, 2, 1)
  const reset = async (n: number) => { arena.setStall(0); api.stop(); w.go(n); await sleep(400); arena.select(1); for (let l = 1; l <= 3; l++) arena.clear(l); arena.resetTransport(); await sleep(2300) }

  await scenario('review/manjkajoc clip ne zadrzi drugih cuejev', async () => {
    await reset(0); api.locate(sec(1)); const t0 = Date.now(); api.play()
    await sleep(6000)
    const late = (id: number, at: number) => (arena.connects(id)[0]?.t ?? Infinity) - t0 - (at - 1) * 1000
    const a = late(A, 3.2), b = late(mock.clipId(1, 3, 1), 5)
    return { ok: a < 500 && b < 150, detail: `cue 200 ms za manjkajocim ${a.toFixed(0)} ms pozen, cue 2 s za njim ${b.toFixed(0)} ms` }
  })
  for (const stall of [300, 700, 1500]) await scenario(`review/zastoj Arene ${stall} ms ob sprozitvi`, async () => {
    await reset(1); const n = arena.connects(A).length
    api.locate(sec(2)); api.play(); await sleep(850); arena.setStall(stall); await sleep(2500); arena.setStall(0); await sleep(2500)
    const k = arena.connects(A).length - n
    return { ok: k === 1 && arena.isPlaying(A), detail: `sprozen ${k}x` }
  })
  await scenario('review/zastoj Arene 3 s, medtem ko clip igra', async () => {
    await reset(1); const n = arena.connects(A).length
    api.locate(sec(2)); api.play(); await until(() => arena.isPlaying(A), 3000); arena.setStall(3000); await sleep(4000); arena.setStall(0); await sleep(3500)
    const k = arena.connects(A).length - n
    return { ok: k === 1, detail: `sprozen ${k}x` }
  })
  // Arena je na drugem decku: connect caka v enginu na preklop. UNLINK ga mora preklicati, brez UNLINK pa gre v eter
  for (const unlink of [true, false]) await scenario(`review/connect, ki caka na deck, ${unlink ? 'UNLINK preklice' : 'brez UNLINK gre v eter'}`, async () => {
    await reset(2); arena.clear(2); await sleep(300); const n = arena.connects(H).length
    arena.setStall(600); api.locate(sec(10)); api.play(); await sleep(100)
    if (unlink) w.eng.scheduler.detach()
    await sleep(2500); arena.setStall(0); await sleep(2500)
    const k = arena.connects(H).length - n
    w.eng.scheduler.attach()
    return { ok: k === (unlink ? 0 : 1), detail: `clip sprozen ${k}x` }
  })
  await scenario('review/GO, ko connect prejsnje pesmi se caka', async () => {
    await reset(1); const n = arena.connects(H).length
    w.go(2); await sleep(60); w.go(3); await sleep(2500)
    const k = arena.connects(H).length - n
    return { ok: k === 0, detail: `clip prejsnje pesmi sprozen ${k}x` }
  })
  await scenario('review/roka na skakajoci stezi je MANUAL', async () => {
    await reset(4); w.over = {}; const m = w.manual.length
    api.locate(sec(2)); api.play(); await sleep(2500); const auto = w.manual.length - m
    for (let i = 0; i < 40 && w.manual.length === m; i++) { const id = arena.findClip(A)!.video.opacity.id; await fetch(`http://127.0.0.1:${arena.port}/api/v1/parameter/by-id/${id}`, { method: 'PUT', body: JSON.stringify({ value: .4 + i * .005 }) }); await sleep(50) }
    return { ok: auto === 0 && w.manual.length > m, detail: `brez roke ${auto} MANUAL, z roko ${w.manual.length - m}` }
  })
  await scenario('review/zamenjan clip (nov id, isto ime) na decku, ki ga engine se ni videl', async () => {
    arena.setLoad(250); await reset(5); api.locate(sec(1)); api.play()
    const t = await until(() => arena.isPlaying(mock.clipId(3, 3, 2)), 5000, 200); return { ok: t >= 0, detail: `v etru po ${t} ms (cue po 1000 ms)` }
  })
  for (const [name, n, id] of [['prikazan', 1, A], ['skrit', 2, H]] as [string, number, number][]) await scenario(`review/operater klikne drug deck tik ob sprozitvi (${name} deck)`, async () => {
    const bad: string[] = [], times: number[] = []
    for (const at of [-150, -60, -25, -10, 0, 10, 40, 80, 120, 160]) {
      arena.setLoad(250); await reset(n); if (n === 2) { arena.clear(2); await sleep(300) }
      const start = n === 1 ? 3 : 0
      if (n === 1) { api.locate(sec(start - 1)); api.play(); await sleep(1000 + at); arena.select(3) }
      else { setTimeout(() => arena.select(3), 160 + at); api.locate(sec(10)); api.play() }
      const tAt = await until(() => arena.isPlaying(id), 4000, 300); times.push(tAt);
      if (tAt < 0 || tAt > 2500) bad.push(`${at} ms (${tAt})`)
    }
    return { ok: !bad.length, detail: bad.length ? `clipa ni v etru pri kliku ${bad.join(', ')}` : `v etru po ${times.join(", ")} ms` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
