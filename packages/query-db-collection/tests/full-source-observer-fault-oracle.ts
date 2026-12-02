import { differs, pass, violation } from '../../db/tests/oracle-property.js'
import type { Observation } from '../../db/tests/oracle-property.js'
import type {
  FaultCut,
  ObserverFaultHistory,
} from './full-source-observer-fault.js'

/**
 * The full observer backs an already established dependent. If that
 * collaborator disappears, its next acquisition owes intentional rejection
 * before another acquisition can be established. Kyle Mathews (KyleAMathews,
 * 2026-12-01) also requires a development explanation of that contradiction.
 * The explanation identifies the lost Query observer and its dependent.
 * Production and hosts without a process binding may use a compact diagnostic.
 */
export const observerFaultLaw = {
  statement:
    'a missing full-source observer rejects before another acquisition',
  authority:
    'AGENTS.md, Fail-Fast Design; LoadSubsetFn; Kyle Mathews (KyleAMathews, 2026-12-01), full-source missing-observer diagnostic decision.',
  limits:
    'One controlled collaborator removal after a valid acquisition, in development, production, or a host without an ambient process binding. Wording and compact diagnostic format may vary.',
}
export const observerDiagnosticLaw =
  'the development diagnostic explains that a full-source dependent lost its Query observer'

const histories: Array<ObserverFaultHistory> = (
  ['present', 'missing'] as const
).flatMap((observer) =>
  (['development', 'production', 'absent'] as const).map((mode) => ({
    observer,
    mode,
  })),
)
const stateName = ({ observer, mode }: ObserverFaultHistory) =>
  'observer ' + observer + ', mode ' + mode
export const observerFaultHistories = {
  enumerated: histories,
  states: histories.map(stateName),
}

const observedCut = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    FaultCut | undefined

export function modelObserverFault({ observer, mode }: ObserverFaultHistory) {
  return {
    rejects: observer === 'missing',
    owesExplanation: observer === 'missing' && mode === 'development',
  }
}

export function reachedObserverFault(
  history: ObserverFaultHistory,
  trace: ReadonlyArray<Observation>,
) {
  const state = trace.find(
    ({ checkpoint }) => checkpoint === 'controlled observer state',
  )?.value as { removed: boolean } | undefined
  const first = observedCut(trace, 'healthy prior acquisition')
  const next = observedCut(trace, 'next acquisition')
  return first?.outcome === 'fulfilled' &&
    first.established === 1 &&
    state?.removed === (history.observer === 'missing') &&
    next?.mode === history.mode
    ? [stateName(history)]
    : []
}

// Judge the diagnostic's contents while permitting additional words,
// punctuation, and alternatives for describing a lost observer.
function explainsMissingObserver(message: string) {
  return (
    /full[- ]source/i.test(message) &&
    /dependent/i.test(message) &&
    /query\s+observer/i.test(message) &&
    /\b(lost|missing|without|disappeared|unavailable|no longer|no query observer)\b/i.test(
      message,
    )
  )
}

export function checkObserverFault(
  history: ObserverFaultHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelObserverFault(history),
) {
  const law = observerFaultLaw.statement
  if (!reachedObserverFault(history, trace).length)
    return violation(
      'controlled observer state',
      'the prior acquisition, observer state or host mode was absent',
      law,
    )
  const target = observedCut(trace, 'next acquisition')
  if (!expected.rejects)
    return (
      differs(
        'next acquisition',
        law,
        { outcome: target?.outcome, established: target?.established },
        { outcome: 'fulfilled', established: 1 },
      ) ?? pass
    )
  const admission = differs(
    'next acquisition',
    law,
    {
      rejects: target?.outcome === 'threw' || target?.outcome === 'rejected',
      error: target?.error,
      established: target?.established,
    },
    { rejects: true, error: 'application error', established: 0 },
  )
  if (admission) return admission
  if (
    expected.owesExplanation &&
    !explainsMissingObserver(target?.diagnostic ?? '')
  )
    return violation(
      'development diagnostic',
      'the diagnostic does not explain which observer the dependent lost',
      observerDiagnosticLaw,
    )
  return pass
}
