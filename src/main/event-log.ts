import fs from 'fs'
import path from 'path'

// Dnevnik dogodkov, ki jih je po showu treba razložiti (MANUAL, clip, ki ga ni bilo v etru, sprožitev,
// ki je Arena ni sprejela): engine-log.txt poleg seje. Piše asinhrono, napake tiho spregleda.
const MAX_BYTES = 1_000_000
let file: string | null = null
let queue: Promise<void> = Promise.resolve()

export function openEventLog(dir: string) {
  file = path.join(dir, 'engine-log.txt')
  queue = queue.then(() => fs.promises.mkdir(dir, { recursive: true })).then(() => {}, () => {})   // prvi zagon: mape še ni
}

export function logEvent(text: string) {
  console.log('[engine]', text)
  const to = file
  if (!to) return
  const d = new Date(), pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const line = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)} ${text}\n`
  queue = queue.then(async () => {
    try {
      const size = (await fs.promises.stat(to).catch(() => null))?.size ?? 0
      if (size > MAX_BYTES) await fs.promises.rename(to, to.replace(/\.txt$/, '.old.txt'))
      await fs.promises.appendFile(to, line)
    } catch { /* dnevnik nikoli ne sme ustaviti showa */ }
  })
}
