import { useRef } from 'react'

// Navpičen delilnik med paneloma (F6): vlečenje sporoča premik v px od začetka (dx), dvojni klik
// vrne privzeto širino. Kazalec se med vlečenjem ujame, zato tudi hiter premik ne uide.
// onDrag dobi premik od začetka vlečenja (ne od prejšnjega dogodka), zato rob ob omejitvi širine ne
// uide kazalcu; start = prvi premik (klicatelj si zapomni začetno širino)
export function Splitter({ onDrag, onReset, title }: { onDrag: (dx: number, start: boolean) => void; onReset?: () => void; title?: string }) {
  const start = useRef<{ x: number; last: number; first: boolean } | null>(null)
  return (
    <div className="splitter" role="separator" aria-orientation="vertical" title={title ?? 'Drag to resize · double-click: default width'}
      onPointerDown={e => {
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
        start.current = { x: e.clientX, last: 0, first: true }
      }}
      onPointerMove={e => {
        const s = start.current
        if (!s) return
        const dx = e.clientX - s.x
        if (dx === s.last) return
        onDrag(dx, s.first)
        s.first = false
        s.last = dx
      }}
      onPointerUp={e => { start.current = null; if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId) }}
      onPointerCancel={() => { start.current = null }}
      onDoubleClick={onReset} />
  )
}
