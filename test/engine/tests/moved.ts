// Clip, premaknjen v Areni med urejanjem: v drug stolpec istega layerja (cue mu sledi) in na drug layer (cue ostane na
// svojem layerju: clip ne sme ostati v etru na layerju, ki ga timeline ne vodi).
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const cue = (deck: number, slot: number, dur = 3) => ({ layer: 2, slot, deck, start: 2, dur })
  const lane = (deck: number, slot: number) => ({ layer: 2, slot, deck, param: 'Amount' as const, keys: [[2, .2], [5, .8]] as [number, number][] })
  const shows = [makeShow('shown', rig, [cue(1, 1)], [lane(1, 1)]), makeShow('hidden', rig, [cue(3, 1)], [lane(3, 1)]),
    makeShow('layer', rig, [cue(1, 3)]), makeShow('hlayer', rig, [cue(3, 3)]), makeShow('nodeck', rig, [cue(1, 2)])]
  // Starejsi show: cue brez decka
  for (const k of ['deckId', 'deckIndex', 'deckName']) delete (shows[4].tracks[0] as any).clips[0][k]
  const w = await openWindow(shows), { api } = w
  const run = async (n: number, id: number, slot: number) => {
    api.stop(); w.go(n); await sleep(400); arena.select(1); for (let l = 1; l <= 3; l++) arena.clear(l); arena.resetTransport(); await sleep(2300)
    const k = arena.connects(id).length
    api.locate(sec(1)); api.play()
    const other = await until(() => arena.playingOn(2) !== null && arena.playingOn(2) !== id, 1500), on = await until(() => arena.isPlaying(id), 2000, 300), amount = on >= 0 ? arena.clipState(id)?.Amount : undefined
    await sleep(4500 - Math.max(0, on)); const after = arena.isPlaying(id)
    return { on, after, other, amount, n: arena.connects(id).length - k, slot: (w.shows[n].tracks.find((t: any) => t.clips?.length) as any).clips[0].clipIndex, want: slot }
  }
  for (const [name, n, deck] of [['prikazan', 0, 1], ['skrit', 1, 3]] as [string, number, number][]) await scenario(`moved/drug stolpec istega layerja (${name} deck)`, async () => {
    arena.move(deck, [2, 1], [2, 4])
    const r = await run(n, mock.clipId(deck, 2, 1), 4)
    return { ok: r.on >= 0 && !r.after && r.n === 1 && r.amount > .2 && (deck !== 1 || r.slot === 4), detail: JSON.stringify(r) }
  })
  for (const [name, n, deck] of [['prikazan', 2, 1], ['skrit', 3, 3]] as [string, number, number][]) await scenario(`moved/drug layer (${name} deck): po koncu cuea ni nicesar v etru`, async () => {
    const id = mock.clipId(deck, 2, 3); arena.move(deck, [2, 3], [3, 3])
    const r = await run(n, id, 3)
    return { ok: !r.after && r.on < 0 && (deck !== 1 || r.other < 0), detail: JSON.stringify(r) }
  })
  await scenario('moved/cue brez decka, clip prestavljen na drug layer drugega decka: ne ostane v etru', async () => {
    const id = mock.clipId(1, 2, 2)
    api.stop(); w.go(4); arena.select(1); await sleep(2500)
    arena.select(2); await sleep(600); arena.moveDeck([1, 2, 2], [2, 3, 1]); await sleep(5000)
    const n = arena.connects(id).length; api.locate(sec(1)); api.play(); await sleep(6000)
    return { ok: !arena.isPlaying(id), detail: `connectov ${arena.connects(id).length - n}, po koncu cuea ${arena.isPlaying(id) ? 'se igra' : 'ni v etru'}` }
  })
  await scenario('moved/vrnitev na default: rocna vrednost po njej ostane, tudi ko se deck nalozi znova', async () => {
    api.stop(); w.go(2); arena.select(1); await sleep(2500)
    const id = mock.clipId(1, 1, 1), amount = () => arena.findClip(id)!.video.sourceparams.Amount
    await api.resetParams([amount().id], [{ scope: 'clip', clipId: id, path: ['video', 'sourceparams', 'Amount'], label: 'Amount' }])
    const def = amount().value
    await fetch(`http://127.0.0.1:${arena.port}/api/v1/parameter/by-id/${amount().id}`, { method: 'PUT', body: JSON.stringify({ value: .77 }) })
    arena.select(2); await sleep(2500); arena.select(1); await sleep(3000)
    return { ok: amount().value === .77, detail: `default ${def}, po roki in ponovnem nalaganju ${amount().value}` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
