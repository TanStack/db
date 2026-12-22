/**
 * This module states the oracle for lazy join demand across a source replay
 * (a reload or a truncate), checked on the live query's rows, publications,
 * health and the source's `loadSubset` requests. Its Node and Chromium
 * receivers own `src/query/live/subset-demand-controller.ts`,
 * `src/query/live/collection-subscriber.ts`,
 * `CollectionConfigBuilder.setWindow`, `src/collection/lifecycle.ts` and
 * `src/collection/health-tree.ts`.
 *
 * ```ts
 * const query = createLiveQueryCollection((q) => q.from({ parent: parents }).leftJoin({ child: children }, ({ parent, child }) => eq(parent.id, child.parentId)))
 * children.reload()                              // → once it succeeds, a parent update that changes no join key publishes the parent and starts no load
 *                                                // → after it fails, an unchanged parent update retries the key that never loaded
 *                                                // → once it succeeds, growth or a churn replacement loads only the uncovered keys
 * query.utils.setWindow({ offset: 0, limit: 2 }) // → waits for lazy demand that replay recovery started; settled or retired demand does not delay it
 * source.reload()                                // → health keeps the retired problem until the new run reports, then shows that run's failure
 * ```
 *
 * A successful replay covers the retained lazy demand. A later parent update
 * that changes no join key starts no acquisition (ARCHITECTURE laws 9/10/16).
 *
 * The broad source-health owner computes this premise from its demand model.
 * Its comparison below is also the Chromium receiving comparison. The bounded
 * receiving projection starts with parents 1 and key, fails key's first load
 * or leaves it pending before a failed-replay prefix, then successfully replays
 * both. Each parent update must publish its changed
 * tag before the zero-acquisition result earns credit. It derives rows from
 * those input keys and updates, not
 * from the controller's segments. Native Promise settlement and real compiled
 * Collection queries supply the receiving path; the adapter remains controlled.
 * This projection promises no provider transport or framework hook schedule.
 * An optional failed-replay prefix distinguishes a key that never loaded:
 * an unchanged parent update must retry it inside the still-held publication
 * barrier. The successful replay tail then covers it as in the original law.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass } from './oracle-config.js'
import type { Verdict } from './oracle-config.js'
import type { CoveredDemandTrace } from './source-health-covered-demand-driver.js'

export const coveredReplayPaths = [`truncate`, `reload`] as const
export const coveredQueryPaths = [`ordinary`, `windowed`, `deferred`] as const
export const coveredConstructionPaths = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
export type CoveredDemandHistory = {
  key: 2 | 3
  replay: (typeof coveredReplayPaths)[number]
  receiver: (typeof coveredQueryPaths)[number]
  construction: (typeof coveredConstructionPaths)[number]
  failure: `reject` | `throw`
  replayAttempts: 1 | 2
  updates: number
  updateFailedParent: boolean
  // Add a failed replay and an unchanged-demand retry before the original
  // replay attempts. Their successful tail must still establish coverage.
  retryFailedReplay?: boolean
  // With the retry prefix, leave the original acquisition pending until replay
  // aborts it. Otherwise `failure` selects its initial rejection or throw.
  pendingBeforeReplay?: boolean
  // These prefixes reach the same uncovered key through replacement demand.
  retryPreparation?: `contraction` | `churn`
  recoveryAction?: `parent-update` | `parent`
  recoveryPending?: { continuation: `held` | `settled` | `retired` }
  churnAction?: `growth` | `replay` | `parent-update`
  growthKey?: 1 | 4
}

// A window move owns pre-existing joined demand that its chosen rows need
// (ARCHITECTURE, Atomic window publication). The recovery callback adds the
// other key, then a synchronous load of4 challenges whether that earlier
// pending load still participates. Key2 gives descending [4,3]; key3 gives
// ascending [1,2]. Neither expectation reads controller state.
// Window fixtures retain the public window helpers when adding caller utils.
// The retired neighbor settles any new contraction replacement before moving;
// retirement removes the old load's obligation, not other required work.
export type RecoveryPendingHistory = CoveredDemandHistory & {
  recoveryAction: `parent`
  recoveryPending: NonNullable<CoveredDemandHistory[`recoveryPending`]>
}
export type RecoveryPendingCut = {
  status: string
  hasError: boolean
  rows: Array<number>
  window: { offset: number; limit: number } | undefined
  pendingKeys: Array<number>
  outcome: `pending` | `fulfilled` | `rejected`
  rowsAtFulfillment?: Array<number>
  windowAtFulfillment?: { offset: number; limit: number }
  publications: Array<Array<number>>
}
export type RecoveryPendingTrace = {
  callbacks: number
  entry: RecoveryPendingCut
  held: RecoveryPendingCut
  settled: RecoveryPendingCut
}
export function modelRecoveryPending(history: RecoveryPendingHistory) {
  const heldKey = history.key === 2 ? 3 : 2
  const continuation = history.recoveryPending.continuation
  const keys = [
    1,
    history.key,
    4,
    ...(continuation === `retired` ? [] : [heldKey]),
  ]
  const expected = keys
    .sort((a, b) => (history.key === 2 ? b - a : a - b))
    .slice(0, 2)
  const initialWindow = { offset: 0, limit: 1 }
  const requestedWindow = { offset: 0, limit: 2 }
  const pending = continuation === `held`
  return { heldKey, expected, initialWindow, requestedWindow, pending }
}
export function checkRecoveryPendingTrace(
  history: RecoveryPendingHistory,
  trace: RecoveryPendingTrace,
  expectedModel = modelRecoveryPending(history),
): Verdict {
  const { heldKey, expected, initialWindow, requestedWindow, pending } =
    expectedModel
  return (
    differs(
      `recovery pending premise`,
      `recovery callback count`,
      trace.callbacks,
      1,
    ) ??
    differs(
      `recovery pending premise`,
      `query status`,
      trace.entry.status,
      `ready`,
    ) ??
    differs(
      `recovery pending premise`,
      `request error`,
      trace.entry.hasError,
      false,
    ) ??
    differs(
      `recovery pending premise`,
      `settled window`,
      trace.entry.window,
      initialWindow,
    ) ??
    differs(
      `recovery pending premise`,
      `required load remains held`,
      trace.entry.pendingKeys.includes(heldKey),
      pending,
    ) ??
    differs(
      `recovery pending window`,
      `operation settlement`,
      trace.held.outcome,
      pending ? `pending` : `fulfilled`,
    ) ??
    differs(
      `recovery pending window`,
      `settled window`,
      trace.held.window,
      pending ? initialWindow : requestedWindow,
    ) ??
    (pending
      ? differs(
          `recovery pending window`,
          `private window publication`,
          trace.held.publications,
          [],
        )
      : undefined) ??
    differs(
      `recovery pending settlement`,
      `operation settlement`,
      trace.settled.outcome,
      `fulfilled`,
    ) ??
    differs(
      `recovery pending settlement`,
      `rows at fulfillment`,
      trace.settled.rowsAtFulfillment,
      expected,
    ) ??
    differs(
      `recovery pending settlement`,
      `window at fulfillment`,
      trace.settled.windowAtFulfillment,
      requestedWindow,
    ) ??
    differs(
      `recovery pending settlement`,
      `public rows`,
      trace.settled.rows,
      expected,
    ) ??
    pass
  )
}

export const recoveryPendingPaths = coveredReplayPaths.flatMap((replay) =>
  ([`windowed`, `deferred`] as const).flatMap((receiver) =>
    coveredConstructionPaths.flatMap((construction) =>
      ([`held`, `settled`, `retired`] as const).map((continuation) => ({
        replay,
        receiver,
        construction,
        recoveryPending: { continuation },
      })),
    ),
  ),
)
export const recoveryPendingName = (
  history: Pick<
    RecoveryPendingHistory,
    `replay` | `receiver` | `construction` | `recoveryPending`
  >,
) =>
  `${history.replay}:${history.receiver}:${history.construction}:${history.recoveryPending.continuation}`
export const recoveryPendingArbitrary: fc.Arbitrary<RecoveryPendingHistory> =
  fc.record({
    key: fc.constantFrom<2 | 3>(2, 3),
    replay: fc.constantFrom(...coveredReplayPaths),
    receiver: fc.constantFrom(`windowed` as const, `deferred` as const),
    construction: fc.constantFrom(...coveredConstructionPaths),
    failure: fc.constantFrom(`reject` as const, `throw` as const),
    replayAttempts: fc.constantFrom<1 | 2>(1, 2),
    updates: fc.integer({ min: 1, max: 3 }),
    updateFailedParent: fc.boolean(),
    recoveryAction: fc.constant(`parent` as const),
    recoveryPending: fc.record({
      continuation: fc.constantFrom(
        `held` as const,
        `settled` as const,
        `retired` as const,
      ),
    }),
  })

export function registerRecoveryPendingReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: CoveredDemandHistory) => Promise<CoveredDemandTrace>
}) {
  type History = {
    base: RecoveryPendingHistory
    preparations: Array<(typeof recoveryPendingPaths)[number]>
  }
  oracleProperty<History, Array<ReturnType<typeof modelRecoveryPending>>>({
    id: options.id,
    law: {
      statement: `A window move waits for required lazy demand started from replay recovery, including after a later growth; settled or retired demand does not delay it.`,
      authority: `ARCHITECTURE: Atomic window publication and ordered joined dependencies; the primary source-health demand model keeps each current load pending until settlement or abort.`,
      limits: `Controlled eager indexed parent and filtered LEFT-joined on-demand child; numeric keys1/2/3/4, ascending/descending order, limit1 growing to2, truncate/reload, four construction paths and immediate/deferred startup. No after-ready preload, provider or framework scheduling promise.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        base: recoveryPendingArbitrary,
        preparations: fc.subarray(recoveryPendingPaths),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: recoveryPendingPaths.map(
        (entry) => `recovery pending window:${recoveryPendingName(entry)}`,
      ),
      constructed: recoveryPendingPaths.map((entry) => ({
        name: recoveryPendingName(entry),
        enters: [`recovery pending window:${recoveryPendingName(entry)}`],
        build: (base: History): History => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some(
              (prior) =>
                recoveryPendingName(prior) === recoveryPendingName(entry),
            )
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: recoveryPendingPaths.map((entry) => ({
        name: recoveryPendingName(entry),
        history: {
          base: {
            ...entry,
            key: 2,
            failure: `reject`,
            replayAttempts: 2,
            updates: 1,
            updateFailedParent: false,
            recoveryAction: `parent`,
          },
          preparations: [],
        } satisfies History,
      })),
    },
    model: (history) =>
      [
        ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
        history.base,
      ].map(modelRecoveryPending),
    driver: async (history, observe) => {
      const reached = new Set<string>()
      for (const input of [
        ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
        history.base,
      ]) {
        const whole = await options.receive(input)
        if (!whole.recoveryPending)
          throw new Error(`Recovery receiver omitted the public window cuts`)
        observe(`recovery pending trace`, {
          history: input,
          trace: whole.recoveryPending,
          cleanupErrors: whole.cleanupErrors ?? [],
          nativeErrors: whole.nativeErrors ?? [],
        })
        // Entry records the call while the controlled acquisition is held;
        // wrong early settlement must still reach this state and fail the law.
        const state = `recovery pending window:${recoveryPendingName(input)}`
        if (
          !reached.has(state) &&
          whole.recoveryPending.callbacks === 1 &&
          whole.recoveryPending.entry.status === `ready`
        ) {
          reached.add(state)
          observe(
            `reach`,
            `recovery pending window:${recoveryPendingName(input)}`,
          )
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (entry) => entry.checkpoint === `recovery pending trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Recovery receiver omitted a fixture`)
      const diagnostics: Array<unknown> = []
      let first: Exclude<Verdict, { kind: `pass` }> | undefined
      for (const [index, entry] of entries.entries()) {
        const value = entry.value as {
          history: RecoveryPendingHistory
          trace: RecoveryPendingTrace
          cleanupErrors: Array<string>
          nativeErrors: Array<string>
        }
        const verdict = checkRecoveryPendingTrace(
          value.history,
          value.trace,
          expected[index],
        )
        if (verdict.kind !== `pass`) first ??= verdict
        if (value.cleanupErrors.length || value.nativeErrors.length)
          diagnostics.push(value)
      }
      if (first)
        return {
          ...first,
          values: {
            actual: { observation: first.values?.actual, diagnostics },
            expected: first.values?.expected,
          },
        }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Recovery pending receiving apparatus failed`, {
                cause,
              }),
          ),
        )
      return pass
    },
    calibrations: [
      {
        name: `held recovery demand fulfills the window early`,
        history: { fixed: `truncate:windowed:standalone:held` },
        law: `operation settlement`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `recovery pending trace`) return entry
            const value = entry.value as { trace: RecoveryPendingTrace }
            return {
              ...entry,
              value: {
                ...value,
                trace: {
                  ...value.trace,
                  held: { ...value.trace.held, outcome: `fulfilled` },
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}

export type FailedChurnHistory = Pick<
  CoveredDemandHistory,
  `key` | `replay` | `receiver` | `construction` | `failure` | `replayAttempts`
> & {
  churnAction: NonNullable<CoveredDemandHistory[`churnAction`]>
  growthKey: 1 | 4
}
export type DemandAcquisitionEvent = {
  kind: `load` | `unload` | `cleanup`
  token: number | null
  keys: Array<number>
}
export type FailedChurnTrace = {
  replacementRequests: Array<Array<number>>
  failed: CoveredDemandTrace[`failed`]
  covered: CoveredDemandTrace[`covered`]
  continued: CoveredDemandTrace[`covered`]
  continuationRequests: Array<Array<number>>
  // Every query acquisition and release through successful replay, before
  // the continuation. Tokens name adapter calls, not controller segments.
  replayEvents: Array<DemandAcquisitionEvent>
  cleanupErrors?: ReadonlyArray<string>
  nativeErrors?: ReadonlyArray<string>
}

// Atomic churn keeps key and adds its peer while retiring1. A successful
// replacement owns the complete union; no superseded acquisition remains.
// Growth then adds only growthKey. This is law10's input-only projection.
export function modelFailedChurn(history: FailedChurnHistory) {
  const peer = history.key === 2 ? 3 : 2
  const union = [history.key, peer].sort((a, b) => a - b)
  const finalKeys =
    history.churnAction === `growth`
      ? [...union, history.growthKey].sort((a, b) => a - b)
      : union
  const rows = (keys: Array<number>, update: boolean) =>
    keys
      .slice(0, history.receiver === `windowed` ? 2 : undefined)
      .map((key) => [key, key * 10, update && key === history.key ? 1 : 0])
  return {
    union,
    coveredRows: rows(union, false),
    continuedRows: rows(finalKeys, history.churnAction === `parent-update`),
  }
}

export function checkFailedChurnTrace(
  history: FailedChurnHistory,
  trace: FailedChurnTrace,
  expected = modelFailedChurn(history),
): Verdict {
  const premise =
    differs(
      `atomic churn`,
      `complete replacement request`,
      trace.replacementRequests,
      [expected.union],
    ) ??
    differs(
      `failed churn replacement`,
      `query status`,
      trace.failed.status,
      `ready`,
    ) ??
    differs(
      `failed churn replacement`,
      `request error`,
      trace.failed.hasError,
      true,
    ) ??
    differs(
      `failed churn replacement`,
      `pending adapter loads`,
      trace.failed.pending,
      0,
    ) ??
    differs(
      `successful churn replay`,
      `query status`,
      trace.covered.status,
      `ready`,
    ) ??
    differs(
      `successful churn replay`,
      `request error`,
      trace.covered.hasError,
      false,
    ) ??
    differs(
      `successful churn replay`,
      `pending adapter loads`,
      trace.covered.pending,
      0,
    ) ??
    differs(
      `successful churn replay`,
      `rows`,
      trace.covered.rows,
      expected.coveredRows,
    )
  if (premise) return premise
  const next =
    history.churnAction === `growth`
      ? checkDemandGrowthRequests(trace.continuationRequests, [
          history.growthKey,
        ])
      : history.churnAction === `replay`
        ? (differs(
            `replay after churn recovery`,
            `one current union acquisition`,
            trace.continuationRequests,
            [expected.union],
          ) ?? pass)
        : checkCoveredDemandRequests(trace.continuationRequests)
  if (next.kind !== `pass`) return next
  const leases = new Map<number, Array<number>>()
  for (const event of trace.replayEvents) {
    // Cleanup owns every acquisition of the ended sync run (ARCHITECTURE,
    // "Cleanup, restart, and detached waiters"). It gives no per-demand unload.
    // The adapter records that callback before the next run can acquire.
    if (event.kind === `cleanup`) {
      leases.clear()
      continue
    }
    if (event.token === null)
      throw new Error(`Churn acquisition recorder lost an adapter token`)
    if (event.kind === `load`) leases.set(event.token, event.keys)
    else leases.delete(event.token)
  }
  return (
    differs(
      `successful churn replay`,
      `superseded acquisition retires`,
      [...leases.values()],
      [expected.union],
    ) ??
    differs(
      `churn continuation`,
      `query status`,
      trace.continued.status,
      `ready`,
    ) ??
    differs(
      `churn continuation`,
      `request error`,
      trace.continued.hasError,
      false,
    ) ??
    differs(
      `churn continuation`,
      `pending adapter loads`,
      trace.continued.pending,
      0,
    ) ??
    differs(
      `churn continuation`,
      `rows`,
      trace.continued.rows,
      expected.continuedRows,
    ) ??
    pass
  )
}

// This is the no-growth projection of the primary demand model: the held set
// did not change and its latest loads succeeded, so the uncovered set is empty.
export function checkCoveredDemandRequests(
  requests: ReadonlyArray<unknown>,
): Verdict {
  return (
    differs(
      `covered demand is not requested again`,
      `unchanged covered demand`,
      requests.length,
      0,
    ) ?? pass
  )
}

// A key with no successful load remains uncovered after replay fails.
// Both the broad demand model and its receiving projection use this judgment.
export function checkFailedDemandRequests(
  requests: ReadonlyArray<ReadonlySet<number> | ReadonlyArray<number>>,
  required: ReadonlyArray<number>,
  checkpoint = `failed demand retries after parent update`,
): Verdict {
  return (
    differs(
      checkpoint,
      `retry requests for all failed held keys`,
      required.every((key) => requests.some((keys) => [...keys].includes(key))),
      true,
    ) ?? pass
  )
}

// A pure growth after established coverage acquires each new key once. The
// partition into requests is free; covered keys and duplicate keys are not.
export function checkDemandGrowthRequests(
  requests: ReadonlyArray<ReadonlySet<number> | ReadonlyArray<number>>,
  uncovered: ReadonlyArray<number>,
): Verdict {
  return (
    differs(
      `demand growth after replay`,
      `only uncovered demand is requested`,
      requests.flatMap((keys) => [...keys]).sort((a, b) => a - b),
      [...uncovered].sort((a, b) => a - b),
    ) ?? pass
  )
}

function modelCoveredDemand(history: CoveredDemandHistory) {
  const replacement = history.retryFailedReplay && history.retryPreparation
  const changed = replacement || history.updateFailedParent ? history.key : 1
  return {
    rows: (replacement ? [history.key] : [1, history.key]).map((key) => [
      key,
      key * 10,
      history.retryFailedReplay && key === changed ? 1 : 0,
    ]),
  }
}

type ReceivingPath = Pick<
  CoveredDemandHistory,
  `replay` | `receiver` | `construction`
>
const path = (history: ReceivingPath) =>
  `${history.replay}:${history.receiver}:${history.construction}`
const paths = coveredReplayPaths.flatMap((replay) =>
  coveredQueryPaths.flatMap((receiver) =>
    coveredConstructionPaths.map((construction) => ({
      replay,
      receiver,
      construction,
    })),
  ),
)
const coveragePath = (
  history: ReceivingPath &
    Pick<
      CoveredDemandHistory,
      `retryFailedReplay` | `pendingBeforeReplay` | `retryPreparation`
    >,
) =>
  `${history.retryFailedReplay ? (history.retryPreparation ? `${history.retryPreparation}-retry:` : history.pendingBeforeReplay ? `pending-retry:` : `failed-retry:`) : ``}${path(history)}`
const coveragePaths = paths.flatMap((entry) =>
  [
    {
      retryFailedReplay: false,
      pendingBeforeReplay: false,
      retryPreparation: undefined,
    },
    {
      retryFailedReplay: true,
      pendingBeforeReplay: false,
      retryPreparation: undefined,
    },
    {
      retryFailedReplay: true,
      pendingBeforeReplay: true,
      retryPreparation: undefined,
    },
    {
      retryFailedReplay: true,
      pendingBeforeReplay: false,
      retryPreparation: `contraction` as const,
    },
    {
      retryFailedReplay: true,
      pendingBeforeReplay: true,
      retryPreparation: `churn` as const,
    },
  ].map((prefix) => ({ ...entry, ...prefix })),
)
const stateOf = (
  history: ReceivingPath &
    Pick<
      CoveredDemandHistory,
      `retryFailedReplay` | `pendingBeforeReplay` | `retryPreparation`
    >,
) =>
  history.retryFailedReplay
    ? `${history.retryPreparation ?? (history.pendingBeforeReplay ? `pending acquisition` : `failed replay`)} retry:${path(history)}`
    : `replay coverage:${path(history)}`
const states = coveragePaths.map(stateOf)
const arbitrary: fc.Arbitrary<CoveredDemandHistory> = fc.record({
  key: fc.constantFrom<2 | 3>(2, 3),
  replay: fc.constantFrom(...coveredReplayPaths),
  receiver: fc.constantFrom(...coveredQueryPaths),
  construction: fc.constantFrom(...coveredConstructionPaths),
  failure: fc.constantFrom(`reject` as const, `throw` as const),
  replayAttempts: fc.constantFrom<1 | 2>(1, 2),
  updates: fc.integer({ min: 1, max: 3 }),
  updateFailedParent: fc.boolean(),
  retryFailedReplay: fc.boolean(),
  pendingBeforeReplay: fc.boolean(),
  retryPreparation: fc.option(
    fc.constantFrom(`contraction` as const, `churn` as const),
    { nil: undefined },
  ),
})

// A construction adds a fresh receiving fixture before the complete sampled
// history. It does not replace the base's replay, receiver or construction path.
type ReceivingHistory = {
  base: CoveredDemandHistory
  preparations: Array<(typeof coveragePaths)[number]>
}
const coveragePreparationArbitrary = fc.record({
  replay: fc.constantFrom(...coveredReplayPaths),
  receiver: fc.constantFrom(...coveredQueryPaths),
  construction: fc.constantFrom(...coveredConstructionPaths),
  retryFailedReplay: fc.boolean(),
  pendingBeforeReplay: fc.boolean(),
  retryPreparation: fc.option(
    fc.constantFrom(`contraction` as const, `churn` as const),
    { nil: undefined },
  ),
})
const receivingArbitrary: fc.Arbitrary<ReceivingHistory> = fc.record({
  base: arbitrary,
  // All prior preparation lists remain legal. Favor short lists as the path
  // domain grows; constructions, not incidental sampling, enforce every cell.
  preparations: fc.oneof(
    {
      weight: 20,
      arbitrary: fc.uniqueArray(coveragePreparationArbitrary, {
        selector: coveragePath,
        maxLength: 1,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.uniqueArray(coveragePreparationArbitrary, {
        selector: coveragePath,
        maxLength: coveragePaths.length,
      }),
    },
  ),
})
type ReceivingObservation = {
  history: CoveredDemandHistory
  trace: CoveredDemandTrace
}

export function checkCoveredDemandTrace(
  history: CoveredDemandHistory,
  trace: CoveredDemandTrace,
  expected = modelCoveredDemand(history),
): Verdict {
  const { rows } = expected
  const diagnostics = (verdict: Verdict): Verdict =>
    verdict.kind === `pass`
      ? verdict
      : {
          ...verdict,
          values: {
            actual: {
              observation: verdict.values?.actual,
              cleanupErrors: trace.cleanupErrors ?? [],
              nativeErrors: trace.nativeErrors ?? [],
            },
            expected: {
              observation: verdict.values?.expected,
              cleanupErrors: [],
              nativeErrors: [],
            },
          },
        }
  if (history.retryFailedReplay) {
    const retry = trace.failedReplayRetry
    if (!retry)
      throw new Error(`Covered-demand receiver omitted the failed-replay cut`)
    // Law 9 keeps the last complete snapshot private until authoritative
    // replay succeeds. The never-loaded child remains absent in that public
    // snapshot, even after the parent update starts its retry (law 10).
    const priorKeys =
      history.retryPreparation === `contraction`
        ? [history.key]
        : history.retryPreparation === `churn`
          ? [1, 2, 3].slice(0, history.receiver === `windowed` ? 2 : undefined)
          : [1, history.key]
    const priorRows = priorKeys.map((key) => [
      key,
      key === 1 ? key * 10 : null,
      0,
    ])
    const premise =
      differs(
        `failed replay prefix`,
        `pending original or replacement acquisition`,
        retry.start.pending > 0,
        !!(history.retryPreparation || history.pendingBeforeReplay),
      ) ??
      differs(`failed replay`, `query status`, retry.before.status, `ready`) ??
      differs(`failed replay`, `request error`, retry.before.hasError, true) ??
      (history.retryPreparation === `churn`
        ? undefined
        : differs(
            `failed replay`,
            `pending adapter loads`,
            retry.before.pending,
            0,
          )) ??
      differs(`failed replay`, `held public rows`, retry.before.rows, priorRows)
    if (premise) return diagnostics(premise)
    // Contraction is itself demand: the earlier change must start missing
    // coverage. A later unchanged update then keeps that pending acquisition.
    const required = checkFailedDemandRequests(
      history.retryPreparation === `churn`
        ? retry.before.requests
        : retry.after.requests,
      [history.key],
      history.retryPreparation === `churn`
        ? `failed demand retries after contraction`
        : `failed demand retries after parent update`,
    )
    if (required.kind !== `pass`) return diagnostics(required)
    if (history.retryPreparation === `churn`) {
      const pending = differs(
        `contraction retry`,
        `pending adapter load`,
        retry.before.pending > 0,
        true,
      )
      if (pending) return diagnostics(pending)
      const duplicate = checkCoveredDemandRequests(retry.after.requests)
      if (duplicate.kind !== `pass`) return diagnostics(duplicate)
    }
    const held =
      differs(
        `failed replay retry`,
        `query status`,
        retry.after.status,
        `ready`,
      ) ??
      differs(
        `failed replay retry`,
        `request error`,
        retry.after.hasError,
        true,
      ) ??
      differs(
        `failed replay retry`,
        `pending retry`,
        retry.after.pending > 0,
        true,
      ) ??
      differs(
        `failed replay retry`,
        `held public rows`,
        retry.after.rows,
        priorRows,
      )
    if (held) return diagnostics(held)
  }
  // Check the promised earlier cuts before crediting the covered-demand cut.
  // A failed setup or an error that never reached the query cannot prove it.
  const earlier =
    differs(
      `failed lazy demand`,
      `query status`,
      trace.failed.status,
      `ready`,
    ) ??
    differs(
      `failed lazy demand`,
      `request error cause`,
      trace.failed.originalCause,
      !(
        history.retryFailedReplay &&
        (history.retryPreparation === `churn` ||
          (!history.retryPreparation && history.pendingBeforeReplay))
      ),
    ) ??
    differs(
      `lazy demand before replay`,
      `pending original acquisition`,
      trace.failed.pending > 0,
      !!(
        history.retryFailedReplay &&
        (history.retryPreparation === `churn` ||
          (!history.retryPreparation && history.pendingBeforeReplay))
      ),
    ) ??
    differs(
      `successful replay`,
      `query status`,
      trace.covered.status,
      `ready`,
    ) ??
    differs(
      `successful replay`,
      `request error`,
      trace.covered.hasError,
      false,
    ) ??
    differs(
      `successful replay`,
      `pending adapter loads`,
      trace.covered.pending,
      0,
    ) ??
    differs(`successful replay`, `rows`, trace.covered.rows, rows)
  if (earlier) return diagnostics(earlier)
  // The changed parent value must reach publication before a zero-request
  // result earns coverage credit. Otherwise a dropped update could pass.
  for (const [index, update] of trace.updates.entries()) {
    const requests = checkCoveredDemandRequests(update.requests)
    if (requests.kind !== `pass`) return diagnostics(requests)
    const changedKey =
      (history.retryFailedReplay && history.retryPreparation) ||
      history.updateFailedParent
        ? history.key
        : 1
    const updatedRows = rows.map(([key, child]) => [
      key,
      child,
      key === changedKey ? index + 1 + (history.retryFailedReplay ? 1 : 0) : 0,
    ])
    const difference =
      differs(
        `covered parent update`,
        `query status`,
        update.status,
        `ready`,
      ) ??
      differs(
        `covered parent update`,
        `request error`,
        update.hasError,
        false,
      ) ??
      differs(`covered parent update`, `rows`, update.rows, updatedRows)
    if (difference) return diagnostics(difference)
  }
  const count = differs(
    `covered parent updates`,
    `recorded cuts`,
    trace.updates.length,
    history.updates,
  )
  if (count) return diagnostics(count)
  // The registrar checks every fixture before reporting apparatus failures.
  // A clean earlier fixture's cleanup must not hide a later product violation.
  return pass
}

export function registerCoveredDemandReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: CoveredDemandHistory) => Promise<CoveredDemandTrace>
}) {
  oracleProperty<
    ReceivingHistory,
    Array<ReturnType<typeof modelCoveredDemand>>
  >({
    id: options.id,
    law: {
      statement: `A parent update retries never-loaded demand after failed replay, while successful replay covers retained demand without another acquisition.`,
      authority: `ARCHITECTURE normative laws 9, 10 and 16; the primary source-health model distinguishes never-loaded demand from successful current coverage.`,
      limits: `Controlled left join, numeric keys 1/2/3, truncate/reload over failed or pending acquisitions, ordinary/windowed/deferred startup and four construction paths. One/two replay attempts and one/three updates, optionally preceded by a complete failed replay and failed retry. No retry-timing assertion during a partly settled replay, provider or framework scheduling claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: receivingArbitrary,
      runs: 25,
      fixedSeeds: [20261215],
      states,
      constructed: coveragePaths.map((entry) => ({
        name: coveragePath(entry),
        enters: [stateOf(entry)],
        build: (base: ReceivingHistory): ReceivingHistory => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some(
              (prior) => coveragePath(prior) === coveragePath(entry),
            )
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: coveragePaths.map((entry) => ({
        name: coveragePath(entry),
        history: {
          base: {
            ...entry,
            key: 2,
            failure: `reject`,
            replayAttempts: 1,
            updates: 1,
            updateFailedParent: false,
          },
          preparations: [],
        } satisfies ReceivingHistory,
      })),
    },
    model: (history) =>
      [
        ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
        history.base,
      ].map(modelCoveredDemand),
    driver: async (history, observe) => {
      const inputs = [
        ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
        history.base,
      ]
      const reached = new Set<string>()
      for (const input of inputs) {
        const trace = await options.receive(input)
        observe(`covered demand trace`, { history: input, trace })
        const state = stateOf(input)
        // Churn already acquired its retry at contraction. Count the later
        // unchanged update only while that request remains pending and unique.
        if (
          !reached.has(state) &&
          trace.covered.pending === 0 &&
          !trace.covered.hasError &&
          JSON.stringify(trace.covered.rows) ===
            JSON.stringify(modelCoveredDemand(input).rows) &&
          (input.retryFailedReplay &&
          (input.retryPreparation === `churn` ||
            (!input.retryPreparation && input.pendingBeforeReplay))
            ? !trace.failed.hasError && trace.failed.pending > 0
            : trace.failed.originalCause) &&
          (!input.retryFailedReplay ||
            (trace.failedReplayRetry?.before.hasError &&
              (input.retryPreparation === `churn`
                ? trace.failedReplayRetry.before.pending > 0 &&
                  trace.failedReplayRetry.before.requests.some((keys) =>
                    keys.includes(input.key),
                  ) &&
                  trace.failedReplayRetry.after.pending > 0 &&
                  trace.failedReplayRetry.after.requests.length === 0
                : trace.failedReplayRetry.before.pending === 0)))
        ) {
          reached.add(state)
          observe(`reach`, state)
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (candidate) => candidate.checkpoint === `covered demand trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Covered-demand receiver omitted a receiving fixture`)
      const diagnostics = entries.flatMap((entry) => {
        const observation = entry.value as ReceivingObservation
        const { cleanupErrors = [], nativeErrors = [] } = observation.trace
        return cleanupErrors.length || nativeErrors.length
          ? [{ history: observation.history, cleanupErrors, nativeErrors }]
          : []
      })
      for (const [index, entry] of entries.entries()) {
        const observation = entry.value as ReceivingObservation
        const verdict = checkCoveredDemandTrace(
          observation.history,
          observation.trace,
          expected[index],
        )
        if (verdict.kind !== `pass`)
          return {
            ...verdict,
            values: {
              actual: {
                observation: verdict.values?.actual,
                receivingDiagnostics: diagnostics,
              },
              expected: verdict.values?.expected,
            },
          }
      }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Covered-demand receiving fixture failed`, { cause }),
          ),
          `Covered-demand receiving runtime or cleanup failed`,
        )
      return pass
    },
    calibrations: [
      {
        name: `contraction omits the uncovered churn key`,
        history: { fixed: `churn-retry:truncate:ordinary:standalone` },
        law: `retry requests for all failed held keys`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            const retry = observation.trace.failedReplayRetry
            if (!retry) return entry
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  failedReplayRetry: {
                    ...retry,
                    before: { ...retry.before, requests: [] },
                  },
                },
              },
            }
          }),
      },
      {
        name: `parent update duplicates the pending contraction retry`,
        history: { fixed: `churn-retry:truncate:ordinary:standalone` },
        law: `unchanged covered demand`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            const retry = observation.trace.failedReplayRetry
            if (!retry) return entry
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  failedReplayRetry: {
                    ...retry,
                    after: {
                      ...retry.after,
                      requests: [[observation.history.key]],
                    },
                  },
                },
              },
            }
          }),
      },
      {
        name: `failed replay incorrectly covers a never-loaded key`,
        history: { fixed: `failed-retry:truncate:ordinary:standalone` },
        law: `retry requests for all failed held keys`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            const retry = observation.trace.failedReplayRetry
            if (!retry) return entry
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  failedReplayRetry: {
                    ...retry,
                    after: { ...retry.after, requests: [] },
                  },
                },
              },
            }
          }),
      },
      {
        name: `earlier fixture errors do not hide a later duplicate request`,
        history: { constructed: `truncate:ordinary:standalone` },
        law: `unchanged covered demand`,
        corrupt: (observations) => {
          const entries = observations.filter(
            (entry) => entry.checkpoint === `covered demand trace`,
          )
          const first = entries[0]
          const last = entries.at(-1)
          return observations.map((entry) => {
            if (entry !== first && entry !== last) return entry
            const observation = entry.value as ReceivingObservation
            const { trace } = observation
            return {
              ...entry,
              value: {
                ...observation,
                trace:
                  entry === first
                    ? {
                        ...trace,
                        cleanupErrors: [`earlier fixture cleanup failure`],
                        nativeErrors: [`earlier fixture runtime failure`],
                      }
                    : {
                        ...trace,
                        updates: trace.updates.map((update, index) =>
                          index === 0 ? { ...update, requests: [[1]] } : update,
                        ),
                      },
              },
            }
          })
        },
      },
      {
        name: `the parent update never reaches the public row`,
        history: { fixed: `truncate:ordinary:standalone` },
        law: `rows`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  updates: observation.trace.updates.map((update) => ({
                    ...update,
                    rows: update.rows.map(([key, child]) => [key, child, 0]),
                  })),
                },
              },
            }
          }),
      },
      {
        name: `a covered request is duplicated`,
        history: { fixed: `truncate:ordinary:standalone` },
        law: `unchanged covered demand`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `covered demand trace`) return entry
            const observation = entry.value as ReceivingObservation
            const { trace } = observation
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...trace,
                  updates: trace.updates.map((update, index) =>
                    index === 0 ? { ...update, requests: [[1]] } : update,
                  ),
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}

type RecoveryAction = NonNullable<CoveredDemandHistory[`recoveryAction`]>
type RecoveryHistory = CoveredDemandHistory & { recoveryAction: RecoveryAction }
const recoveryPaths = paths.flatMap((entry) =>
  ([`parent-update`, `parent`] as const).map((recoveryAction) => ({
    ...entry,
    recoveryAction,
  })),
)
const recoveryPath = (
  history: ReceivingPath & { recoveryAction: RecoveryAction },
) => `${path(history)}:${history.recoveryAction}`

// Successful current loads cover {1,key} before the healthy event. An update
// preserves that set; inserting the other key grows it by exactly that key.
// These predictions use only input keys and the promised replay outcome.
function modelRecoveryDemand(history: RecoveryHistory) {
  const changed =
    history.recoveryAction === `parent`
      ? history.key === 2
        ? 3
        : 2
      : history.updateFailedParent
        ? history.key
        : 1
  const keys =
    history.recoveryAction === `parent`
      ? [1, history.key, changed]
      : [1, history.key]
  return {
    uncovered: history.recoveryAction === `parent` ? [changed] : [],
    rows: keys
      .sort((a, b) => a - b)
      .slice(0, history.receiver === `windowed` ? 2 : undefined)
      .map((key) => [key, key * 10, key === changed ? 1 : 0]),
  }
}

export function checkRecoveryDemandTrace(
  history: RecoveryHistory,
  trace: CoveredDemandTrace,
  expected = modelRecoveryDemand(history),
): Verdict {
  const premise =
    differs(
      `failed lazy demand`,
      `query status`,
      trace.failed.status,
      `ready`,
    ) ??
    differs(
      `failed lazy demand`,
      `request error cause`,
      trace.failed.originalCause,
      true,
    ) ??
    differs(
      `replay recovery premise`,
      `replay outcomes`,
      trace.replays?.map(({ succeeded, snapshot }) => ({
        succeeded,
        hasError: snapshot.hasError,
        pending: snapshot.pending,
      })),
      Array.from({ length: history.replayAttempts }, (_, index) => ({
        succeeded: index === history.replayAttempts - 1,
        hasError: index !== history.replayAttempts - 1,
        pending: 0,
      })),
    ) ??
    differs(`replay recovery`, `callback count`, trace.recovery?.callbacks, 1)
  if (premise) return premise
  const cut = trace.recovery?.snapshot
  if (!cut)
    return differs(`replay recovery`, `callback snapshot`, false, true) ?? pass
  const status = differs(`replay recovery`, `query status`, cut.status, `ready`)
  if (status) return status
  const growth = checkDemandGrowthRequests(cut.requests, expected.uncovered)
  if (growth.kind !== `pass`) return growth
  return (
    differs(
      `successful replay`,
      `query status`,
      trace.covered.status,
      `ready`,
    ) ??
    differs(
      `successful replay`,
      `request error`,
      trace.covered.hasError,
      false,
    ) ??
    differs(
      `successful replay`,
      `pending adapter loads`,
      trace.covered.pending,
      0,
    ) ??
    differs(
      `recovery parent publication`,
      `rows`,
      trace.covered.rows,
      expected.rows,
    ) ??
    pass
  )
}

/** The same recovery judgment receives native, minified and Chromium traces. */
export function registerReplayRecoveryReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: CoveredDemandHistory) => Promise<CoveredDemandTrace>
}) {
  type History = {
    base: RecoveryHistory
    preparations: Array<(typeof recoveryPaths)[number]>
  }
  const inputsOf = (history: History): Array<RecoveryHistory> => [
    ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
    history.base,
  ]
  const recoveryArbitrary: fc.Arbitrary<RecoveryHistory> = fc.record({
    key: fc.constantFrom<2 | 3>(2, 3),
    replay: fc.constantFrom(...coveredReplayPaths),
    receiver: fc.constantFrom(...coveredQueryPaths),
    construction: fc.constantFrom(...coveredConstructionPaths),
    failure: fc.constantFrom(`reject` as const, `throw` as const),
    replayAttempts: fc.constantFrom<1 | 2>(1, 2),
    updates: fc.integer({ min: 1, max: 3 }),
    updateFailedParent: fc.boolean(),
    recoveryAction: fc.constantFrom(
      `parent-update` as const,
      `parent` as const,
    ),
  })
  oracleProperty<History, Array<ReturnType<typeof modelRecoveryDemand>>>({
    id: options.id,
    law: {
      statement: `A parent update or growth from successful replay's synchronous recovery event requests only uncovered lazy-demand keys and publishes the changed parent.`,
      authority: `ARCHITECTURE normative laws 9, 10, 16 and 17; the primary source-health demand model's successful-current-load projection.`,
      limits: `Controlled adapter, numeric keys 1/2/3, truncate/reload, rejection/throw, one/two replay attempts, ordinary/windowed/deferred startup and four construction paths. No private pending-state, provider or framework scheduling claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        base: recoveryArbitrary,
        preparations: fc.uniqueArray(
          fc.record({
            replay: fc.constantFrom(...coveredReplayPaths),
            receiver: fc.constantFrom(...coveredQueryPaths),
            construction: fc.constantFrom(...coveredConstructionPaths),
            recoveryAction: fc.constantFrom(
              `parent-update` as const,
              `parent` as const,
            ),
          }),
          { selector: recoveryPath, maxLength: recoveryPaths.length },
        ),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: recoveryPaths.map(
        (entry) => `replay recovery:${recoveryPath(entry)}`,
      ),
      constructed: recoveryPaths.map((entry) => ({
        name: recoveryPath(entry),
        enters: [`replay recovery:${recoveryPath(entry)}`],
        build: (base: History): History => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some(
              (prior) => recoveryPath(prior) === recoveryPath(entry),
            )
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: recoveryPaths.map((entry) => ({
        name: recoveryPath(entry),
        history: {
          base: {
            ...entry,
            key: 2,
            failure: `reject`,
            replayAttempts: 2,
            updates: 1,
            updateFailedParent: false,
          },
          preparations: [],
        } satisfies History,
      })),
    },
    model: (history) => inputsOf(history).map(modelRecoveryDemand),
    driver: async (history, observe) => {
      const reached = new Set<string>()
      // Each preparation adds a fixture. The complete sampled base runs last.
      for (const input of inputsOf(history)) {
        const trace = await options.receive(input)
        observe(`recovery demand trace`, { history: input, trace })
        const state = `replay recovery:${recoveryPath(input)}`
        if (
          !reached.has(state) &&
          trace.failed.originalCause &&
          trace.recovery?.callbacks === 1 &&
          trace.recovery.snapshot?.status === `ready`
        ) {
          reached.add(state)
          observe(`reach`, state)
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (entry) => entry.checkpoint === `recovery demand trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Replay recovery omitted a receiving fixture`)
      const diagnostics = entries.flatMap((entry) => {
        const { history: input, trace } = entry.value as {
          history: RecoveryHistory
          trace: CoveredDemandTrace
        }
        return trace.cleanupErrors?.length || trace.nativeErrors?.length
          ? [
              {
                history: input,
                cleanupErrors: trace.cleanupErrors ?? [],
                nativeErrors: trace.nativeErrors ?? [],
              },
            ]
          : []
      })
      for (const [index, entry] of entries.entries()) {
        const observation = entry.value as {
          history: RecoveryHistory
          trace: CoveredDemandTrace
        }
        const verdict = checkRecoveryDemandTrace(
          observation.history,
          observation.trace,
          expected[index],
        )
        if (verdict.kind !== `pass`)
          return {
            ...verdict,
            values: {
              actual: {
                observation: verdict.values?.actual,
                receivingDiagnostics: diagnostics,
              },
              expected: verdict.values?.expected,
            },
          }
      }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Replay recovery receiving fixture failed`, { cause }),
          ),
          `Replay recovery receiving runtime or cleanup failed`,
        )
      return pass
    },
    timeout: 120_000,
  })
}

/** Failed replacement, applied replay, then the next public demand action. */
export function registerFailedChurnReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: CoveredDemandHistory) => Promise<CoveredDemandTrace>
}) {
  const actions = [`growth`, `replay`, `parent-update`] as const
  const preparations = paths.flatMap((entry) =>
    actions.map((churnAction) => ({ ...entry, churnAction })),
  )
  const name = (
    entry: ReceivingPath & { churnAction: FailedChurnHistory[`churnAction`] },
  ) => `${path(entry)}:${entry.churnAction}`
  type History = {
    base: FailedChurnHistory
    preparations: Array<(typeof preparations)[number]>
  }
  const inputs = (history: History): Array<FailedChurnHistory> => [
    ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
    history.base,
  ]
  oracleProperty<History, Array<ReturnType<typeof modelFailedChurn>>>({
    id: options.id,
    law: {
      statement: `Successful replay completes a failed churn replacement: only its union acquisition remains, growth loads only uncovered keys, and a later replay acquires that union once.`,
      authority: `ARCHITECTURE law10, Source cancellation and applied settlement: fragmented churn retains established acquisitions until the complete replacement applies, then retires them; laws9/16 give successful replay authority.`,
      limits: `Controlled left join; atomic {1,key}->{key,peer}, key/peer2/3; reject/throw, truncate/reload, one/two replay attempts; subsequent growth1/4, replay or parent update; ordinary/windowed/deferred startup and four construction paths. No row deletion from unload, provider timing, framework schedule or general release-count claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        base: fc.record({
          key: fc.constantFrom<2 | 3>(2, 3),
          replay: fc.constantFrom(...coveredReplayPaths),
          receiver: fc.constantFrom(...coveredQueryPaths),
          construction: fc.constantFrom(...coveredConstructionPaths),
          failure: fc.constantFrom(`reject` as const, `throw` as const),
          replayAttempts: fc.constantFrom<1 | 2>(1, 2),
          churnAction: fc.constantFrom(...actions),
          growthKey: fc.constantFrom<1 | 4>(1, 4),
        }),
        preparations: fc.uniqueArray(
          fc.record({
            replay: fc.constantFrom(...coveredReplayPaths),
            receiver: fc.constantFrom(...coveredQueryPaths),
            construction: fc.constantFrom(...coveredConstructionPaths),
            churnAction: fc.constantFrom(...actions),
          }),
          { selector: name, maxLength: preparations.length },
        ),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: preparations.map((entry) => `failed churn replay:${name(entry)}`),
      constructed: preparations.map((entry) => ({
        name: name(entry),
        enters: [`failed churn replay:${name(entry)}`],
        build: (base: History): History => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some((prior) => name(prior) === name(entry))
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: preparations.map((entry) => ({
        name: name(entry),
        history: {
          base: {
            ...entry,
            key: 2,
            failure: `reject`,
            replayAttempts: 1,
            growthKey: 4,
          },
          preparations: [],
        } satisfies History,
      })),
    },
    model: (history) => inputs(history).map(modelFailedChurn),
    driver: async (history, observe) => {
      const reached = new Set<string>()
      for (const input of inputs(history)) {
        const whole = await options.receive({
          ...input,
          updates: 1,
          updateFailedParent: false,
        })
        if (!whole.churn)
          throw new Error(`Failed-churn receiving driver omitted its trace`)
        const trace = {
          ...whole.churn,
          cleanupErrors: whole.cleanupErrors,
          nativeErrors: whole.nativeErrors,
        }
        observe(`failed churn trace`, { history: input, trace })
        const state = `failed churn replay:${name(input)}`
        if (
          !reached.has(state) &&
          trace.failed.hasError &&
          trace.failed.pending === 0 &&
          !trace.covered.hasError &&
          trace.covered.pending === 0 &&
          trace.covered.status === `ready`
        ) {
          reached.add(state)
          observe(`reach`, state)
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (entry) => entry.checkpoint === `failed churn trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Failed-churn receiver omitted a fixture`)
      const traces = entries.map(
        (entry) =>
          entry.value as {
            history: FailedChurnHistory
            trace: FailedChurnTrace
          },
      )
      const diagnostics = traces.flatMap(({ history: input, trace }) =>
        trace.cleanupErrors?.length || trace.nativeErrors?.length
          ? [
              {
                history: input,
                cleanupErrors: trace.cleanupErrors ?? [],
                nativeErrors: trace.nativeErrors ?? [],
              },
            ]
          : [],
      )
      for (const [index, entry] of traces.entries()) {
        const verdict = checkFailedChurnTrace(
          entry.history,
          entry.trace,
          expected[index],
        )
        if (verdict.kind !== `pass`)
          return {
            ...verdict,
            values: {
              actual: {
                observation: verdict.values?.actual,
                receivingDiagnostics: diagnostics,
              },
              expected: verdict.values?.expected,
            },
          }
      }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Failed-churn receiving fixture failed`, { cause }),
          ),
          `Failed-churn receiving runtime or cleanup failed`,
        )
      return pass
    },
    calibrations: [
      {
        name: `a superseded acquisition remains after reload`,
        history: { fixed: `reload:ordinary:standalone:parent-update` },
        law: `superseded acquisition retires`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `failed churn trace`) return entry
            const observation = entry.value as {
              history: FailedChurnHistory
              trace: FailedChurnTrace
            }
            const { replayEvents } = observation.trace
            const token =
              Math.max(...replayEvents.map((event) => event.token ?? 0)) + 1
            return {
              ...entry,
              value: {
                ...observation,
                trace: {
                  ...observation.trace,
                  replayEvents: [
                    ...replayEvents,
                    { kind: `load`, token, keys: [observation.history.key] },
                  ],
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}

/**
 * The primary source model's report-frame projection, also received in Chromium.
 * Architecture16 makes an accepted new-run report visible before held readiness;
 * Architecture17 gives each frame one entry per cause and only one problem slot.
 * SourceModel remains private in source-health-oracle.test.ts. This projection
 * shares its report transition and presentation, not its rows or lifecycle model.
 */
export type SourceReportFailure = { message: string; serial: number }
export type SourceReportProblem = null | {
  message: string
  serial?: number
  errors: Array<{ message: string; cause?: number }>
}
type SourceReportFrame = {
  stopped: SourceReportFailure | null
  failures: Array<SourceReportFailure>
  reloading: boolean
  failureFromReload: boolean
}
export function reportSourceFailure(
  source: SourceReportFrame,
  listed: SourceReportFailure | undefined,
  fresh: () => SourceReportFailure,
): void {
  source.stopped = null
  if (source.reloading && !source.failureFromReload) source.failures = []
  if (!listed || !source.failures.includes(listed))
    source.failures.push(fresh())
  source.failureFromReload = source.reloading
}
// Report admission is unchanged: only a ready, unstopped current run may
// report. A retained stopped problem belongs to the retired run during reload.
export function sourceAcceptsReport(source: {
  gate: string
  reloading: boolean
  stopped: SourceReportFailure | null
}): boolean {
  return (
    source.gate === `ready` && (source.reloading || source.stopped === null)
  )
}
export function reportSourceHealthy(
  source: SourceReportFrame,
  all: boolean,
  listed?: SourceReportFailure,
): void {
  source.failures = all
    ? []
    : source.failures.filter((failure) => failure !== listed)
  if (source.failures.length === 0) source.failureFromReload = false
}
export function framedSourceFailures(
  frame: ReadonlyArray<SourceReportFailure>,
  identity: boolean,
): SourceReportProblem {
  const newest = frame.at(-1)
  return newest
    ? {
        message: newest.message,
        ...(identity ? { serial: newest.serial } : {}),
        errors: frame.map(({ message, serial }) => ({
          message,
          cause: serial,
        })),
      }
    : null
}
export function sourceReportProblems(
  source: SourceReportFrame,
  identity = false,
) {
  const error = framedSourceFailures(
    source.stopped ? [source.stopped] : [],
    identity,
  )
  return {
    error,
    failureReason: error
      ? null
      : framedSourceFailures(source.failures, identity),
  }
}
// Both the primary owner and receiving check use this exact report judgment.
// The caller supplies its complete observation, so this helper cannot hide a
// missing field by projecting it away. Identity is recorded separately below.
export function checkSourceReportPresentation(
  actual: unknown,
  expected: unknown,
  checkpoint: string,
): Verdict {
  return (
    differs(checkpoint, `current-run source report`, actual, expected) ?? pass
  )
}

export type HeldSourceReportHistory = {
  kind: `held-report`
  receiver: `source` | `query`
  construction: (typeof coveredConstructionPaths)[number]
  prior: `healthy` | `retrying` | `stopped`
  reports: Array<0 | 1 | 2>
  ending: `ready` | `fail` | `cleanup`
  failedFirstLoad: boolean
}
export type HeldSourceReportInput = HeldSourceReportHistory & {
  actions: Array<HeldSourceReportAction>
}
export type HeldSourceReportAction =
  | { kind: `report`; cause: number }
  | { kind: `healthy`; cause?: number }
  | { kind: `retired-report` }
export function heldSourceReportActions(
  history: HeldSourceReportHistory,
): Array<HeldSourceReportAction> {
  // Distinct, repeated, selective/all healthy, and retired-callback neighbors
  // run before the ending. Healthy before a new-run report is excluded.
  return [
    { kind: `retired-report` },
    { kind: `report`, cause: 0 },
    { kind: `report`, cause: 1 },
    { kind: `report`, cause: 0 },
    ...history.reports.map((cause) => ({ kind: `report` as const, cause })),
    { kind: `healthy`, cause: 0 },
    { kind: `healthy` },
    { kind: `report`, cause: 2 },
    { kind: `retired-report` },
  ]
}
export type SourceReportPresentation = {
  status: string
  reloading: boolean
  hasErrors: boolean
  error: SourceReportProblem
  failureReason: SourceReportProblem
}
export type HeldSourceReportCut = {
  label: string
  source: SourceReportPresentation
  received: SourceReportPresentation | null
  rows: Array<[number, number]>
  receivedRows: Array<[number, number]>
  receiverStatus: string
  announcements: Array<{
    source: SourceReportPresentation
    received: SourceReportPresentation | null
    rows: Array<[number, number]>
    receivedRows: Array<[number, number]>
    receiverStatus: string
  }>
  sameNode: boolean
  stableRead: boolean
}
export type HeldSourceReportTrace = {
  cuts: Array<HeldSourceReportCut>
  reportAccepted: boolean
  initialFailure?: { reportAccepted: boolean; statusAfterReady: string }
  cleanupErrors?: ReadonlyArray<string>
  nativeErrors?: ReadonlyArray<string>
}

// The receiving reference applies the PRIMARY report transition and projection.
// It only supplies the bounded ready-source premise and its retained input row.
// The prior run's frame must survive the held pre-report cut. Once this run
// reports, every later slot comes from its reports, also after completion.
function modelHeldSourceReports(history: HeldSourceReportHistory) {
  const source: SourceReportFrame = {
    stopped:
      history.prior === `stopped` ? { message: `A gave up`, serial: 3 } : null,
    failures:
      history.prior === `retrying`
        ? [
            { message: `A problem`, serial: 1 },
            { message: `A problem`, serial: 2 },
          ]
        : [],
    reloading: false,
    failureFromReload: false,
  }
  const failures = new Map<number, SourceReportFailure>()
  const failure = (cause: number) => {
    let value = failures.get(cause)
    if (!value) {
      value = { message: `A problem`, serial: 10 + cause }
      failures.set(cause, value)
    }
    return value
  }
  let status = `ready`
  let rows: Array<[number, number]> = [[1, 7]]
  const snapshot = (
    label: string,
    previous?: SourceReportPresentation,
    announces = true,
  ): HeldSourceReportCut => {
    const problems = sourceReportProblems(source)
    const shown = {
      status,
      reloading: source.reloading,
      hasErrors: !!(problems.error || problems.failureReason),
      ...problems,
    }
    const received =
      history.receiver === `query` && status === `cleaned-up` ? null : shown
    const cut = {
      source: shown,
      received,
      rows,
      receivedRows: rows,
      receiverStatus: status,
    }
    const changed = JSON.stringify(previous) !== JSON.stringify(shown)
    return {
      label,
      ...cut,
      announcements: announces && changed ? [cut] : [],
      sameNode: !changed,
      stableRead: true,
    }
  }
  const cuts = [snapshot(`prior`, undefined, false)]
  cuts[0]!.sameNode = true
  source.reloading = true
  cuts.push(snapshot(`held`, cuts.at(-1)!.source, false))
  for (const [index, action] of heldSourceReportActions(history).entries()) {
    if (action.kind === `report`) {
      const value = failure(action.cause)
      reportSourceFailure(
        source,
        source.failures.find((entry) => entry === value),
        () => value,
      )
    } else if (action.kind === `healthy`) {
      reportSourceHealthy(
        source,
        action.cause === undefined,
        action.cause === undefined ? undefined : failure(action.cause),
      )
    }
    cuts.push(snapshot(`${index}:${action.kind}`, cuts.at(-1)!.source))
  }
  source.reloading = false
  if (history.ending === `fail`) {
    source.stopped = { message: `A gave up`, serial: 30 }
    source.failures = []
  } else if (history.ending === `cleanup`) {
    source.stopped = null
    source.failures = []
    status = `cleaned-up`
    rows = []
  }
  // Completion/cleanup can announce several lifecycle changes. Their exact
  // event count belongs to the primary lifecycle comparison, not this slice.
  cuts.push(snapshot(`ended:${history.ending}`, cuts.at(-1)!.source, false))
  return cuts
}
const reportPaths = ([`source`, `query`] as const).flatMap((receiver) =>
  ([`healthy`, `retrying`, `stopped`] as const).map((prior) => ({
    receiver,
    prior,
  })),
)
const reportPath = (
  entry: Pick<HeldSourceReportHistory, `receiver` | `prior`>,
) => `${entry.receiver}:${entry.prior}`
const reportState = (
  entry: Pick<HeldSourceReportHistory, `receiver` | `prior`>,
) => `held source report:${reportPath(entry)}`
export function checkHeldSourceReportTrace(
  history: HeldSourceReportHistory,
  trace: HeldSourceReportTrace,
  expected = modelHeldSourceReports(history),
): Verdict {
  const admission = differs(
    `failed first load`,
    `unchanged report admission`,
    trace.initialFailure,
    history.failedFirstLoad
      ? {
          reportAccepted: sourceAcceptsReport({
            gate: `error`,
            reloading: false,
            stopped: null,
          }),
          statusAfterReady: `error`,
        }
      : undefined,
  )
  if (admission) return admission
  const shape = differs(
    `held report trace`,
    `all observation cuts`,
    trace.cuts.length,
    expected.length,
  )
  if (shape) return shape
  for (const [index, wanted] of expected.entries()) {
    const actual = trace.cuts[index]!
    // Prior/held/final cuts judge facts; report/healthy/retired callbacks also
    // judge every synchronous delivery and whether the source node changed.
    const { announcements, ...facts } = actual
    const { announcements: expectedAnnouncements, ...expectedFacts } = wanted
    const result = checkSourceReportPresentation(
      facts,
      expectedFacts,
      wanted.label,
    )
    if (result.kind !== `pass`) return result
    if (index >= 2 && index < expected.length - 1) {
      const events = checkSourceReportPresentation(
        announcements,
        expectedAnnouncements,
        `${wanted.label}:callback`,
      )
      if (events.kind !== `pass`) return events
    }
  }
  return pass
}
export function registerHeldSourceReportReceiver(options: {
  id: string
  owns: ReadonlyArray<string>
  receive: (history: HeldSourceReportInput) => Promise<HeldSourceReportTrace>
}) {
  type History = {
    base: HeldSourceReportHistory
    preparations: Array<(typeof reportPaths)[number]>
  }
  const inputs = (history: History): Array<HeldSourceReportHistory> => [
    ...history.preparations.map((entry) => ({ ...history.base, ...entry })),
    history.base,
  ]
  oracleProperty<History, Array<ReturnType<typeof modelHeldSourceReports>>>({
    id: options.id,
    law: {
      statement: `A held reload keeps its retired problem until the new run reports, then exposes that run's failure frame at return and during every health callback.`,
      authority: `ARCHITECTURE16/17 and the primary source-health model's shared reportSourceFailure/sourceReportProblems projection and checkSourceReportPresentation judgment.`,
      limits: `Ready source, retained numeric row, direct source/dependent query, four construction paths, three prior problem kinds, repeated/distinct reports, healthy only after a report, retired callbacks, completion/failure/cleanup. Cleanup's final cut reads the source directly. Failed-first-load report admission is checked directly before the ready-source history. No request-error priority, framework or provider timing promise.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: fc.record({
        base: fc.record({
          kind: fc.constant(`held-report` as const),
          receiver: fc.constantFrom(`source` as const, `query` as const),
          construction: fc.constantFrom(...coveredConstructionPaths),
          prior: fc.constantFrom(
            `healthy` as const,
            `retrying` as const,
            `stopped` as const,
          ),
          reports: fc.array(fc.constantFrom<0 | 1 | 2>(0, 1, 2), {
            maxLength: 5,
          }),
          ending: fc.constantFrom(
            `ready` as const,
            `fail` as const,
            `cleanup` as const,
          ),
          failedFirstLoad: fc.boolean(),
        }),
        preparations: fc.subarray(reportPaths),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: reportPaths.map(reportState),
      constructed: reportPaths.map((entry) => ({
        name: reportPath(entry),
        enters: [reportState(entry)],
        build: (base: History): History => ({
          ...base,
          preparations: [
            ...base.preparations,
            ...(base.preparations.some(
              (prior) => reportPath(prior) === reportPath(entry),
            )
              ? []
              : [entry]),
          ],
        }),
      })),
      fixed: reportPaths.flatMap((entry) =>
        coveredConstructionPaths.map((construction) => ({
          name: `${reportPath(entry)}:${construction}`,
          history: {
            base: {
              kind: `held-report`,
              ...entry,
              construction,
              reports: [0, 1, 0],
              ending: `ready`,
              failedFirstLoad: true,
            },
            preparations: [],
          } satisfies History,
        })),
      ),
    },
    model: (history) => inputs(history).map(modelHeldSourceReports),
    driver: async (history, observe) => {
      const reached = new Set<string>()
      for (const input of inputs(history)) {
        const trace = await options.receive({
          ...input,
          actions: heldSourceReportActions(input),
        })
        observe(`held source report trace`, { history: input, trace })
        const state = reportState(input)
        // A masked accepted report still reaches the premise. Do not derive
        // reach from whether production happened to show the expected reason.
        const report = trace.cuts.find((cut) => cut.label === `1:report`)
        if (
          !reached.has(state) &&
          trace.reportAccepted &&
          report?.source.status === `ready` &&
          report.source.reloading
        ) {
          reached.add(state)
          observe(`reach`, state)
        }
      }
    },
    check: (history, observations, expected) => {
      const entries = observations.filter(
        (entry) => entry.checkpoint === `held source report trace`,
      )
      if (entries.length !== history.preparations.length + 1)
        throw new Error(`Held report receiver omitted a fixture`)
      const diagnostics: Array<unknown> = []
      let first: Exclude<Verdict, { kind: `pass` }> | undefined
      for (const [index, entry] of entries.entries()) {
        const value = entry.value as {
          history: HeldSourceReportHistory
          trace: HeldSourceReportTrace
        }
        const verdict = checkHeldSourceReportTrace(
          value.history,
          value.trace,
          expected[index],
        )
        if (verdict.kind !== `pass`) first ??= verdict
        if (
          value.trace.cleanupErrors?.length ||
          value.trace.nativeErrors?.length
        )
          diagnostics.push(value)
      }
      if (first)
        return {
          ...first,
          values: {
            actual: {
              observation: first.values?.actual,
              receivingDiagnostics: diagnostics,
            },
            expected: first.values?.expected,
          },
        }
      if (diagnostics.length)
        throw new AggregateError(
          diagnostics.map(
            (cause) =>
              new Error(`Held report receiving apparatus failed`, { cause }),
          ),
        )
      return pass
    },
    calibrations: [
      {
        name: `a retired frame masks the new report`,
        history: { fixed: `query:retrying:standalone` },
        law: `current-run source report`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `held source report trace`) return entry
            const value = entry.value as {
              history: HeldSourceReportHistory
              trace: HeldSourceReportTrace
            }
            const old = value.trace.cuts[1]!
            return {
              ...entry,
              value: {
                ...value,
                trace: {
                  ...value.trace,
                  cuts: value.trace.cuts.map((cut) =>
                    cut.label === `1:report`
                      ? {
                          ...cut,
                          source: old.source,
                          received: old.received,
                          sameNode: true,
                        }
                      : cut,
                  ),
                },
              },
            }
          }),
      },
      {
        name: `the changed report emits no health callback`,
        history: { fixed: `query:healthy:standalone` },
        law: `current-run source report`,
        corrupt: (observations) =>
          observations.map((entry) => {
            if (entry.checkpoint !== `held source report trace`) return entry
            const value = entry.value as {
              history: HeldSourceReportHistory
              trace: HeldSourceReportTrace
            }
            return {
              ...entry,
              value: {
                ...value,
                trace: {
                  ...value.trace,
                  cuts: value.trace.cuts.map((cut) =>
                    cut.label === `1:report`
                      ? { ...cut, announcements: [] }
                      : cut,
                  ),
                },
              },
            }
          }),
      },
    ],
    timeout: 120_000,
  })
}
