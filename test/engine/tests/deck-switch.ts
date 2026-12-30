// Preklopi deckov (okno 26. 12.): vrednosti ene pesmi ne smejo na clipe druge pesmi, brez prevezav clipov in stez, brez lazniga MANUAL.
// Dva timelina (A: clipi decka 1, B: clipi decka 2, ISTE reze in ista imena clipov na obeh deckih = past za prevezavo po imenu).
// Operater klika decke ustavljeno in med predvajanjem, timelina se menjata; 2 seeda. Arena obdela WS med nalaganjem z zamudo 180 ms.
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish } from '../lib'
import { openWindow } from '../window'
import { makeShow, sec, LaneSpec } from '../fixtures'
import { frameKeyframes, sampleLane } from '@tree/shared/automation'
import { smpteToFrames } from '@tree/main/transport'
import { toRestValue } from '@tree/shared/paramTree'

async function run(seed0: number) {
  const arena = await mock.start({ wsStall: 180 })
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const mkTl = (name: string, deck: number, p1: LaneSpec['param'], p2: LaneSpec['param']) => {
    const cues = [1, 2, 3].map(l => ({ layer: l, slot: 1, deck, start: 2, dur: 60 }))
    const lanes: LaneSpec[] = [1, 2, 3].flatMap(l => [
      { layer: l, slot: 1, deck, param: p1, keys: [[2, 0], [30, 1]] as [number, number][] },
      { layer: l, slot: 1, deck, param: p2, keys: [[2, 0.2], [20, 0.9], [40, 0.2]] as [number, number][] }])
    return makeShow(name, rig, cues, lanes)
  }
  const shows = [mkTl('A', 1, 'opacity', 'Amount'), mkTl('B', 2, 'opacity', 'Size')]
  const orig = shows.map(s => JSON.stringify(s.tracks))
  const w = await openWindow(shows)
  const { api, eng } = w
  await sleep(300)
  const before: any = { 1: arena.values(1), 2: arena.values(2) }
  const autoOf = new Set<string>(); for (const o of orig) for (const t of JSON.parse(o)) for (const a of t.automations ?? []) autoOf.add(`${a.ref.clipId}|${a.ref.path.at(-1)}`)
  let checked = 0, wrong = 0
  const check = () => {
    const T = eng.transport.now(), s = w.shows[w.active], fps = s.frameRate
    for (const t of s.tracks) for (const a of t.automations ?? []) {
      if (a.ref?.scope !== 'clip' || w.over[a.id] !== undefined) continue
      const cue = t.clips.find((c: any) => { const b = smpteToFrames(c.time, fps); return c.clipId === a.ref.clipId && T >= b + sec(1) && T < b + smpteToFrames(c.duration, fps) }); if (!cue) continue
      const k = frameKeyframes(a.keyframes, fps, (x: string) => smpteToFrames(x, fps)); if (T < k[0].frame || T > k[k.length - 1].frame) continue
      const v = arena.playingValue(a.ref.clipId, a.ref.path.at(-1)); if (v === undefined) continue
      const x = sampleLane(k, T, a.kind)!, want: any = toRestValue(a.kind ?? 'range', x.value, a, x.option); checked++
      if (typeof want === 'number' ? Math.abs(want - v) > 0.06 * ((a.max ?? 1) - (a.min ?? 0)) : want !== v) wrong++
    }
  }
  const runFor = async (ms: number) => { const e = Date.now() + ms; while (Date.now() < e) { check(); await sleep(50) } }
  let seed = seed0; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  // A) ustavljeno, timeline B sredi, operater klika decke
  w.go(1); await sleep(300); api.locate(sec(15)); await sleep(800)
  for (let i = 0; i < 5; i++) { arena.select(i % 2 ? 1 : 2); await runFor(300 + rnd() * 900) }
  // B) predvajanje B, Arena na decku 1 (clipi s skritega decka)
  arena.select(1); await sleep(1500); w.go(0); await sleep(500); w.go(1); api.locate(sec(10)); api.play(); await runFor(3000)
  // C) med predvajanjem operater gleda druge decke
  for (let i = 0; i < 4; i++) { arena.select(i % 2 ? 1 : 2); await runFor(400 + rnd() * 900) }
  // D) skakanje med timelini
  for (let i = 0; i < 5; i++) { const n = i % 2; w.go(n); api.locate(sec(8 + rnd() * 20)); if (rnd() > .4) api.play(); if (rnd() > .5) arena.select(n + 1); await runFor(500 + rnd() * 900) }
  api.stop(); await sleep(300); for (let l = 1; l <= 3; l++) arena.clear(l); arena.select(1); await sleep(1200); arena.select(2); await sleep(1200); arena.select(1); await sleep(1200)
  const bad: string[] = []
  for (const n of [1, 2]) { const now = arena.values(n); for (const k of Object.keys(before[n])) if (!autoOf.has(k) && JSON.stringify(now[k]) !== JSON.stringify(before[n][k])) bad.push(`${k}: ${before[n][k]} -> ${now[k]}`) }
  const refs = (s: any) => JSON.stringify(s.tracks.map((t: any) => [(t.clips ?? []).map((c: any) => c.clipId), (t.automations ?? []).map((a: any) => a.ref?.clipId)]))
  const refsOk = [0, 1].every(n => refs({ tracks: JSON.parse(orig[n]) }) === refs(w.shows[n]))
  const manual = w.manual.length, relinks = w.relinks
  w.dispose(); await arena.stop()
  return { bad, relinks, manual, refsOk, wrong, checked, dead: arena.deadWrites().length }
}
async function main() {
  for (const seed of [1, 2]) {
    await scenario(`deck-switch/seed ${seed}`, async () => {
      const r = await run(seed)
      // Vrednost za stezo sme zaostati samo hip ob preklopu (izmerjeno 0 do 12 vzorcev od 1600)
      const valuesOk = r.checked > 1000 && r.wrong <= r.checked * 0.02
      const ok = r.bad.length === 0 && r.relinks === 0 && r.manual === 0 && r.refsOk && valuesOk
      return { ok, detail: `tuje vrednosti ${r.bad.length}${r.bad.length ? ' (' + r.bad.slice(0, 3).join('; ') + ')' : ''}, preveze ${r.relinks}, lazni MANUAL ${r.manual}, cue/steze kazejo na prave clipe ${r.refsOk}; vrednost != steza ${r.wrong}/${r.checked}, pisanj na mrtev id ${r.dead}` }
    })
  }
  finish()
}
main().catch(e => { console.error(e); process.exit(1) })
