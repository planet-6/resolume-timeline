// Tempo timelinea v Areni ob menjavi pesmi: gre takoj, tudi ce je operater tempo spremenil med timelinom brez BPM (ali FREE)
// in ima naslednja pesem isti tempo kot zadnja, ki ga je engine poslal. Prej je cakal na naslednji poll (do 2 s).
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { openWindow } from '../window'
import { makeShow } from '../fixtures'

async function main() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const cue = [{ layer: 1, slot: 1, deck: 1, start: 2, dur: 60 }]
  const w = await openWindow([makeShow('a', rig, cue, [], { bpm: 128 }), makeShow('brez', rig, cue, [], { bpm: undefined }), makeShow('free', rig, cue, [], { linkTempo: false }), makeShow('c', rig, cue, [], { bpm: 128 })])
  const id = w.comp.tempocontroller.tempo.id, url = `http://127.0.0.1:${arena.port}/api/v1/parameter/by-id/${id}`
  const tempo = async () => (await (await fetch(url)).json() as any).value
  const byHand = (value: number) => fetch(url, { method: 'PUT', body: JSON.stringify({ value }) })
  for (const [name, n] of [['timelinom brez BPM', 1], ['timelinom FREE', 2]] as [string, number][]) await scenario(`tempo/operater spremeni tempo med ${name}: naslednja pesem ga poslje takoj`, async () => {
    const times: number[] = []
    for (let i = 0; i < 4; i++) {
      w.go(0); if (await until(async () => await tempo() === 128, 4000) < 0) return { ok: false, detail: 'prva pesem ni poslala tempa' }
      w.go(n); await sleep(300 + i * 370); await byHand(90); await sleep(700)
      if (await tempo() !== 90) return { ok: false, detail: `operaterjev tempo ni obveljal: ${await tempo()}` }
      w.go(3); times.push(await until(async () => await tempo() === 128, 4000, 0, 20))
    }
    return { ok: times.every(t => t >= 0 && t < 200), detail: `poslan po ${times.join(', ')} ms` }
  })
  await scenario('tempo/pesem z BPM: operaterjeva sprememba v Areni gre nazaj', async () => {
    w.go(0); await sleep(1500); await byHand(90); const t = await until(async () => await tempo() === 128, 4000, 0, 20)
    return { ok: t >= 0, detail: `nazaj po ${t} ms` }
  })
  w.dispose(); await arena.stop(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
