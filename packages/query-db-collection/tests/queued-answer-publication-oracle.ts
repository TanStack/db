import { isDeepStrictEqual } from 'node:util'
import { differs, pass, violation } from '../../db/tests/oracle-property.js'
import { terminalSourceInterruption } from './queued-answer-progress-history.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'
import type {
  ProgressHistory,
  WindowRow,
} from './queued-answer-progress-history.js'

/**
 * Architecture laws 6, 7, 9 and 14 apply to every callback, including histories
 * whose final comparison concerns a receipt or retirement. A later correct
 * snapshot cannot excuse an earlier private result. These rules use authored
 * relational results and external application/cleanup/restart actions, never
 * the builder's publication gates. A phase lists complete snapshots in their
 * permitted order; receivers may coalesce them, but cannot move backward.
 *
 * This judgment supplements the ordinary event-fold comparison. It covers the
 * terminal, root-receipt and cleanup/reload histories that need different cuts
 * from an uninterrupted replay. It does not infer callback or receipt counts.
 */
export const callbackPublicationLaw = 'complete graph publication'

type Rows = Array<WindowRow>
type RelationalResult = {
  prior: Rows
  replayReplacement: Rows
  final: Rows
  rootAfterAcceptedApplication: Rows
}
type CallbackPhase = { root: Array<Rows>; downstream: Array<Rows> }

// Cleanup may leave a receiver's prior snapshot until its empty state is
// observed. Restart begins a new sequence and admits only complete new rows.
// A terminal graph cannot resume; an older accepted root write can still apply
// after its persistence releases, while the retired downstream stays unchanged.
function callbackPhases(
  history: ProgressHistory,
  expected: RelationalResult,
): Record<string, CallbackPhase> | undefined {
  const { prior, replayReplacement, final, rootAfterAcceptedApplication } =
    expected
  const both = (rows: Array<Rows>): CallbackPhase => ({
    root: rows,
    downstream: rows,
  })
  const initial = both([prior])
  if (terminalSourceInterruption(history))
    return {
      initial,
      'terminal accepted output released': {
        root: [prior, rootAfterAcceptedApplication],
        downstream: [prior],
      },
    }
  if (history.rootReceipt) {
    if (history.rootReceipt === 'cancel root commit before acceptance')
      return { initial }
    if (
      history.rootReceipt ===
      'ignore an application rejection from the retired root'
    )
      return {
        initial,
        'live cleanup starts': both([prior, []]),
        'prior result restart starts': both([[], prior]),
        'replacement replay starts': initial,
        'replacement answers released': both([prior, replayReplacement, final]),
      }
    if (history.rootReceipt === 'cleanup from root publication')
      return {
        initial,
        'root application released': both([prior, replayReplacement, final]),
        'root publication cleanup starts': {
          root: [replayReplacement, final, []],
          downstream: [prior, []],
        },
      }
    // The second accepted write changes the replacement's rank. FIFO permits
    // seeing the first write or their coalesced result before the new window.
    const coalesced = replayReplacement.map((row) => ({
      ...row,
      rank: row.rank + 1,
    }))
    return {
      initial,
      'root application released': both([
        prior,
        replayReplacement,
        coalesced,
        final,
      ]),
    }
  }
  if (history.interruptPause === 'reload')
    return {
      initial,
      'answer-callback-returned': both([prior, final]),
    }
  if (
    history.interruptPause === 'cleanup' ||
    history.interruptPause === 'cleanup-unawaited' ||
    history.cleanupHeldOutput
  )
    return {
      initial,
      'live cleanup starts': both([prior, []]),
      'live restart starts': both([[], final]),
    }
  return undefined
}

export function checkLifecycleCallbacks(
  history: ProgressHistory,
  trace: ReadonlyArray<Observation>,
  expected: RelationalResult,
): Verdict {
  const phases = callbackPhases(history, expected)
  if (!phases) return pass
  const initial = trace.find(({ checkpoint }) => checkpoint === 'initial')
    ?.value as { live: Rows; downstream: Rows } | undefined
  if (!initial)
    return violation(
      'initial callback snapshot',
      'the initial callback boundary was not observed',
      'receiver premise',
    )
  const publicRows = (rows: Rows) => rows.map(({ id, rank }) => ({ id, rank }))
  const initialMismatch = differs(
    'initial callback snapshot',
    callbackPublicationLaw,
    [initial.live, initial.downstream],
    [expected.prior, publicRows(expected.prior)],
  )
  if (initialMismatch) return initialMismatch
  let phase: CallbackPhase | undefined
  let rootPosition = 0
  let downstreamPosition = 0
  let root: Rows | undefined
  let downstream: Rows | undefined
  for (const { checkpoint, value } of trace) {
    // Teardown unsubscribes the recorders. Its resource release is judged by
    // the lifecycle owner; callbacks before that boundary remain in scope.
    if (checkpoint === 'receiver cleanup starts') break
    const next = phases[checkpoint]
    if (next) {
      phase = next
      rootPosition = Math.max(
        0,
        next.root.findIndex((rows) => isDeepStrictEqual(rows, root)),
      )
      downstreamPosition = Math.max(
        0,
        next.downstream.findIndex((rows) =>
          isDeepStrictEqual(publicRows(rows), downstream),
        ),
      )
    }
    // Initial preload has its own owner. The ready initial snapshot starts
    // the replay/retirement history whose callback trace is judged here.
    if (!phase) continue
    if (checkpoint === 'live-callback' || checkpoint === 'facade-callback') {
      const actual = (value as { live: Rows }).live
      const position = phase.root.findIndex(
        (rows, index) =>
          index >= rootPosition && isDeepStrictEqual(rows, actual),
      )
      if (position < 0)
        return differs(
          checkpoint,
          callbackPublicationLaw,
          actual,
          phase.root.slice(rootPosition),
        )!
      rootPosition = position
      root = actual
    }
    if (checkpoint === 'downstream-callback') {
      const actual = (value as { downstream: Rows }).downstream
      const position = phase.downstream.findIndex(
        (rows, index) =>
          index >= downstreamPosition &&
          isDeepStrictEqual(publicRows(rows), actual),
      )
      if (position < 0)
        return differs(
          checkpoint,
          callbackPublicationLaw,
          actual,
          phase.downstream.slice(downstreamPosition).map(publicRows),
        )!
      downstreamPosition = position
      downstream = actual
    }
  }
  return pass
}

// Each corruption uses a real constructed trace and changes only one callback.
// The injected row is the model's private replacement while that branch still
// owes its prior publication. The final snapshots and receipt verdicts stay.
const heldCallbackCases: Array<{
  constructed: string
  checkpoint: string
  changeRank?: boolean
}> = [
  {
    constructed:
      'a source crash retires a paused graph before another provider answers',
    checkpoint: 'before terminal source failure',
  },
  {
    constructed:
      'a first source load failure retires a paused graph before another provider answers',
    checkpoint: 'before terminal source failure',
  },
  {
    constructed: 'apply two accepted root receipts',
    checkpoint: 'output-held',
  },
  {
    constructed: 'cancel root commit before acceptance',
    checkpoint: 'root application released',
  },
  {
    constructed: 'ignore an application rejection from the retired root',
    checkpoint: 'replacement before its replay',
  },
  {
    constructed: 'a waiting window rejects when cleanup retires paused work',
    checkpoint: 'retire-paused-run',
  },
  {
    constructed: 'a waiting window rejects when reload retires paused work',
    checkpoint: 'retire-paused-run',
  },
  {
    constructed: 'cleanup retires an unawaited graph turn at the host boundary',
    checkpoint: 'retire-paused-run',
  },
  {
    constructed:
      'cleanup rejects a waiting window with an accepted root receipt still held',
    checkpoint: 'output-held',
  },
  {
    constructed: 'apply two accepted root receipts',
    checkpoint: 'window-settled',
  },
  {
    constructed: 'cleanup from root publication',
    checkpoint: 'root publication cleanup starts',
    changeRank: true,
  },
]
const callbackReceivers = ['root', 'downstream'] as const

export function lifecycleCallbackCalibrations(
  model: (history: ProgressHistory) => RelationalResult,
) {
  return heldCallbackCases.flatMap(({ constructed, checkpoint, changeRank }) =>
    callbackReceivers.map((receiver) => ({
      name: `${constructed} at ${checkpoint}: unauthorized ${receiver} callback`,
      law: 'complete graph publication',
      history: { constructed },
      corrupt: (
        trace: ReadonlyArray<Observation>,
        history: ProgressHistory,
      ) => {
        const rows = model(history).replayReplacement.map((row) => ({
          ...row,
          rank: row.rank + Number(changeRank === true),
        }))
        return trace.flatMap((entry) =>
          entry.checkpoint === checkpoint
            ? [
                entry,
                {
                  checkpoint:
                    receiver === 'root'
                      ? 'live-callback'
                      : 'downstream-callback',
                  value:
                    receiver === 'root'
                      ? { live: rows, rawHasPivot: false }
                      : {
                          downstream: rows.map(({ id, rank }) => ({
                            id,
                            rank,
                          })),
                          rawHasPivot: false,
                        },
                },
              ]
            : [entry],
        )
      },
    })),
  )
}
