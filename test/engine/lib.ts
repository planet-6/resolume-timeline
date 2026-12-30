// Skupno za teste: izpis rezultatov scenarijev (run.mjs jih prebere) in majhni pomocniki.
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const only = process.env.TEST_FILTER ? new RegExp(process.env.TEST_FILTER, 'i') : null
/** Eden rezultat: vrstica "@@RESULT<TAB>PASS|FAIL<TAB>ime<TAB>podrobnost" */
function report(name: string, ok: boolean, detail = '') {
  process.stdout.write(`@@RESULT\t${ok ? 'PASS' : 'FAIL'}\t${name}\t${detail.replace(/\s+/g, ' ')}\n`)
}
/** Scenarij: napaka (izjema) je FAIL, ne podre celega testa. */
export async function scenario(name: string, fn: () => Promise<{ ok: boolean; detail?: string }>) {
  if (only && !only.test(name)) return
  try { const r = await fn(); report(name, r.ok, r.detail) }
  catch (e: any) { report(name, false, `izjema: ${e?.message ?? e}`) }
}
/** Pocaka, da pogoj velja neprekinjeno `stableMs`; najvec `maxMs`. Vrne cas do prvega izpolnjenja ali -1. */
export async function until(cond: () => boolean | Promise<boolean>, maxMs: number, stableMs = 0, pollMs = 40): Promise<number> {
  const t0 = Date.now(); let since = -1, first = -1
  while (Date.now() - t0 < maxMs) {
    if (await cond()) { if (since < 0) { since = Date.now(); first = since - t0 } if (Date.now() - since >= stableMs) return first } else since = -1
    await sleep(pollMs)
  }
  return -1
}
export function finish() { process.stdout.write('@@DONE\n'); setTimeout(() => process.exit(0), 300) }
