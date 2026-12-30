// Id-ji iz showfila ali s tablice gredo v naslov zahtevka samo kot cela stevila (varnostni pregled 27. 12. 2026)
import http from 'http'
import { ResolumeRest } from '@tree/main/resolume-rest'
import { scenario, finish } from '../lib'

async function main() {
  const seen: string[] = []
  const srv = http.createServer((q, r) => { seen.push(`${q.method} ${q.url}`); r.setHeader('Content-Type', 'application/json'); r.end('{"id":5}') })
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok))
  const rest = new ResolumeRest('127.0.0.1', (srv.address() as any).port)
  await scenario('rest-ids/besedilo namesto id-ja ne pride do Arene', async () => {
    for (const bad of ['../../decks/2/select?', '1/../../x', '%2e%2e/x', -1, 1.5, NaN, null, undefined, {}] as any[]) {
      await Promise.all([rest.connectClipById(bad), rest.clipById(bad), rest.connectClip(bad, 1), rest.connectClip(1, bad), rest.selectDeck(bad),
        rest.getParamRange(bad), rest.resetParam(bad), rest.setParamById(bad, 1), rest.getThumbnail(1, bad), rest.getThumbnail(bad, 1)])
    }
    await rest.getJson('/composition/clips/by-id/../../decks/2'); await rest.readForWindow('/composition/clips/by-id/%2e%2e/x')
    return { ok: !seen.length, detail: seen.join(', ') || 'nobene zahteve' }
  })
  await scenario('rest-ids/pravi id-ji gredo kot prej', async () => {
    const r = [await rest.connectClipById(1797879315646), (await rest.clipById(5))?.id, await rest.connectClip(1, 2), await rest.selectDeck(1),
      await rest.setParamById(7, 1), await rest.resetParam(7), (await rest.getJson('/composition/layers/1/clips/2'))?.id, !!(await rest.getComposition())]
    const want = ['POST /api/v1/composition/clips/by-id/1797879315646/connect', 'GET /api/v1/composition/clips/by-id/5',
      'POST /api/v1/composition/layers/1/clips/2/connect', 'POST /api/v1/composition/decks/1/select', 'PUT /api/v1/parameter/by-id/7',
      'POST /api/v1/parameter/by-id/7/reset', 'GET /api/v1/composition/layers/1/clips/2', 'GET /api/v1/composition']
    const off = want.map((u, i) => seen[i] === u ? '' : `${seen[i]} namesto ${u}`).filter(Boolean)
    return { ok: r.every(Boolean) && seen.length === want.length && !off.length, detail: off.join('; ') || `${seen.length} zahtev na prave naslove` }
  })
  srv.close(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
