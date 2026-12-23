/**
 * This module states the oracle for a live query's first load over a held
 * subset load, checked on the live-query Collection's status, `preload()`
 * promise, health and rows once the load settles. Its Node and Chromium
 * receivers own `CollectionConfigBuilder.recordSubsetError`,
 * `CollectionSubscriber.subscribeToChanges` and
 * `CollectionSyncManager.preload`.
 *
 * ```ts
 * const query = createLiveQueryCollection((q) => q.from({ row: source }).orderBy(({ row }) => row.id).limit(2))
 * query.preload() // → rejects with the load's cause, when the held subset load rejects before readiness
 * query.status    // → 'error' with no rows and its own health showing the loading error; the source stays 'ready' and healthy
 * query.preload() // → fulfills, when the held subset load fulfills
 * query.toArray   // → the first 2 source rows in id order, status 'ready'
 * ```
 *
 * A current held subset load that rejects before initial-query readiness fails
 * the live-query Collection's first load. Its preload rejects with that cause,
 * its own health node shows the loading error, and the ready source stays
 * healthy. A fulfilled load instead permits readiness with its ordered rows.
 * Authority: ARCHITECTURE.md laws 16/17 and the demand laws in
 * source-health-oracle.test.ts. No error-message text is part of this judgment.
 *
 * This is the primary demand model's bounded initial-load projection: one
 * healthy ready source, one held demand, no replay, abort or competing failure.
 * It does not model acquisition policy or request errors after readiness.
 * The broad owner calls the same gate projections and initial comparison.
 * source-health-initial-load-driver.ts records the same public observations in
 * Node and Chromium; the browser never computes an expected result.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import type { Observation, Verdict } from './oracle-config.js'
import type {
  InitialLoadSnapshot,
  InitialLoadTrace,
} from './source-health-initial-load-driver.js'

// These are the existing demand model's two initial gate transitions. The
// broad model supplies its independently computed held/pending/replay facts.
export function failCurrentInitialLoad<T extends string>(
  gate: T,
  decidesHeldDemand: boolean,
): T | `error` {
  return gate === `loading` && decidesHeldDemand ? `error` : gate
}

export function settleInitialLoadGate<T extends string>(
  gate: T,
  blocked: boolean,
  replayPending: boolean,
): T | `ready` {
  return gate === `loading` && !blocked && !replayPending ? `ready` : gate
}

export type InitialLoadHistory = {
  outcome: `reject` | `fulfill`
  width: number
  firstId: number
  extraRows: number
  message: string
  // This is generator bookkeeping, not a production state. Keeping it in the
  // language lets the shared check enforce constructed outputs in generated
  // units too, where the framework does not retain builder-object identity.
  construction: `random` | `initial rejection` | `initial fulfillment`
}

const fields = {
  width: fc.integer({ min: 1, max: 2 }),
  firstId: fc.integer({ min: -3, max: 3 }),
  extraRows: fc.integer({ min: 0, max: 3 }),
  message: fc.string({ maxLength: 64 }),
}
const arbitrary: fc.Arbitrary<InitialLoadHistory> = fc.oneof(
  fc.record({
    ...fields,
    construction: fc.constant(`random` as const),
    outcome: fc.constantFrom(`reject` as const, `fulfill` as const),
  }),
  fc.record({
    ...fields,
    construction: fc.constant(`initial rejection` as const),
    outcome: fc.constant(`reject` as const),
  }),
  fc.record({
    ...fields,
    construction: fc.constant(`initial fulfillment` as const),
    outcome: fc.constant(`fulfill` as const),
  }),
)

export function initialLoadRows(history: InitialLoadHistory): Array<number> {
  return Array.from({ length: history.width }, (_, i) => history.firstId + i)
}

type InitialLoadExpected = {
  status: string
  preload: InitialLoadSnapshot[`preload`]
  problem: InitialLoadSnapshot[`health`][`error`]
  rows: Array<number>
}

// The history's one pending current load is the only readiness blocker. Its
// failure applies the lifted primary rule; fulfillment removes that blocker.
// Rows come from the finite input source's numeric order, not loaded state.
// Token 1 belongs to the single-Error receiving fixture. The broad owner passes
// its selected load's actual token; no request-serial precedence is promised.
export function modelInitialLoad(
  history: InitialLoadHistory,
  causeToken = 1,
): InitialLoadExpected {
  return {
    status:
      history.outcome === `reject`
        ? failCurrentInitialLoad(`loading`, true)
        : settleInitialLoadGate(`loading`, false, false),
    preload:
      history.outcome === `reject`
        ? { kind: `rejected`, cause: causeToken }
        : { kind: `fulfilled` },
    problem:
      history.outcome === `reject`
        ? { cause: causeToken, errors: [causeToken] }
        : null,
    rows: history.outcome === `reject` ? [] : initialLoadRows(history),
  }
}

const heldState = `a current ordered initial load is held`
const failedState = `a held initial load rejects before initial-query readiness`
const fulfilledState = `a held initial load fulfills before initial-query readiness`
const browserState = `the native fatal initial subset handler runs without process`

function enteredStates(
  history: InitialLoadHistory,
  trace: InitialLoadTrace,
  browser: boolean,
): Array<string> {
  const held = trace.held
  const active = held.loads.filter((load) => !load.aborted)
  const reached =
    held.status === `loading` &&
    held.sourceStatus === `ready` &&
    held.preload.kind === `pending` &&
    active.length === 1 &&
    active[0]!.ordered &&
    active[0]!.limit === history.width &&
    active[0]!.outcome === `pending`
  if (!reached) return []
  const states = [heldState]
  const settled = trace.settled.loads.find(
    (load) => load.serial === active[0]!.serial,
  )
  if (settled?.outcome === `rejected`) states.push(failedState)
  if (settled?.outcome === `fulfilled`) states.push(fulfilledState)
  if (
    browser &&
    history.outcome === `reject` &&
    trace.settled.fatalEntries.some(
      (entry) => entry.fatal && entry.status === `loading` && entry.cause === 1,
    ) &&
    [
      held.environment,
      trace.settled.environment,
      trace.later.environment,
    ].every(
      (environment) =>
        environment.typeofProcess === `undefined` &&
        !environment.processInGlobal &&
        !environment.processOwn &&
        !environment.descriptorPresent,
    )
  )
    states.push(browserState)
  return states
}

/** Public comparison shared by the existing Node prefix and both receivers. */
export function checkInitialLoadSnapshot(
  actual: InitialLoadSnapshot,
  expected: ReturnType<typeof modelInitialLoad>,
  checkpoint: string,
): Verdict {
  return (
    differs(
      checkpoint,
      `initial load status`,
      actual.status,
      expected.status,
    ) ??
    differs(checkpoint, `initial preload`, actual.preload, expected.preload) ??
    differs(checkpoint, `initial load health`, actual.health, {
      status: expected.status,
      error: expected.problem,
      failureReason: null,
    }) ??
    differs(
      checkpoint,
      `initial load source health`,
      {
        status: actual.sourceStatus,
        own: actual.sourceHealth,
        inQuery: actual.querySourceHealth,
      },
      {
        status: `ready`,
        own: { status: `ready`, error: null, failureReason: null },
        inQuery: { status: `ready`, error: null, failureReason: null },
      },
    ) ??
    differs(checkpoint, `initial load rows`, actual.rows, expected.rows) ??
    (expected.status !== `ready`
      ? differs(
          checkpoint,
          `initial load publication`,
          actual.events.some((event) => event.status === `ready`),
          false,
          `a pending or failed initial load must not announce readiness or publish as ready`,
        )
      : undefined) ??
    pass
  )
}

function checkInitialHistory(
  history: InitialLoadHistory,
  observations: ReadonlyArray<Observation>,
  browser: boolean,
): Verdict {
  const expected = modelInitialLoad(history)
  // Judge available public cuts before completeness or cleanup. A driver
  // failure after a wrong ready observation cannot replace that violation.
  for (const { checkpoint, value } of observations) {
    if (
      ![
        `initial load held`,
        `initial load settled`,
        `initial load later`,
      ].includes(checkpoint)
    )
      continue
    const result = checkInitialLoadSnapshot(
      value as InitialLoadSnapshot,
      checkpoint === `initial load held`
        ? {
            status: `loading`,
            preload: { kind: `pending` },
            problem: null,
            rows: [],
          }
        : expected,
      checkpoint,
    )
    if (result.kind === `violation`) return result
  }
  const complete = [
    `initial load held`,
    `initial load settled`,
    `initial load later`,
  ].every((checkpoint) =>
    observations.some((entry) => entry.checkpoint === checkpoint),
  )
  if (!complete)
    return violation(
      `initial load trace`,
      `the public initial-load cuts are incomplete`,
      `initial load observation`,
    )
  const reached = new Set(
    observations
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  const required = [heldState]
  if (history.construction === `initial rejection`) {
    required.push(failedState)
    if (browser) required.push(browserState)
  } else if (history.construction === `initial fulfillment`)
    required.push(fulfilledState)
  for (const state of required)
    if (!reached.has(state))
      return violation(
        `reach`,
        `the generated construction did not enter ${state}`,
        `initial load reach`,
      )
  for (const { checkpoint, value } of observations)
    if (
      checkpoint === `initial load cleanup` &&
      (value as Array<string>).length
    )
      return violation(
        checkpoint,
        `initial-load cleanup failed`,
        `initial load cleanup`,
        { actual: value, expected: [] },
      )
  return pass
}

export function registerInitialLoadOracle(options: {
  id: string
  browser: boolean
  owns: ReadonlyArray<string>
  receive: (history: InitialLoadHistory) => Promise<InitialLoadTrace>
}) {
  const constructions = [
    {
      name: `held current initial rejection`,
      enters: [
        heldState,
        failedState,
        ...(options.browser ? [browserState] : []),
      ],
      build: (generated: InitialLoadHistory): InitialLoadHistory => ({
        ...generated,
        construction: `initial rejection`,
        outcome: `reject`,
      }),
    },
    {
      name: `held current initial fulfillment`,
      enters: [heldState, fulfilledState],
      build: (generated: InitialLoadHistory): InitialLoadHistory => ({
        ...generated,
        construction: `initial fulfillment`,
        outcome: `fulfill`,
      }),
    },
  ]
  oracleProperty({
    id: options.id,
    law: {
      statement: `A current held initial subset load decides the live query's first load and preload, while the source stays ready and healthy.`,
      authority: `ARCHITECTURE.md laws16/17 and source-health-oracle.test.ts demand laws; the primary owner's initial gate projections and cause-identity convention.`,
      limits: `One current ordered demand on a healthy ready source, widths1/2, enough distinct numeric rows, one Error cause, no abort/replay/competing failure. Chromium retains runtime environment access; no unbundled distribution or automatic child-build mutation transport claim. After-ready request errors remain in the broad Node owner.`,
    },
    owns: options.owns,
    histories: {
      arbitrary,
      runs: 60,
      fixedSeeds: [20261202],
      states: [
        heldState,
        failedState,
        fulfilledState,
        ...(options.browser ? [browserState] : []),
      ],
      constructed: constructions,
      fixed: [
        {
          name: `one held first load rejects`,
          history: {
            outcome: `reject`,
            width: 2,
            firstId: 1,
            extraRows: 0,
            message: `initial subset failed`,
            construction: `initial rejection`,
          },
        },
      ],
    },
    model: (history) => modelInitialLoad(history),
    driver: async (history, observe) => {
      const trace = await options.receive(history)
      observe(`initial load held`, trace.held)
      observe(`initial load settled`, trace.settled)
      observe(`initial load later`, trace.later)
      for (const state of enteredStates(history, trace, options.browser))
        observe(`reach`, state)
      // Native diagnostics stay visible without making their text a law.
      observe(`initial load native errors`, trace.nativeErrors)
      observe(`initial load cleanup`, trace.cleanupErrors ?? [])
    },
    check: (history, observations) =>
      checkInitialHistory(history, observations, options.browser),
    calibrations: [
      {
        name: `rejects ready after an initial rejection`,
        history: { constructed: constructions[0]!.name },
        law: `initial load status`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((entry) =>
            entry.checkpoint === `initial load settled`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as InitialLoadSnapshot),
                    status: `ready`,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects fulfilled preload after an initial rejection`,
        history: { constructed: constructions[0]!.name },
        law: `initial preload`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((entry) =>
            entry.checkpoint === `initial load settled`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as InitialLoadSnapshot),
                    preload: { kind: `fulfilled` },
                  },
                }
              : entry,
          ),
      },
      // Remove one obligation at a time. Other reach/public facts survive,
      // so the named difference proves this individual state is required.
      ...constructions.flatMap((construction) =>
        construction.enters.map((state) => ({
          name: `rejects missing ${state} in ${construction.name}`,
          history: { constructed: construction.name },
          law: `initial load reach`,
          difference: `the generated construction did not enter ${state}`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              (entry) =>
                !(entry.checkpoint === `reach` && entry.value === state),
            ),
        })),
      ),
    ],
    timeout: 120_000,
  })
}
