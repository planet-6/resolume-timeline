#!/usr/bin/env node
// Preskusi enginea proti lazni Areni (test/engine/mock-arena.cjs). Brez prave Arene, vrata 7000 / 8080 se ne uporabljajo.
//
//   npm run test:engine                       vsi preskusi, 4 datoteke hkrati
//   npm run test:engine -- --jobs 1           datoteka za datoteko (kadar meritve casov motijo drugi programi)
//   npm run test:engine -- mid-clip           samo datoteke (tests/*.ts) ali scenariji, katerih ime ustreza (regex, brez razlike velikosti)
//   npm run test:engine -- --src /pot/do/src  isti preskusi proti drugi kopiji kode (src/ z main, renderer, shared), npr. za primerjavo
//                                             stare in nove kode:  git archive HEAD src | tar -x -C "$TMPDIR/stara"
//   --verbose                                 izpis engina in lazne Arene (privzeto samo vrstice rezultatov)
//   --keep                                    obdrzi zacasno mapo (zgrajeni paketi, HOME)
//
// Kako deluje: esbuild zgradi vsako datoteko iz tests/ skupaj z PRAVIM EngineHost in delom okna (syncLayers, izrezan iz
// renderer/src/App.tsx, resolver). Vsaka datoteka tece v svojem procesu z izoliranim HOME (seja in showfile prave aplikacije
// se ne dotakneta) in z lazno Areno na nakljucnih prostih vratih, zato lahko tece vec datotek hkrati. Preskusi vecino casa
// samo cakajo (sleep), procesorja skoraj ne rabijo. Najdaljse datoteke gredo prve, da na koncu ne tece ena sama.
// Vsak scenarij izpise vrstico PASS / FAIL; izhodna koda je 1, ce je kakrsenkoli FAIL ali ce datoteka ni dokoncala.
// Preskusi, ki padejo na zdajsnji kodi, so v tem stanju PRICAKOVANI (popravek se pise); preskus se ne oslabi, da bi presel.
import * as esbuild from 'esbuild'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const args = process.argv.slice(2)
let src = path.join(repo, 'src'), filter = '', verbose = false, keep = false, jobs = 4
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--src') src = path.resolve(args[++i])
  else if (args[i] === '--verbose') verbose = true
  else if (args[i] === '--keep') keep = true
  else if (args[i] === '--jobs') jobs = Math.max(1, Math.floor(Number(args[++i])) || 1)
  else filter = args[i]
}
if (!fs.existsSync(path.join(src, 'renderer/src/App.tsx'))) { console.error(`--src ${src}: ni src/ z renderer/src/App.tsx`); process.exit(2) }

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'rt-engine-'))
// syncLayers in njegovi uvozi so v App.tsx, ne v modulu: izrezemo jih (kot okno, brez Reacta)
const app = fs.readFileSync(path.join(src, 'renderer/src/App.tsx'), 'utf8')
const cut = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); if (i < 0 || j < 0) throw Error('izrez iz App.tsx ne uspe: ' + a); return app.slice(i, j) }
const imports = app.split('\n').filter(l => /^import .* from '/.test(l) && /(resolume|show|clipLanes|decks|missing|theme|cues)'/.test(l) && !/components/.test(l)).join('\n')
const syncSrc = `${imports}\nconst LAYER_COLORS = TAG_COLORS\n${cut('function withTagColor', 'const FOLLOW_TC_KEY')}\n${cut('function syncLayers', '// Resolume reports fileinfo')}\nexport { syncLayers }`
const plugin = {
  name: 'engine-test',
  setup(b) {
    b.onResolve({ filter: /^@sync$/ }, () => ({ path: 'sync', namespace: 'v' }))
    b.onLoad({ filter: /.*/, namespace: 'v' }, () => ({ contents: syncSrc, loader: 'tsx', resolveDir: path.join(src, 'renderer/src') }))
    b.onResolve({ filter: /^@tree\// }, a => ({ path: path.join(src, a.path.slice(6)) + '.ts' }))
  },
}

const files = fs.readdirSync(path.join(here, 'tests')).filter(f => f.endsWith('.ts')).sort()
const re = filter ? new RegExp(filter, 'i') : null
const fileRe = filter ? new RegExp(filter.split('/')[0], 'i') : null    // 'skupina/del imena scenarija': datoteka je pred poševnico
let selected = fileRe ? files.filter(f => fileRe.test(f)) : files
const scenarioFilter = re && !selected.length   // filter ne ustreza nobeni datoteki: velja za imena scenarijev v vseh
if (scenarioFilter) selected = files

let fails = 0, total = 0, crashed = 0
const t0 = Date.now()
console.log(`engine tests, src: ${src}${filter ? `, filter: ${filter}` : ''}`)
// Trajanje pozna sele tek; za vrstni red zadosca velikost datoteke: vec scenarijev, dlje tece
const size = f => fs.statSync(path.join(here, 'tests', f)).size
const queue = [...selected].sort((a, b) => size(b) - size(a))
async function runFile(f) {
  const out = path.join(tmp, f.replace(/\.ts$/, '.cjs')), home = path.join(tmp, 'home-' + f.replace(/\.ts$/, ''))
  fs.mkdirSync(home, { recursive: true })
  await esbuild.build({
    entryPoints: [path.join(here, 'tests', f)], bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'error',
    loader: { '.css': 'empty' }, external: ['electron'], nodePaths: [path.join(repo, 'node_modules')], plugins: [plugin],
    logOverride: { 'require-resolve-not-external': 'silent' },
  })
  const tf = Date.now()
  const child = spawn(process.execPath, [out], {
    cwd: here, stdio: ['ignore', 'pipe', verbose ? 'inherit' : 'pipe'],
    env: { ...process.env, HOME: home, TEST_HOME: home, TEST_FILTER: scenarioFilter ? filter : '', NODE_PATH: path.join(repo, 'node_modules') },
  })
  let buf = '', done = false, stderr = ''
  child.stderr?.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000) })
  const line = l => {
    if (l.startsWith('@@RESULT\t')) {
      const [, st, name, detail] = l.split('\t'); total++; if (st !== 'PASS') fails++
      console.log(`${st === 'PASS' ? 'PASS' : 'FAIL'}  ${name}${detail ? '  - ' + detail : ''}`)
    } else if (l.startsWith('@@DONE')) done = true
    else if (verbose && l.trim()) console.log('   | ' + l)
  }
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1) } })
  const killer = setTimeout(() => child.kill('SIGKILL'), 300000)
  const code = await new Promise(ok => child.on('close', ok))
  clearTimeout(killer)
  if (buf) line(buf)
  if (!done) { crashed++; console.log(`CRASH ${f}: proces je koncal brez zakljucka (koda ${code})${stderr ? '\n' + stderr.split('\n').slice(-8).join('\n') : ''}`) }
  if (verbose) console.log(`   (${f}: ${((Date.now() - tf) / 1000).toFixed(0)} s)`)
}
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => { while (queue.length) await runFile(queue.shift()) }))
if (!keep) fs.rmSync(tmp, { recursive: true, force: true })
const s = ((Date.now() - t0) / 1000).toFixed(0)
console.log(`\n${total - fails} PASS, ${fails} FAIL${crashed ? `, ${crashed} CRASH` : ''} of ${total} scenarios, ${s} s`)
process.exit(fails || crashed ? 1 : 0)
