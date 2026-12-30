// Kartica za LTC v testih: lazen pomocnik (svoj proces) posilja pravi LTC 10:00:10:00 na kanalu 3 (velika kartica na 64),
// engine ga dekodira in poganja dva timelina, A (start TC 01:00) in B (02:00). Vsaka datoteka s testi ima svojo.
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as mock from './mock-arena.cjs'
import { openWindow } from './window'
import { makeShow } from './fixtures'

const HELPER = `#!${process.execPath}
const fs = require('fs'), a = process.argv, FPS = 25
if (a.includes('--list')) { console.log(JSON.stringify([{ uid: 'KARTICA', name: 'Kartica', channels: 4 }, { uid: 'VELIKA', name: 'Velika', channels: 64 }])); process.exit(0) }
if (fs.existsSync(process.env.HOME + '/odklopljena')) { process.stderr.write('{"error": "audio input not found"}\\n'); process.exit(1) }
const ch = Number(a[a.indexOf('--channel') + 1])
let rate = 48000, level = 1, t = 0, f = (10 * 3600 + 10) * FPS   // 10:00:10:00
const bitsOf = n => { const b = new Array(80).fill(0), put = (at, w, v) => { for (let i = 0; i < w; i++) b[at + i] = (v >> i) & 1 }
  const ff = n % FPS, s = Math.floor(n / FPS), ss = s % 60, mm = Math.floor(s / 60) % 60, hh = Math.floor(s / 3600)
  put(0, 4, ff % 10); put(8, 2, ff / 10 | 0); put(16, 4, ss % 10); put(24, 3, ss / 10 | 0); put(32, 4, mm % 10); put(40, 3, mm / 10 | 0); put(48, 4, hh % 10); put(56, 2, hh / 10 | 0)
  ;[0,0,1,1,1,1,1,1,1,1,1,1,1,1,0,1].forEach((x, i) => { b[64 + i] = x }); return b }
let half = 0, bits = bitsOf(f), pos = 0
const head = () => process.stderr.write(JSON.stringify({ rate, channels: 4 }) + '\\n')
const next = () => { if (half % 2 === 0 || bits[half >> 1]) level = -level; if (++half === 160) { half = 0; bits = bitsOf(++f) } }
head(); next()
const t0 = Date.now(); let sent = 0
setInterval(() => {
  if (fs.existsSync(process.env.HOME + '/odklopljena')) { process.stderr.write('{"error": "audio input not found (disconnected)"}\\n'); process.exit(1) }
  if (rate === 48000 && fs.existsSync(process.env.HOME + '/rate')) { rate = 44100; head() }
  const due = (Date.now() - t0) / 1000, n = Math.floor((due - sent) * rate); if (n < 1) return
  sent += n / rate
  const out = new Float32Array(n), per = rate / (FPS * 160)
  for (let i = 0; i < n; i++) { out[i] = ch === (a.includes('VELIKA') ? 63 : 2) ? level * .5 : 0; if (++pos >= per) { pos -= per; next() } }
  process.stdout.write(Buffer.from(out.buffer))
}, 10)
process.stdin.on('data', () => {}).on('end', () => process.exit(0))
`

const rundownOf = (rig: { host: string; oscPort: number; restPort: number; feedbackPort: number }) => {
  const song = (n: string, layer: number, offset: string) => makeShow(n, rig, [{ layer, slot: 1, deck: 1, start: 2, dur: 300 }], [], { clock: { source: 'ltc-a', offset, freewheelFrames: 5 } })
  const A = song('a', 1, '01:00:00:00'), B = song('b', 2, '02:00:00:00')
  return { A, B, rundown: [A, B].map((show, i) => ({ id: String(i), type: 'show', show, filePath: null, dirty: false, color: '', notes: '' })) }
}
/** Timelina brez enginea (cista logika). */
export const songs = () => rundownOf({ host: '127.0.0.1', oscPort: 0, restPort: 0, feedbackPort: 0 })

export async function ltcRig() {
  const arena = await mock.start({})
  const rig = { host: '127.0.0.1', oscPort: arena.oscPort, restPort: arena.port, feedbackPort: arena.port + 2 }
  const { A, B, rundown } = rundownOf(rig)
  process.chdir(os.homedir()); fs.mkdirSync('build/native', { recursive: true }); fs.writeFileSync(path.join('build', 'native', 'ltc-capture'), HELPER, { mode: 0o755 })
  const w = await openWindow([A, B]), { api, eng } = w
  const followed: string[] = [], tcs: string[] = [], errors: string[] = []
  eng.addSink((ch: string, p: any) => { if (ch === 'ltc:follow') { followed.push(p.id); w.active = Number(p.id) } if (ch === 'ltc:tc') tcs.push(p.tc); if (ch === 'ltc:native' && p.error) errors.push(p.error) })
  const settings = async (offset?: string, followTc = false) => { const rev = (await api.sessionGet())?.rev, r: any = await api.sessionSet({ rundown, activeId: String(w.active), showfile: { name: 't', path: null, autosave: false, settings: { resolume: { host: rig.host, oscPort: rig.oscPort, restPort: rig.restPort }, ltcA: { device: 'native:KARTICA', channel: 2, ...(offset ? { offset } : {}) }, ltcB: { channel: 0 }, audioOut: { left: 0, right: 1 }, deckReturn: true, followTc } } }, 'restore', rev); if (r && r.ok === false) throw new Error('seja ni sprejeta') }
  const end = async () => { api.ltcNativeStop(); w.dispose(); await arena.stop() }
  return { arena, w, api, eng, followed, tcs, errors, settings, end }
}
