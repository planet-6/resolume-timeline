import { useRef } from 'react'
import { useDismiss } from './useEscape'

// The keys and gestures of the editor in one place (? or VIEW › Keyboard shortcuts): until now
// they were only in tooltips and the README. Opened by App; the VIEW menu asks for it with a
// window event, so the menu needs no handler passed down.

export const SHORTCUTS_EVENT = 'tl:shortcuts'

const GROUPS: { title: string; rows: [string, string][] }[] = [
  { title: 'Transport', rows: [
    ['Space', 'Play / Stop (SHOW mode while playing: twice to stop)'],
    ['Enter', 'GO: the next timeline (SHOW mode while playing: twice)'],
    ['Home', 'To the timeline start'],
    ['⌘L', 'Setlist: every entry of the evening, filter, reorder'],
    ['⌘.', 'UNLINK / RELINK: the emergency switch (SHOW mode or playing)'],
  ] },
  { title: 'Edit', rows: [
    ['⌘Z  ·  ⇧⌘Z', 'Undo · Redo (timeline and rundown)'],
    ['⌘C  ⌘X  ⌘V', 'Copy · Cut · Paste the selection (TEMPO open: its tempo changes too)'],
    ['⌘D', 'Repeat the selection right after itself, on the beat: a clip with all its automation, a lane alone'],
    ['⌘E', 'Split clips at the insert marker or the selection edges'],
    ['⌘A', 'Select all'],
    ['Delete', 'Delete the selection'],
    ['← →  ·  ⇧← →', 'Move the selection one grid step · extend it'],
    ['E', 'Next curve for the selected keyframes'],
    ['N', 'Snap to grid on / off'],
    ['F', 'Focus: only the selected layer open · all layers again'],
    ['Z  ·  X', 'Zoom to the selection (or the whole song; also double-click the ruler) · back to the previous zoom'],
    ['+  ·  -', 'Zoom in · out around the playhead'],
    ['⌥1  ⌥2  ⌥3  ·  ⌥0', 'Clips · Automation · Inspector panel · close the panel'],
    ['H  ·  ⌥H', 'Row height Auto / Fixed (toolbar) · Compact / Normal density'],
    ['⌘+  ·  ⌘-  ·  ⌘0', 'UI size bigger · smaller · Auto (the app window; a browser uses its own zoom)'],
    ['A  ·  hold A', 'Automation mode (toolbar): the layer\'s automation curve over its clips · peek while held'],
    ['U  ·  ⇧U', 'Open the lanes that have keyframes · close all lanes'],
    ['⌘S', 'Save the showfile'],
  ] },
  { title: 'Mouse', rows: [
    ['Double-click a lane', 'Add a keyframe'],
    ['Double-click a layer name', 'Fold or unfold the layer row'],
    ['Drop an audio file', 'Becomes the timeline\'s audio'],
    ['Click a keyframe · a line', 'Delete it · add one'],
    ['⌥-drag a segment', 'Bend the curve'],
    ['⌥-drag clips or keys', 'Copy them'],
    ['⌘ while dragging', 'No snap'],
    ['Middle-drag', 'Pan the view: time and lanes'],
    ['Wheel  ·  ⇧ / ⌘ wheel', 'Scroll lanes · time · zoom'],
    ['Right-click', 'Keyframe, marker, ruler and clip menus'],
  ] },
]

export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(true, ref, onClose)
  return (
    <div className="modal-overlay">
      <div className="modal keys-sheet" ref={ref} role="dialog" aria-label="Keyboard shortcuts">
        <div className="modal-header">
          <span className="modal-title">Keyboard shortcuts</span>
          <button className="btn ghost modal-close" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </div>
        <div className="keys-body">
          {GROUPS.map(g => (
            <section key={g.title}>
              <h3>{g.title}</h3>
              {g.rows.map(([k, what]) => <div key={k} className="keys-row"><kbd>{k}</kbd><span>{what}</span></div>)}
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
