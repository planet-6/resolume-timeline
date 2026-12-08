import { useRef } from 'react'
import { useDismiss } from './useEscape'
import { MIDI_ACTIONS, bindingLabel, type MidiAction, type MidiMap, type MidiStatus } from '../midi'

// VIEW › MIDI controller: gumbi kontrolerja za UNLINK, GO in Play / Stop. "Learn" čaka na naslednji
// pritisk na kontrolerju. Dodelitve so nastavitev tega računalnika (midi.ts).
export function MidiSheet({ map, status, learning, onLearn, onClear, onClose }: {
  map: MidiMap; status: MidiStatus | null; learning: MidiAction | null
  onLearn: (a: MidiAction | null) => void; onClear: (a: MidiAction) => void; onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(true, ref, onClose)
  const inputs = status?.inputs ?? []
  return (
    <div className="modal-overlay">
      <div className="modal keys-sheet midi-sheet" ref={ref} role="dialog" aria-label="MIDI controller">
        <div className="modal-header">
          <span className="modal-title">MIDI controller</span>
          <button className="btn ghost modal-close" onClick={onClose} title="Close" aria-label="Close">✕</button>
        </div>
        <div className="keys-body">
          <p className="midi-note">
            Press <b>Learn</b>, then the button on your controller. Pick buttons Arena doesn't use: Arena gets the same
            MIDI. Works in this window, in SETUP and SHOW mode. Saved on this computer.
          </p>
          {MIDI_ACTIONS.map(a => {
            const b = map[a.id], on = learning === a.id
            return (
              <div key={a.id} className={`midi-row${on ? ' learning' : ''}`}>
                <div className="midi-what"><b>{a.label}</b><span>{a.detail}</span></div>
                <span className={`midi-bind mono${b ? '' : ' none'}`}>{on ? 'Press a button…' : b ? bindingLabel(b) : 'Not set'}</span>
                <button className={`btn-sm${on ? ' on' : ''}`} onClick={() => onLearn(on ? null : a.id)}>{on ? 'Cancel' : 'Learn'}</button>
                <button className="btn-sm" disabled={!b} onClick={() => onClear(a.id)} title="Remove this button">Clear</button>
              </div>
            )
          })}
          <div className="midi-status">
            {status?.error
              ? <span className="midi-err">{status.error}</span>
              : <span>{inputs.length ? `Inputs: ${inputs.join(', ')}` : 'No MIDI input connected'}</span>}
            {status?.last && <span className="mono">Last: {status.last}</span>}
          </div>
        </div>
      </div>
    </div>
  )
}
