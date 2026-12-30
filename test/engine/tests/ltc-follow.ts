// @real-time: pomocnik za LTC je svoj proces s svojo uro
// Follow TC z offsetom vhoda, in kartica, ki se odklopi in vrne. Rig: ltc-rig.ts.
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as mock from '../mock-arena.cjs'
import { sleep, scenario, finish, until } from '../lib'
import { ltcRig } from '../ltc-rig'

async function main() {
  const { arena, api, eng, followed, errors, settings, end } = await ltcRig()
  await settings('-09:00:00:00'); api.ltcNativeStart('KARTICA', 2, 25, 400)
  await until(() => eng.transport.playing && arena.isPlaying(mock.clipId(1, 1, 1)), 6000, 300)
  await scenario('ltc-follow/Follow TC uposteva offset: -8 h izbere drugo pesem', async () => {
    await settings('-08:00:00:00', true)
    const t = await until(() => arena.isPlaying(mock.clipId(1, 2, 1)) && eng.transport.playing, 5000, 300)
    return { ok: t >= 0 && followed.join() === '1', detail: `izbran ${followed.join()}, clip v etru po ${t} ms` }
  })
  await scenario('ltc-follow/kartica odklopljena in spet priklopljena: LTC se vrne sam', async () => {
    const flag = path.join(os.homedir(), 'odklopljena'); errors.length = 0
    fs.writeFileSync(flag, '1'); const off = await until(() => !eng.transport.playing, 3000); await sleep(4500); const n = errors.length
    fs.unlinkSync(flag); const t = await until(() => eng.transport.playing && arena.isPlaying(mock.clipId(1, 2, 1)), 6000, 300)
    return { ok: off >= 0 && t >= 0 && n >= 1 && n <= 2, detail: `ustavljen po ${off} ms, sporocil ${n}, nazaj po ${t} ms` }
  })
  await end(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
