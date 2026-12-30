// Robni primeri zadnjega pregleda pred commitom (27. 12. 2026): izbrisan stolpec, pocasna Arena, UNLINK med connectom,
// 'Play Once & Clear', shranjena pavza, razrezan clip skritega decka, obicajno predvajanje.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'
const id = mock.clipId
async function rigUp(build: (rig: any) => any[], pre?: (a: any) => void, opts: any = {}) {
  const arena = await mock.start(opts); pre?.(arena)
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const w = await openWindow(build(rig)); await sleep(800)
  return { arena, w, api: w.api, end: async () => { w.dispose(); await arena.stop() } }
}
const lateOf = (arena: any, c: number, t0: number, at: number) => { const t = arena.connects(c)[0]?.t; return t ? t - t0 - at : Infinity }
async function main() {
  // stolpec zbrisan: cue kaze na rezo, ki je ni
  for (const [n, deck, deckless] of [['shown', 1, false], ['hidden', 3, false], ['no deckId', 1, true]] as [string, number, boolean][]) await scenario(`edge/column gone (${n}) blocks others`, async () => {
    const x = await rigUp(rig => { const s = makeShow('gone', rig, [{ layer: 1, slot: 1, deck, start: 3, dur: 30 }, { layer: 2, slot: 1, deck: 1, start: 3.2, dur: 30 }, { layer: 3, slot: 1, deck: 1, start: 4.6, dur: 30 }]); Object.assign(s.tracks[0].clips[0], { clipId: 98765, clipIndex: 9, clipName: 'Gone' }); if (deckless) for (const k of ['deckId', 'deckIndex', 'deckName']) delete s.tracks[0].clips[0][k]; return [s] })
    try { x.api.locate(sec(2)); await sleep(400); const t0 = Date.now(); x.api.play(); await sleep(9000)
      const max = deck === 1 ? 200 : 350   // skrit deck: nalaganje decka samo
      const a = lateOf(x.arena, id(1, 2, 1), t0, 1200), b = lateOf(x.arena, id(1, 3, 1), t0, 2600)
      return { ok: a < max && b < max, detail: `L2 +${a} ms, L3 +${b} ms` } } finally { await x.end() }
  })
  await scenario('edge/deckless cue, slot empty', async () => {
    const x = await rigUp(rig => { const s = makeShow('empty', rig, [{ layer: 1, slot: 3, deck: 1, start: 3, dur: 30 }, { layer: 2, slot: 1, deck: 1, start: 3.2, dur: 30 }, { layer: 3, slot: 1, deck: 1, start: 4.6, dur: 30 }]); Object.assign(s.tracks[0].clips[0], { clipId: 98765 }); for (const k of ['deckId', 'deckIndex', 'deckName']) delete s.tracks[0].clips[0][k]; return [s] }, a => { a.findClip(id(1, 1, 3)).connected.value = 'Empty' })
    try { x.api.locate(sec(2)); await sleep(400); const t0 = Date.now(); x.api.play(); await sleep(9000)
      const a = lateOf(x.arena, id(1, 2, 1), t0, 1200), b = lateOf(x.arena, id(1, 3, 1), t0, 2600)
      return { ok: a < 200 && b < 200, detail: `L2 +${a} ms, L3 +${b} ms` } } finally { await x.end() }
  })
  // kontrolni znak v imenu: nadzor clipa ne prebere
  for (const nm of ['plain', 'ctl\u0001name']) await scenario(`edge/clip dropped under playhead, name ${JSON.stringify(nm)}`, async () => {
    const x = await rigUp(rig => [makeShow('ctl', rig, [{ layer: 1, slot: 1, deck: 1, start: 1, dur: 60 }])], a => { a.findClip(id(1, 2, 3)).name.value = nm })
    try { x.api.locate(sec(2)); x.api.play(); await sleep(800)
      const cue = { ...makeShow('y', {} as any, [{ layer: 2, slot: 3, deck: 1, start: 1, dur: 60 }]).tracks[0].clips[0], clipName: nm }
      x.w.setShow(0, s => ({ ...s, tracks: s.tracks.map((t: any) => t.resolumeLayerId === mock.layerId(2) ? { ...t, clips: [cue] } : t) }))
      const t = await until(() => x.arena.isPlaying(id(1, 2, 3)), 5000, 100)
      return { ok: t >= 0, detail: `on air after ${t} ms; layer2 track ${x.w.shows[0].tracks.some((t: any) => t.clips?.some((c: any) => c.clipId === id(1, 2, 3)))}` } } finally { await x.end() }
  })
  // shranjena pavza, cue tik po tem, ko operater odpre deck
  for (const after of [150, 350, 800]) await scenario(`edge/stored pause, cue ${after} ms after the operator opens its deck`, async () => {
    const c = id(2, 2, 1)
    const x = await rigUp(rig => [makeShow('pz', rig, [{ layer: 2, slot: 1, deck: 2, start: 4, dur: 40 }])], a => a.setValue(c, 'dir', '||'))
    try { x.api.locate(sec(2)); await sleep(300); x.api.play(); await sleep(2000 - after); x.arena.select(2); await sleep(after + 1500)
      const a = x.arena.clipState(c)!; await sleep(500); const b = x.arena.clipState(c)!
      return { ok: b.on && b.dir === '>', detail: `on ${b.on} dir ${b.dir} pos ${a.pos.toFixed(0)} -> ${b.pos.toFixed(0)}` } } finally { await x.end() }
  })
  // kratek 'Play Once & Clear' clip
  await scenario('edge/Play Once & Clear clip of 300 ms, longer cue', async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('once', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 20 }])], a => { const k = a.findClip(c); k.transport.controls.playmode.value = 'Play Once & Clear'; k.transport.position.out = 300 })
    try { x.api.locate(sec(2)); x.api.play(); await sleep(6000); const k = x.arena.connects(c); return { ok: k.length === 1, detail: `connected ${k.length}x at ${k.map((e: any) => e.t - k[0].t)}` } } finally { await x.end() }
  })
  await scenario('edge/jump past the media end of a Play Once & Clear clip', async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('once2', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 60 }])], a => { a.findClip(c).transport.controls.playmode.value = 'Play Once & Clear' })
    try { x.api.locate(sec(1)); x.api.play(); await sleep(500); x.api.locate(sec(20)); await sleep(5000); const k = x.arena.connects(c); return { ok: k.length <= 1, detail: `connected ${k.length}x at ${k.map((e: any) => e.t - k[0].t)}` } } finally { await x.end() }
  })
  // razrezan clip skritega decka tece naprej
  await scenario('edge/split clip of a hidden deck is not retriggered', async () => {
    const c = id(2, 2, 1)
    const x = await rigUp(rig => { const s = makeShow('split', rig, [{ layer: 2, slot: 1, deck: 2, start: 3, dur: 3 }, { layer: 2, slot: 1, deck: 2, start: 6, dur: 20 }]); const [a, b] = s.tracks[0].clips; a.trim = b.trim = 'edit'; b.mediaStart = sec(3); b.mediaLength = a.mediaLength = sec(60); return [s] })
    try { x.api.locate(sec(1)); x.api.play(); await sleep(7500); const k = x.arena.connects(c); return { ok: k.length === 1, detail: `connected ${k.length}x at ${k.map((e: any) => e.t - k[0].t)}, pos ${x.arena.clipState(c)!.pos.toFixed(0)}` } } finally { await x.end() }
  })
  // UNLINK, ko pripravljen connect caka na Areno
  for (const d of [100, 500, 900]) await scenario(`edge/UNLINK ${d} ms after a locate into a clip, Arena answers in 400 ms`, async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('unl', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 60 }])])
    try { x.arena.setStall(400); x.api.locate(sec(10)); await sleep(d); x.w.eng.scheduler.detach(); await sleep(3000); x.arena.setStall(0); await sleep(1000)
      const s = x.arena.clipState(c)!; return { ok: s.dir === '>', detail: `on ${s.on} dir ${s.dir}` } } finally { await x.end() }
  })
  // skok v clip in takoj ven
  for (const stall of [0, 30, 150]) for (const playing of [false, true]) await scenario(`edge/in and out within 60 ms, Arena answers in ${stall} ms, ${playing ? 'playing' : 'stopped'}`, async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('inout', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 10 }])])
    try { x.api.locate(sec(20)); if (playing) x.api.play(); await sleep(500); x.arena.setStall(stall); x.api.locate(sec(5)); await sleep(60); x.api.locate(sec(20)); await sleep(1500); x.arena.setStall(0); await sleep(2500)
      return { ok: !x.arena.isPlaying(c), detail: `left on air: ${x.arena.isPlaying(c)}` } } finally { await x.end() }
  })
  // star pripravljen connect ukrade zeton
  await scenario('edge/scrub over a missing clip to a hidden-deck clip on the same layer', async () => {
    const c = id(2, 2, 1)
    const x = await rigUp(rig => { const s = makeShow('steal', rig, [{ layer: 2, slot: 3, deck: 1, start: 3, dur: 10 }, { layer: 2, slot: 1, deck: 2, start: 15, dur: 30 }]); Object.assign(s.tracks[0].clips[0], { clipId: 98765 }); return [s] }, a => { a.findClip(id(1, 2, 3)).connected.value = 'Empty' })
    try { x.arena.setStall(60); x.api.locate(sec(5)); await sleep(50); x.api.locate(sec(20)); await sleep(1500); x.arena.setStall(0); await sleep(2500)
      const on = x.arena.isPlaying(c); const t0 = Date.now(); x.api.play(); const t = await until(() => x.arena.isPlaying(c), 4000, 50)
      return { ok: on, detail: `on air while stopped ${on}; after Play ${t} ms` } } finally { await x.end() }
  })
  // pozicija po skoku, ko je operater ravno zamenjal deck
  await scenario('edge/position after a jump, engine has not seen the deck change', async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('stalepos', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 60 }])])
    try { x.api.locate(sec(1)); x.api.play(); await sleep(500); x.arena.select(2, true); await sleep(230); x.api.locate(sec(3) + sec(12)); const t0 = Date.now()
      const t = await until(() => x.arena.isPlaying(c), 4000); await sleep(400); const el = 12000 + Date.now() - t0, off = ((x.arena.clipState(c)!.pos - el) % 5000 + 7500) % 5000 - 2500
      return { ok: t >= 0 && Math.abs(off) < 120, detail: `on after ${t} ms, off by ${off.toFixed(0)} ms` } } finally { await x.end() }
  })
  for (const stall of [0, 20, 60]) await scenario(`edge/position after a jump while playing, Arena answers in ${stall} ms`, async () => {
    const c = id(1, 2, 1)
    const x = await rigUp(rig => [makeShow('pos', rig, [{ layer: 2, slot: 1, deck: 1, start: 3, dur: 60 }])])
    try { x.api.locate(sec(1)); x.api.play(); await sleep(500); x.arena.setStall(stall); x.api.locate(sec(3) + sec(12)); const t0 = Date.now()
      const t = await until(() => x.arena.isPlaying(c), 4000); await sleep(600); const el = 12000 + Date.now() - t0, off = ((x.arena.clipState(c)!.pos - el) % 5000 + 7500) % 5000 - 2500
      return { ok: t >= 0 && Math.abs(off) < 150, detail: `on after ${t} ms, off by ${off.toFixed(0)} ms` } } finally { await x.end() }
  })
  // obicajno predvajanje: zamude in stevilo connectov
  await scenario('edge/linear playback: each cue once, on time', async () => {
    const cues: any[] = []
    for (let i = 0; i < 10; i++) cues.push({ layer: 1, slot: 1 + (i % 4), deck: 1, start: 3 + i * 1.6, dur: 1.6 }, { layer: 2, slot: 1 + (i % 4), deck: 2, start: 3 + i * 1.6, dur: 1.6 }, { layer: 3, slot: 1 + (i % 4), deck: i % 2 ? 2 : 1, start: 3.8 + i * 1.6, dur: 1.2 })
    const x = await rigUp(rig => [makeShow('lin', rig, cues)])
    try { x.api.locate(sec(1)); await sleep(300); const t0 = Date.now(); x.api.play(); await sleep(20500)
      const l = x.arena.log.filter((e: any) => e.connect).map((e: any) => ({ ...e, at: e.t - t0 }))
      const lates: number[] = []; let miss = 0
      for (const c of cues) { const w = (c.start - 1) * 1000, e = l.find((e: any) => e.clip === id(c.deck, c.layer, c.slot) && Math.abs(e.at - w) < 700); if (e) lates.push(e.at - w); else miss++ }
      lates.sort((a, b) => a - b)
      // Izmerjeno: -20 do 258 ms (najpoznejsi so clipi skritega decka)
      return { ok: !miss && l.length === cues.length && lates[0] > -80 && lates[lates.length >> 1] < 120 && lates.at(-1)! < 400, detail: `${l.length} connects for ${cues.length} cues, missed ${miss}, late median ${lates[lates.length >> 1]} max ${lates.at(-1)} min ${lates[0]}` } } finally { await x.end() }
  })
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
