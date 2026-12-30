// Datoteke: poskodovan showfile pove, kaj je narobe (prej je tiho izgubil vse pesmi), neveljaven timeline se ne uvozi,
// seja, ki se ne zapise, se javi, neberljiva seja pa ostane kot kopija.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { readShowfile, readShowJson, appDataDir, EngineHost } from '@tree/main/engine-host'
import { fillEntries } from '@tree/shared/concert'
import { scenario, finish, sleep, until } from '../lib'
import { makeShow } from '../fixtures'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-files-'))
const put = (name: string, d: unknown) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof d === 'string' ? d : JSON.stringify(d)); return f }
const rig = { host: '127.0.0.1', oscPort: 1, restPort: 2, feedbackPort: 3 }
const song = (id: string) => ({ id, type: 'show', show: makeShow(id, rig, [], []), filePath: null, dirty: false, color: '#111111', notes: '' }) as any
const file = (entries: any[]) => ({ format: 'resolume-timeline-showfile', version: 1, name: 'f', savedAt: 1, autosave: true, activeId: 'a', entries })

async function main() {
  const good = [song('a'), song('b')]
  const bad = structuredClone(good); bad[1].show.markers = [{ id: 'm', time: 'BAD', name: 'm', color: '' }]; bad.push({ id: 'p', type: 'break' })
  const err = (r: any) => r.error ?? `odprto: ${JSON.stringify(r).slice(0, 80)}`
  for (const [name, f, want] of [
    ['poskodovana pesem', put('x.rtshow', file(bad)), /entry 2 \(".*"\) is damaged/], ['odrezana datoteka', put('y.rtshow', '{"format":'), /not valid JSON/],
    ['drug json', put('z.json', { a: 1 }), /not a showfile/], ['datoteke ni', path.join(dir, 'ni.rtshow'), /ENOENT/]] as [string, string, RegExp][])
    await scenario(`files/showfile: ${name} da sporocilo`, async () => { const e = err(readShowfile(f)); return { ok: want.test(e), detail: e } })
  await scenario('files/dober showfile in stari .concert.json se odpreta', async () => {
    const r = readShowfile(put('ok.rtshow', file(good))) as any, t = put('t.json', good[0].show)
    const c = readShowfile(put('old.concert.json', { version: 1, name: 'old', entries: [{ id: 'q', type: 'show', filePath: t }, { type: 'break' }] })) as any
    return { ok: r.data?.entries.length === 2 && !!r.path && c.data?.entries.length === 2 && c.path === null, detail: `${r.data?.entries.length} / ${c.data?.entries.length}` }
  })
  await scenario('files/timeline brez markerjev in premor brez dolzine dobita privzeto', async () => {
    const e = structuredClone(good); delete e[0].show.markers; e.push({ id: 'p', type: 'break' }, { id: 'q', type: 'break', duration: '45:00' })
    const r = readShowfile(put('m.rtshow', file(e))) as any, es = r.data?.entries ?? [], same = fillEntries(good) as any[]
    return { ok: Array.isArray(es[0]?.show.markers) && es[2]?.duration === '00:20:00:00' && es[2]?.notes === '' && es[3]?.duration === '00:45:00:00' && same.every((x, i) => x === good[i]), detail: err(r).slice(0, 60) }
  })
  await scenario('files/uvoz timelinea: showfile in smeti dobijo sporocilo', async () => {
    const r = [readShowJson(put('sf.json', file(good))), readShowJson(put('j.json', { a: 1 })), readShowJson(put('g.json', good[0].show))] as any[]
    return { ok: /use Open/.test(r[0].error) && /not a timeline/.test(r[1].error) && !!r[2].show, detail: r.map(x => x.error ?? 'uvozen').join(' | ') }
  })
  const sessionFile = path.join(appDataDir(), 'session.json')
  if (!process.env.TEST_HOME || !sessionFile.startsWith(process.env.TEST_HOME)) throw new Error('seja ni v testni mapi')
  await scenario('files/neberljiva seja ostane kot kopija', async () => {
    fs.writeFileSync(sessionFile, '{"savedAt":1,"rund')
    const h = new EngineHost(), copy = sessionFile.replace('.json', '.damaged.json')
    const ok = fs.existsSync(copy) && fs.readFileSync(copy, 'utf8').startsWith('{"savedAt":1')
    h.dispose(); fs.rmSync(sessionFile, { force: true })
    return { ok, detail: path.basename(copy) }
  })
  await scenario('files/seja, ki se ne zapise, se javi; ko gre spet, tudi', async () => {
    const h = new EngineHost(), got: any[] = []
    const off = h.addSink((ch: string, p: any) => { if (ch === 'session:written') got.push(p.error) })
    const data = (n: number) => ({ savedAt: n, rundown: good, activeId: 'a' }) as any
    fs.mkdirSync(sessionFile)   // na mestu datoteke je mapa: preimenovanje ne gre
    h.methods.sessionSet(data(1), 'test'); await until(() => got.length > 0, 5000)
    fs.rmdirSync(sessionFile)
    h.methods.sessionSet(data(2), 'test'); await until(() => got.length > 1, 5000); await sleep(50)
    off(); h.dispose()
    return { ok: got.length === 2 && !!got[0] && got[1] === null && fs.existsSync(sessionFile), detail: got.map(e => e ? e.slice(0, 40) : 'spet zapisana').join(' | ') }
  })
  fs.rmSync(dir, { recursive: true, force: true }); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
