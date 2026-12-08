import { useRef } from 'react'

/** Funkcije za props, ki ostanejo isti objekti, kličejo pa vedno zadnjo različico (F2). Z njimi
 *  React.memo panel ne riše znova samo zato, ker je App naredil novo puščično funkcijo ali ker se je
 *  useCallback obnovil zaradi stanja, ki ga panel ne prikazuje. undefined ostane undefined (panel z
 *  njim ve, da dejanja ni). Ne za funkcije, ki jih panel kliče med risanjem, da nekaj izračuna. */
export function useStableHandlers<T extends Record<string, ((...a: any[]) => any) | undefined>>(handlers: T): T {
  const latest = useRef(handlers)
  latest.current = handlers
  const wrappers = useRef<Record<string, (...a: any[]) => any>>({})
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(handlers)) {
    if (typeof handlers[k] !== 'function') { out[k] = undefined; continue }
    out[k] = wrappers.current[k] ??= (...a: any[]) => latest.current[k]?.(...a)
  }
  return out as T
}
