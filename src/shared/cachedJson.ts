// JSON seje s predpomnilnikom po objektih (F2, 7. 12. 2026). Seja gostega showa je 5 MB JSON;
// JSON.stringify ob vsakem zapisu (sekundo po urejanju) je ustavil tick enginea za 30-40 ms.
// Ker urejanje naredi nove objekte samo za spremenjene dele (in delte seje ohranijo nespremenjene),
// ima vsak nespremenjen objekt že svoje besedilo: znova se pretvori samo spremenjena lane.
//
// Besedilo se shrani samo za objekte srednje globine (steze, njihovi arrayi, lane in clipi):
// zgornje ravni (vnos, show) bi pri vsaki spremembi znova lepile megabajte, točke pa bi bile samo
// tisoči drobnih nizov. Zgornje ravni se zapišejo v en seznam kosov in zlepijo enkrat.
//
// Samo za podatke, ki se ne spreminjajo na mestu (seja, showfile). Rezultat je enak
// JSON.stringify (isti vrstni red ključev, undefined in funkcije izpuščeni).

const cache = new WeakMap<object, string>()
// Seja: 0 seja → 1 rundown → 2 vnos → 3 show → 4 tracks → 5 steza → 6 automations / clips → 7 lane
const CACHE_FROM = 5, CACHE_TO = 7

export function cachedStringify(v: unknown): string {
  const out: string[] = []
  if (!write(v, 0, out)) return 'null'
  return out.join('')
}

/** Zapiše vrednost v `out`; false = vrednosti ni v JSON (undefined, funkcija). */
function write(v: unknown, depth: number, out: string[]): boolean {
  if (v === null) { out.push('null'); return true }
  switch (typeof v) {
    case 'object': {
      const o = v as object
      if (typeof (o as { toJSON?: unknown }).toJSON === 'function') { out.push(JSON.stringify(o)); return true }
      if (depth >= CACHE_FROM && depth <= CACHE_TO) {
        let s = cache.get(o)
        if (s === undefined) {
          const own: string[] = []
          writeComposite(o, depth, own)
          s = own.join('')
          cache.set(o, s)
        }
        out.push(s)
        return true
      }
      writeComposite(o, depth, out)
      return true
    }
    case 'undefined': case 'function': case 'symbol': return false
    case 'number': out.push(Number.isFinite(v) ? String(v) : 'null'); return true
    default: out.push(JSON.stringify(v)); return true
  }
}

function writeComposite(o: object, depth: number, out: string[]) {
  if (Array.isArray(o)) {
    out.push('[')
    for (let i = 0; i < o.length; i++) {
      if (i) out.push(',')
      if (!write(o[i], depth + 1, out)) out.push('null')
    }
    out.push(']')
    return
  }
  out.push('{')
  let first = true
  for (const k of Object.keys(o)) {
    const at = out.length
    out.push(first ? '' : ',', JSON.stringify(k), ':')
    if (write((o as Record<string, unknown>)[k], depth + 1, out)) first = false
    else out.length = at   // ključ brez vrednosti v JSON se izpusti
  }
  out.push('}')
}
