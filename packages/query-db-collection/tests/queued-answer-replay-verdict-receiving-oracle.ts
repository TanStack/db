import fc from 'fast-check'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'

/**
 * Atomic window publication assigns a live failure to the move that owns
 * it. A failed replay on one alias leaves the previous publication in place.
 * A new demand on its sibling can fail outside its own replay, or join an
 * unfinished replay that still owes a verdict. This receiving history runs
 * both paths through Query DB and distinguishes the two provider errors.
 */
export const replayVerdictLaw = {
  statement:
    'A paused active window receives its own demand failure after the work it joined settles.',
  authority:
    'Live-query ARCHITECTURE.md law 9, Atomic window publication, and finite answer progress during replay.',
  limits:
    'Two inline includes with independent Query keys on one reloadable source, one held root write and one fresh demand.',
}

export const replayVerdictCases = ['completed', 'held'] as const
export type ReplayVerdictHistory = {
  priorSibling: (typeof replayVerdictCases)[number]
  firstFailure: 'left' | 'right'
  shift: number
  rank: number
}

export const replayVerdictState = (
  priorSibling: ReplayVerdictHistory['priorSibling'],
) =>
  `a new demand fails after a retained replay failure with a ${priorSibling} sibling replay`

const replayVerdictDirections = ['left', 'right'] as const
const directedReplayVerdictState = (
  history: Pick<ReplayVerdictHistory, 'priorSibling' | 'firstFailure'>,
) =>
  `${replayVerdictState(history.priorSibling)} (${history.firstFailure} fails first)`
const replayVerdictCells = replayVerdictCases.flatMap((priorSibling) =>
  replayVerdictDirections.map((firstFailure) => ({
    priorSibling,
    firstFailure,
  })),
)

export const replayVerdictHistories = {
  arbitrary: fc.record({
    priorSibling: fc.constantFrom(...replayVerdictCases),
    firstFailure: fc.constantFrom(...replayVerdictDirections),
    shift: fc.integer({ min: 0, max: 20 }),
    rank: fc.integer({ min: 1, max: 20 }),
  }),
  fixedSeeds: [20261124],
  runs: 8,
  states: [
    ...replayVerdictCases.map(replayVerdictState),
    ...replayVerdictCells.map(directedReplayVerdictState),
  ],
  // Alias order is a receiving-path dimension: the failed and fresh aliases
  // exchange roles. Both hosts construct every cell with random keys/ranks.
  constructed: replayVerdictCells.map(({ priorSibling, firstFailure }) => ({
    name:
      firstFailure === 'left'
        ? replayVerdictState(priorSibling)
        : `${replayVerdictState(priorSibling)} (right fails first)`,
    enters: [
      replayVerdictState(priorSibling),
      directedReplayVerdictState({ priorSibling, firstFailure }),
    ],
    build: (base: ReplayVerdictHistory): ReplayVerdictHistory => ({
      ...base,
      priorSibling,
      firstFailure,
    }),
  })),
}

export type ReceiptVerdict =
  'pending' | 'fulfilled' | 'prior error' | 'fresh error' | 'other error'
export type ObservationCut = {
  graph: ReceiptVerdict | 'missing'
  window: ReceiptVerdict
  windowLimit: number | undefined
  rows: Array<{ id: number; rank: number }>
}

// The earlier unordered replay fails before this graph receipt exists. The
// active window owns a held root write, then joins the fresh demand and graph
// receipt when new input pauses that graph. A replay already in flight
// decides its own receipt after its remaining work. Both histories then owe
// the fresh error. Only the accepted earlier write can become visible.
export function modelReplayVerdict(history: ReplayVerdictHistory) {
  return {
    during: history.priorSibling === 'held' ? 'pending' : 'fresh error',
    after: 'fresh error',
    initial: [{ id: history.shift + 1, rank: history.rank }],
    applied: [{ id: history.shift + 1, rank: history.rank + 1 }],
  } as const
}

export function reachedReplayVerdict(
  history: ReplayVerdictHistory,
  trace: ReadonlyArray<Observation>,
) {
  const cut = trace.find(
    ({ checkpoint }) => checkpoint === 'demand enters paused graph',
  )?.value as
    | {
        priorFailed: boolean
        failedAlias: 'left' | 'right' | undefined
        siblingHeld: boolean
        siblingAcquired: boolean
        siblingReplayVerdict: ReceiptVerdict | 'missing'
        distinctAliases: boolean
        liveDemand: boolean
        paused: boolean
        acceptedRootHeld: boolean
        windowPending: boolean
      }
    | undefined
  return cut?.priorFailed &&
    cut.failedAlias === history.firstFailure &&
    cut.siblingHeld === (history.priorSibling === 'held') &&
    cut.siblingAcquired &&
    cut.siblingReplayVerdict ===
      (history.priorSibling === 'held' ? 'pending' : 'fulfilled') &&
    cut.distinctAliases &&
    cut.liveDemand &&
    cut.paused &&
    cut.acceptedRootHeld &&
    cut.windowPending
    ? [
        replayVerdictState(history.priorSibling),
        directedReplayVerdictState(history),
      ]
    : []
}

export function checkReplayVerdict(
  history: ReplayVerdictHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelReplayVerdict>,
): Verdict {
  const broken = (checkpoint: string, difference: string): Verdict => ({
    kind: 'violation',
    checkpoint,
    difference,
    law: 'active window demand failure',
  })
  if (reachedReplayVerdict(history, trace).length === 0)
    return broken(
      'demand enters paused graph',
      'The history did not establish its pause, replay and ownership premises.',
    )

  // The failed demand never joins the public rows. The earlier accepted root
  // write can publish only after release, even while the newer move rejects.
  // Every subscriber callback reads one of those permitted complete states.
  let sawApplied = false
  const freshId = history.shift + 2
  for (const { checkpoint, value } of trace) {
    if (checkpoint !== 'root publication') continue
    const cut = value as {
      beforeRootRelease: boolean
      rows: ObservationCut['rows']
      changeKeys: Array<string | number>
    }
    const prior = JSON.stringify(cut.rows) === JSON.stringify(expected.initial)
    const applied =
      JSON.stringify(cut.rows) === JSON.stringify(expected.applied)
    if (
      cut.changeKeys.includes(freshId) ||
      (cut.beforeRootRelease ? !prior : !applied && (!prior || sawApplied))
    )
      return broken(
        checkpoint,
        `A subscriber read an unauthorized snapshot ${JSON.stringify(cut)}.`,
      )
    sawApplied ||= applied
  }
  if (!sawApplied)
    return broken(
      'root publication',
      'The accepted root write never notified a subscriber.',
    )

  for (const [checkpoint, graph, window, rows] of [
    [
      'before applying the accepted root',
      expected.during,
      'pending',
      expected.initial,
    ],
    [
      'after applying the accepted root',
      expected.during,
      expected.during,
      expected.applied,
    ],
    [
      'after all provider verdicts',
      expected.after,
      expected.after,
      expected.applied,
    ],
  ] as const) {
    const actual = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as ObservationCut | undefined
    if (
      actual?.graph !== graph ||
      actual.window !== window ||
      actual.windowLimit !== 2 ||
      JSON.stringify(actual.rows) !== JSON.stringify(rows)
    )
      return broken(
        checkpoint,
        `Expected graph ${graph}, window ${window}, and the prior window over ${JSON.stringify(rows)}. Observed ${JSON.stringify(actual)}.`,
      )
  }
  return { kind: 'pass' }
}
