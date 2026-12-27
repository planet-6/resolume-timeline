import type { FollowPlanEntry } from '../followLayer'
import { ConfirmDialog } from './ConfirmDialog'

// Clipi, v Areni prestavljeni na drug layer: kaj gre za njimi, preden gre (followLayer.ts).

const SHOWN = 4
const list = (names: string[]) => names.length > SHOWN ? `${names.slice(0, SHOWN).join(', ')} +${names.length - SHOWN} more` : names.join(', ')
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const uniq = (a: string[]) => [...new Set(a)]

export function FollowDialog({ plan, blocked, onConfirm, onCancel }: { plan: FollowPlanEntry[]; blocked: string | null; onConfirm: () => void; onCancel: () => void }) {
  const all = <K extends 'covered' | 'acts' | 'twice' | 'stays' | 'locked'>(k: K) => uniq(plan.flatMap(p => p.r[k]))
  const locked = all('locked'), covered = plan.flatMap(p => p.r.covered.map(c => `${c} (${p.name})`)), stays = all('stays'), twice = all('twice'), acts = all('acts')
  const stop = locked.length > 0 || !!blocked
  // Isti clip v več timelinih: ena vrstica
  const clips = new Map<string, { name: string; from: string; to: string; cues: number; where: string[] }>()
  for (const p of plan) for (const m of p.r.moved) {
    const key = `${m.clipId}|${m.from}`
    const c = clips.get(key) ?? { name: m.name, from: m.from, to: m.to, cues: 0, where: [] }
    c.cues += m.cueIds.length
    if (!c.where.includes(p.name)) c.where.push(p.name)
    clips.set(key, c)
  }
  const cues = plan.reduce((n, p) => n + p.r.cues, 0), lanes = plan.reduce((n, p) => n + p.r.lanes, 0)
  return (
    <ConfirmDialog
      title="Clips moved in Arena"
      confirmLabel={stop ? 'OK' : `Move ${count(cues, 'cue', 'cues')}`}
      onConfirm={stop ? onCancel : onConfirm} onCancel={onCancel}
      message={<>
        <ul className="follow-list">
          {[...clips].map(([key, c]) => (
            <li key={key}><b>{c.name}</b>: {c.from} → {c.to}
              <div className="sub">{count(c.cues, 'cue', 'cues')} in {list(c.where)}</div></li>
          ))}
        </ul>
        {blocked ? <p>Not now: {blocked}.</p> : locked.length ? <p>Unlock first: <b>{list(locked)}</b>.</p> : <>
          <p>The cues go to the new place at the same times{lanes > 0 && <>, with {count(lanes, 'clip automation lane', 'clip automation lanes')}</>}.</p>
          {covered.length > 0 && <p><b>Trimmed or replaced there</b> (a layer plays one clip at a time): {list(covered)}.</p>}
          {acts.length > 0 && <p>The new layer's own automation acts on these clips too: {list(acts)}.</p>}
          {twice.length > 0 && <p><b>Check these lanes afterwards</b>, the clip already had cues on the new layer: {list(twice)}.</p>}
          {stays.length > 0 && <p><b>Layer automation stays</b> on the old layer: {list(stays)}. To have it on the new one: right-click the lane › Copy lane, right-click the layer › Paste lane.</p>}
          <p className="sub">⌘Z takes it back, except in a timeline you edit afterwards.</p>
        </>}
      </>}
    />
  )
}
