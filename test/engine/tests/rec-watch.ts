// @real-time @split: snemalnik caka na fs.watch, obvestila sistema pridejo v pravem casu
// REC ARENA: Arena posnetek lahko zakljuci sama (fiksno trajanje), caka na naslednji clip ali ga ne shrani (nastavitve njene
// plosce Recording). Lazni snemalnik pise datoteke tako kot Arena 7.24.1 (izmerjeno 28. 12. 2026): med snemanjem ftyp + wide +
// mdat z dolzino 0, kazalo moov sele ob koncu; brez slik ostane 36 B in po Stop datoteke ni vec.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ArenaRecorder, movFinished, type RecordWatch } from '@tree/main/recorder'
import { scenario, finish, sleep } from '../lib'

const DIR = path.join(os.homedir(), 'Documents', 'Resolume Arena', 'Recorded')
const atom = (type: string, size: number, body = 0) => { const b = Buffer.alloc(8 + body); b.writeUInt32BE(size, 0); b.write(type, 4, 'latin1'); return b }
const HEAD = Buffer.concat([atom('ftyp', 20, 12), atom('wide', 8), atom('mdat', 0)])
const frames = (f: string, kb: number) => fs.appendFileSync(f, Buffer.alloc(kb * 1024, 7))
const end = (f: string) => { const fd = fs.openSync(f, 'r+'), n = fs.fstatSync(fd).size, len = Buffer.alloc(4); len.writeUInt32BE(n - 28, 0); fs.writeSync(fd, len, 0, 4, 28); fs.closeSync(fd); fs.appendFileSync(f, atom('moov', 108, 100)) }

async function main() {
  if (os.homedir() !== process.env.TEST_HOME) throw new Error('test ne tece v izoliranem HOME')
  fs.mkdirSync(DIR, { recursive: true })
  let n = 0, file = '', onStop = (_f: string) => {}
  const got: RecordWatch[] = []
  const osc = { send: (_a: string, v: number) => { if (v) { file = path.join(DIR, `take${++n}.mov`); fs.writeFileSync(file, HEAD) } else onStop(file) } }
  const rec = new ArenaRecorder(osc as any, w => got.push(w))
  const take = async (stop: (f: string) => void) => { got.length = 0; onStop = stop; const r = await rec.start(); if (!r.ok || r.file !== file) throw new Error('snemanje se ni zacelo: ' + JSON.stringify(r)) }
  const is = (want: RecordWatch[]) => ({ ok: JSON.stringify(got) === JSON.stringify(want), detail: JSON.stringify(got) })

  await scenario('rec-watch/obicajen posnetek ne sprozi nicesar, tudi ob koncu', async () => {
    await take(end); for (let i = 0; i < 7; i++) { await sleep(900); frames(file, 256) }
    rec.stop(); await sleep(2200); return is([])
  })
  await scenario('rec-watch/Arena konca sama po 2 s', async () => {
    await take(() => {}); await sleep(1000); frames(file, 256); await sleep(1000); end(file); await sleep(1300)
    const r = is([{ state: 'ended', seconds: 2 }]); rec.stop(); await sleep(1800)
    return { ok: r.ok && got.length === 1, detail: JSON.stringify(got) }
  })
  await scenario('rec-watch/caka na clip, clip pride, opozorilo ugasne', async () => {
    await take(end); await sleep(4000); const early = got.length; await sleep(2200); frames(file, 256); await sleep(1000)
    const r = is([{ state: 'waiting', on: true }, { state: 'waiting', on: false }]); rec.stop(); await sleep(1800)
    return { ok: r.ok && !early && got.length === 2, detail: r.detail }
  })
  await scenario('rec-watch/brez clipa: po Stop posnetka ni', async () => {
    await take(f => fs.unlinkSync(f)); await sleep(1500); rec.stop(); await sleep(1900); return is([{ state: 'lost' }])
  })
  await scenario('rec-watch/nov posnetek takoj za starim: stari ne javi nicesar', async () => {
    await take(f => fs.unlinkSync(f)); await sleep(300); rec.stop(); await take(end); frames(file, 256); await sleep(2200); rec.stop(); await sleep(1800); return is([])
  })
  await scenario('rec-watch/Stop, preden Arena ustvari datoteko: zacetek je preklican, Arena dobi Stop dvakrat', async () => {
    const sent: number[] = [], late = new ArenaRecorder({ send: (_a: string, v: number) => { sent.push(v) } } as any, w => got.push(w)); got.length = 0
    const p = late.start(); await sleep(20); late.stop(); const t0 = Date.now(), r = await p, ms = Date.now() - t0
    fs.writeFileSync(path.join(DIR, 'pozna.mov'), HEAD); await sleep(700); late.dispose()
    return { ok: !r.ok && r.cancelled === true && ms < 200 && sent.join() === '1,0,0' && !got.length, detail: `${JSON.stringify(r)}, ukazi ${sent}` }
  })
  await scenario('rec-watch/sistem ne javi nove datoteke: posnetek se vseeno zacne', async () => {
    const real = fs.watch; (fs as any).watch = () => ({ close() {} })
    try { await take(end); rec.stop(); await sleep(1700); return { ok: true, detail: path.basename(file) } } finally { (fs as any).watch = real }
  })
  await scenario('rec-watch/okvarjena ali prazna datoteka ni zakljucena', async () => {
    const f = path.join(DIR, 'x.mov'), out: boolean[] = []
    for (const b of [Buffer.alloc(0), Buffer.from('abc'), Buffer.alloc(40), HEAD, Buffer.concat([atom('ftyp', 20, 12), atom('mdat', 4_000_000)])]) { fs.writeFileSync(f, b); out.push(await movFinished(f)) }
    fs.writeFileSync(f, HEAD); end(f); out.push(await movFinished(f))
    return { ok: out.join() === 'false,false,false,false,false,true', detail: out.join() }
  })
  rec.dispose(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
