// @real-time: pomocnik za LTC je svoj proces s svojo uro
// Vhodi zvocne kartice: seznam kanalov, kanal brez signala, kanal 64. Rig: ltc-rig.ts.
import { sleep, scenario, finish, until } from '../lib'
import { ltcRig } from '../ltc-rig'

async function main() {
  const { api, eng, tcs, settings, end } = await ltcRig()
  await scenario('ltc-card/vhod kartice: seznam vseh kanalov', async () => {
    const l = await api.ltcNativeInputs(); return { ok: l.length === 2 && l[0].channels === 4 && l[1].channels === 64, detail: JSON.stringify(l) }
  })
  await settings('-09:00:00:00'); api.ltcNativeStart('KARTICA', 2, 25, 400)
  await until(() => eng.transport.playing, 6000, 300)
  await scenario('ltc-card/kanal brez signala ne pozene nicesar', async () => {
    api.ltcNativeStop(); await sleep(900); const a = tcs.length; api.ltcNativeStart('KARTICA', 0, 25, 400); await sleep(1500)
    api.ltcNativeStop(); await sleep(2600)
    return { ok: tcs.length === a && !eng.transport.playing && !eng.nativeLtc.running, detail: `${tcs.length - a} slicic` }
  })
  await scenario('ltc-card/kartica s 64 vhodi: LTC na kanalu 64', async () => {
    const a = tcs.length; api.ltcNativeStart('VELIKA', 63, 25, 400); const t = await until(() => eng.transport.playing && tcs.length > a + 10, 5000)
    return { ok: t >= 0, detail: `po ${t} ms, ${tcs.at(-1)}` }
  })
  await end(); finish()
}
main().catch(e => { console.error(e); process.exit(1) })
