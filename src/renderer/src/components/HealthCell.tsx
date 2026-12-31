import { RELINK_WAITS_TITLE } from '../ltcLock'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDismiss } from './useEscape'
import { useFrame } from '../frameStore'
import type { Alarm } from '../alarms'

// Celica Health v transportu SETUP (F2b): poravnana s stolpcem doka, pove število alarmov in
// opozoril (rdeča celica = alarm, oranžno besedilo = opozorilo ali MANUAL) in odpre okno s
// seznamom in dejanji, ki so bila prej v pasovih nad platnom (health bar, MANUAL, napaka vhoda
// LTC, obnovljena seja). Noben pas več ne potisne platna navzdol. SHOW ima vrstico zdravja (ShowHealth v show/ShowBand.tsx, F4a).

/** Opomba, ki ni alarm (obnovljena seja): pika na celici, dokler je ne vidiš v oknu. */
export interface HealthNote {
  key: string                  // isti ključ = ista opomba (videno se pomni po ključu)
  title: string
  detail: string
  onDismiss: () => void
}

/** Opozorilo izven alarms.ts (napaka vhoda LTC, autosave), z dejanjem Dismiss. */
export interface HealthExtra {
  key: string
  level: 'danger' | 'warn'
  title: string
  detail?: string
  hint?: string                // surovo besedilo napake: samo v namigu
  onDismiss?: () => void
}

interface Props {
  alarms: Alarm[]
  manual: { id: string; name: string }[]
  extras: HealthExtra[]
  notes: HealthNote[]
  ltcName: string              // "LTC A" / "LTC B": ime vhoda za alarm NO LTC
  fps: number
  onReenable: (ids?: string[]) => void
  onReconnect: () => void
  onRelink: () => void
  relinkWaits: boolean         // signala LTC ni: RELINK ni na voljo
  onDismissRecError: () => void
  /** Clipi, prestavljeni v Areni: cuei gredo za njimi. blocked: zakaj ta hip ne (predvajanje, SHOW). */
  moveClips?: { run: () => void; blocked: string | null }
}

// Alarmi, ki ustavijo show (rdeča celica); UNLINKED je stanje, ki ga je izbral operater (jantarno)
const DANGER = new Set(['rec-error', 'offline', 'no-ltc'])
const WARN = new Set(['rec-waiting', 'ltc-off', 'ltc-not-here', 'other-composition', 'missing-tracks', 'missing-clips', 'moved-clips', 'changed-clips', 'broken'])

/** "3 LAYERS NOT IN ARENA" -> "3 layers not in Arena" (seznam v oknu je v stavčni obliki). */
const sentence = (t: string) => (t.charAt(0) + t.slice(1).toLowerCase())
  .replace(/\barena\b/g, 'Arena').replace(/\bresolume\b/g, 'Resolume').replace(/\bltc\b/gi, 'LTC')

function useSince(on: boolean): number | null {
  const [since, setSince] = useState<number | null>(null)
  useEffect(() => { setSince(on ? Date.now() : null) }, [on])
  return since
}
const ago = (since: number, now: number) => {
  const s = Math.max(0, Math.floor((now - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

export function HealthCell({ alarms, manual, extras, notes, ltcName, fps, onReenable, onReconnect, onRelink, relinkWaits, onDismissRecError, moveClips }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, rootRef, close)
  // Okno je fiksno (transport na dotik se lahko drsi vstran in bi ga odrezal): mesto ob odprtju
  const [pos, setPos] = useState<{ top: number; right: number; width: number } | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      // Cela celica Health (z gumbom UNLINK): okno se poravna s stolpcem doka
      const cell = rootRef.current?.parentElement ?? rootRef.current
      const r = cell?.getBoundingClientRect()
      if (r) setPos({ top: r.bottom, right: Math.max(0, window.innerWidth - r.right), width: Math.max(360, r.width) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open])

  // Videne opombe: pika ugasne, ko je okno odprto ob opombi
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set())
  const unseen = notes.some(n => !seen.has(n.key))
  useEffect(() => {
    if (open && unseen) setSeen(prev => new Set([...prev, ...notes.map(n => n.key)]))
  }, [open, unseen, notes])

  const get = (id: string) => alarms.find(a => a.id === id)
  const unlinked = get('unlinked')
  const danger = alarms.filter(a => DANGER.has(a.id))
  const dangerExtras = extras.filter(e => e.level === 'danger')
  const warns = alarms.filter(a => WARN.has(a.id))
  const warnExtras = extras.filter(e => e.level === 'warn')
  const recording = get('recording'), recArmed = get('rec-armed')
  const offline = get('offline'), noLtc = get('no-ltc')
  const offSince = useSince(!!offline)
  const ltcSince = useSince(!!noLtc)
  const [now, setNow] = useState(Date.now())
  const ticking = open && (!!offline || !!noLtc)
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking])

  const nAlarms = danger.length + dangerExtras.length
  const nWarn = warns.length + warnExtras.length
  const nManual = manual.length
  // Besedilo celice: najhujše najprej, MANUAL posebej (operater ga je sam povzročil v Areni)
  const parts: string[] = []
  if (nAlarms) parts.push(`${nAlarms} ${nAlarms === 1 ? 'alarm' : 'alarms'}`)
  if (unlinked) parts.unshift('Unlinked')
  if (nManual) parts.push(`${nManual} manual`)
  if (nWarn) parts.push(`${nWarn} ${nWarn === 1 ? 'warning' : 'warnings'}`)
  const level = nAlarms ? 'danger' : unlinked ? 'unlinked' : nManual || nWarn ? 'warn' : recording ? 'rec' : 'ok'
  const status = parts.length ? parts.join(' · ')
    : recording ? 'Recording in Arena' : recArmed ? 'Arena rec armed' : 'All OK'
  const tip = parts.length || recording || recArmed
    ? [...alarms.map(a => `${a.title}: ${a.detail}`), ...extras.map(e => e.title)].join('\n')
    : 'Arena, timecode, clips and lanes: nothing to report'

  const icon = (kind: 'danger' | 'warn' | 'rec' | 'note' | 'unlinked', glyph: string) =>
    <span className={`hc-icon ${kind}`} aria-hidden>{glyph}</span>
  const row = (key: string, kind: 'danger' | 'warn' | 'rec' | 'note' | 'unlinked', glyph: string, title: React.ReactNode, sub?: React.ReactNode,
    actions?: React.ReactNode, hint?: string, stack?: boolean) => (
    <div key={key} className="hc-item" title={hint}>
      {icon(kind, glyph)}
      <div className="hc-text">
        <div className="hc-title">{title}</div>
        {sub && <div className="hc-sub">{sub}</div>}
        {/* Dolgo besedilo (opomba, napaka vhoda): gumbi pod njim, besedilo dobi vso širino */}
        {stack && actions && <div className="hc-actions stack">{actions}</div>}
      </div>
      {!stack && actions && <div className="hc-actions">{actions}</div>}
    </div>
  )
  const act = (label: string, run: () => void, title?: string, strong?: boolean, off?: boolean) => (
    <button className={`hc-btn${strong ? ' strong' : ''}`} tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={run} disabled={off} title={title}>{label}</button>
  )
  const relinkBtn = (title: string) => relinkWaits ? act('RELINK · no LTC', onRelink, RELINK_WAITS_TITLE, true, true) : act('RELINK', onRelink, title, true)

  const alarmRows = [
    ...(unlinked ? [row('unlinked', 'unlinked', 'U', 'Unlinked', unlinked.detail,
      relinkBtn('Put the timeline back on its clock: with timecode running it jumps to it and takes Arena over again'))] : []),
    ...danger.map(a => a.id === 'offline'
      ? row(a.id, 'danger', '!', 'Resolume offline', `${a.detail}${offSince ? ` · ${ago(offSince, now)}` : ''}`, act('Reconnect', onReconnect))
      : a.id === 'no-ltc'
        ? row(a.id, 'danger', '!', `${ltcName}: no signal`, `${a.detail}${ltcSince ? ` · ${ago(ltcSince, now)}` : ''}`)
        : row(a.id, 'danger', '!', 'Arena recording failed', a.detail, act('Dismiss', onDismissRecError))),
    ...dangerExtras.map(e => row(e.key, 'danger', '!', e.title, e.detail, e.onDismiss && act('Dismiss', e.onDismiss), e.hint, true)),
  ]
  const warnRows = [
    ...(nManual ? [
      row('manual', 'warn', 'M', `MANUAL · ${nManual} taken over in Arena`,
        'moved in Resolume: their automation is paused',
        nManual > 1 ? act('All back to timeline', () => onReenable(), 'Give every taken-over parameter back to the timeline (it follows the timecode again)', true) : undefined),
      ...manual.map(m => (
        <div key={`m-${m.id}`} className="hc-item sub" title={`${m.name}: you moved it in Resolume, so its automation is paused`}>
          <div className="hc-text"><div className="hc-title">{m.name}</div></div>
          <div className="hc-actions">{act('Back to timeline', () => onReenable([m.id]), 'Give it back to the timeline (it follows the timecode again)', nManual === 1)}</div>
        </div>
      )),
    ] : []),
    ...warns.map(a => {
      const n = /^\d+/.exec(a.title)?.[0]
      const move = a.id === 'moved-clips' ? moveClips : undefined
      return row(a.id, 'warn', n && n.length < 3 ? n : '!', sentence(a.title), move?.blocked ? `${a.detail} · ${move.blocked}` : a.detail,
        a.id === 'ltc-off' ? relinkBtn('Follow timecode again: the timeline jumps to it')
          : move && !move.blocked ? act('Move cues…', () => { setOpen(false); move.run() }, 'Move the cues and their automation to where the clips are now', true) : undefined, undefined, true)
    }),
    ...warnExtras.map(e => row(e.key, 'warn', '!', e.title, e.detail, e.onDismiss && act('Dismiss', e.onDismiss), e.hint, true)),
  ]
  const statusRows = [
    ...(recording ? [row('recording', 'rec', '●', 'Recording in Arena', <><RecLength fps={fps} />{recording.detail ? ` · ${recording.detail}` : ''}</>)] : []),
    ...(recArmed ? [row('rec-armed', 'rec', '●', 'Arena recording armed', recArmed.detail)] : []),
  ]
  const noteRows = notes.map(n => row(n.key, 'note', 'i', n.title, n.detail, <>
    {act('Dismiss', n.onDismiss)}
  </>, undefined, true))

  return (
    <div ref={rootRef} className={`hc ${level}`}>
      <button className="hc-main" tabIndex={-1} onMouseDown={e => e.preventDefault()}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)} title={tip}>
        <span className="tr-label hc-label">HEALTH <span className="hc-caret">{open ? '▴' : '▾'}</span>
          {unseen && <span className="hc-note-dot" title="A note you haven't seen" />}</span>
        <span className="hc-status"><span className="hc-dot" />{status}</span>
      </button>
      {open && pos && (
        <div className="hc-pop" role="dialog" aria-label="Health" style={{ top: pos.top, right: pos.right, width: pos.width }}>
          {alarmRows.length > 0 && <div className="hc-head">Alarms · {alarmRows.length}</div>}
          {alarmRows}
          {warnRows.length > 0 && <div className="hc-head">Warnings · {nWarn + (nManual ? 1 : 0)}</div>}
          {warnRows}
          {statusRows.length > 0 && <div className="hc-head">Arena recording</div>}
          {statusRows}
          {noteRows.length > 0 && <div className="hc-head">Notes</div>}
          {noteRows}
          {!alarmRows.length && !warnRows.length && !statusRows.length && !noteRows.length && (
            <div className="hc-empty">Nothing to report: every clip, layer and lane has its target in Arena.</div>
          )}
        </div>
      )}
    </div>
  )
}

function RecLength({ fps }: { fps: number }) {
  const frame = useFrame()
  return <span className="mono">{ago(Date.now() - frame / fps * 1000, Date.now())}</span>
}
