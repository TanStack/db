/**
 * Each Query sync invocation owns its callbacks until its returned cleanup ends
 * them (collection-options-creator.md, Sync Implementation; CleanupFn). A custom
 * SyncConfig wrapper may restart its Query delegate while its own core sync run
 * remains current. The retired delegate must emit no later subset invalidation.
 *
 * ```ts
 * handlers.cleanup() // → ends this Query sync invocation's callbacks
 * querySync(params) // → a new invocation serves the current ordered window
 * // → no invalidation from the retired invocation
 * ```
 *
 * The wrapper here restarts after forwarding a real core commit, before it
 * returns that accepted receipt to Query. Cleanup clears existing timers, but
 * the retired application's continuation can still create a later timer. The
 * replacement receives the same core callbacks and reacquires current demands.
 * This distinguishes Query's invocation lifetime from the outer core lifetime.
 *
 * An independent row list predicts settled windows. The public invalidation
 * event must stay absent during this retirement: the replacement has no earlier
 * result to invalidate. Cleanup may cancel the retired public refetch. A later
 * unchanged refetch of the replacement must fulfill and keep the correct window.
 *
 * Limits: one custom wrapper restart, width one, unique numeric ranks and one
 * inserted/promoted provider head. This does not judge intermediate publication,
 * arbitrary wrappers, provider failures or persisted recovery protocols.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { QueryClient, isCancelledError } from '@tanstack/query-core'
import {
  BTreeIndex,
  createCollection,
  createLiveQueryCollection,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle'
import { queryCollectionOptions } from '../src/query'
import { settle } from './refetch-ordered-prefix-support'
import type { LoadSubsetOptions, SyncConfig, SyncConfigRes } from '@tanstack/db'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

type Row = { id: number; rank: number }
const retiredSyncHistory = fc.record({
  firstId: fc.integer({ min: 0, max: 40 }),
  firstRank: fc.integer({ min: -5, max: 5 }),
  spacing: fc.integer({ min: 1, max: 4 }),
  count: fc.integer({ min: 2, max: 5 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  functionKey: fc.boolean(),
  change: fc.constantFrom(`insert` as const, `promote` as const),
})
type RetiredSyncHistory =
  typeof retiredSyncHistory extends fc.Arbitrary<infer History>
    ? History
    : never
const stateFor = (functionKey: boolean) =>
  `accepted Query frame retired before commit returns with ${functionKey ? `function` : `static`} key`
const requirements = new WeakMap<object, ReadonlyArray<string>>()
let sequence = 0

// These are controlled environment inputs. A fresh row, or the final existing
// row, moves strictly before the old head. All provider requests still return
// their complete exact result; no short-success premise creates the overlap.
function providerRows(history: RetiredSyncHistory): Array<Row> {
  const sign = history.direction === `asc` ? 1 : -1
  return Array.from({ length: history.count }, (_, index) => ({
    id: history.firstId + index,
    rank: history.firstRank + sign * index * history.spacing,
  }))
}
function changedRows(history: RetiredSyncHistory): Array<Row> {
  const rows = providerRows(history)
  const sign = history.direction === `asc` ? 1 : -1
  const head = {
    id:
      history.firstId +
      (history.change === `insert` ? history.count : history.count - 1),
    rank: history.firstRank - sign * history.spacing,
  }
  return [...rows.filter(({ id }) => id !== head.id), head]
}
const firstRow = (rows: ReadonlyArray<Row>, direction: `asc` | `desc`) =>
  [...rows]
    .sort((a, b) => (direction === `asc` ? a.rank - b.rank : b.rank - a.rank))
    .slice(0, 1)

type Outcome = {
  outcome: `fulfilled` | `cancelled` | `rejected`
  error: string | null
}
type Retirement = {
  coreEntries: number
  delegateEntries: number
  acceptedBeforeRetirement: boolean
  sameParams: boolean
  functionKey: boolean
}
type WindowObservation = { rows: Array<Row>; invalidations: number }

async function driveRetiredSync(
  history: RetiredSyncHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const backend = providerRows(history)
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const id = `retired-query-sync-${sequence++}`
  let keyCalls = 0
  const config = queryCollectionOptions<Row>({
    id,
    queryKey: history.functionKey
      ? (options) => {
          keyCalls++
          const demand = getLoadSubsetDemandKey(options)
          return demand === undefined ? [id] : [id, demand]
        }
      : [id],
    queryClient: client,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    queryFn: ({ meta }) => {
      const metadata: unknown = meta
      const options = (
        metadata as { loadSubsetOptions?: LoadSubsetOptions } | undefined
      )?.loadSubsetOptions
      if (options === undefined)
        throw new Error(`The controlled Query provider requires request data`)
      let rows = backend.filter(
        (row) =>
          (!options.where ||
            evaluateReferenceExpression(options.where, row) === true) &&
          (!options.cursor ||
            evaluateReferenceExpression(options.cursor.whereFrom, row) ===
              true),
      )
      if (options.orderBy?.length) {
        const sign =
          options.orderBy[0]!.compareOptions.direction === `desc` ? -1 : 1
        rows = [...rows].sort((a, b) => sign * (a.rank - b.rank))
        if (!options.cursor) rows = rows.slice(options.offset ?? 0)
        rows = rows.slice(0, options.limit)
      }
      return rows.map((row) => ({ ...row }))
    },
  })
  const querySync = config.sync.sync
  const normalize = (
    result: ReturnType<SyncConfig<Row>[`sync`]>,
  ): SyncConfigRes => {
    if (typeof result === `function`) return { cleanup: result }
    if (result) return result
    return {}
  }
  const active = new Set<LoadSubsetOptions>()
  let armed = false
  let coreEntries = 0
  let delegateEntries = 0
  let acceptedBeforeRetirement = false
  let sameParams = false
  let restarting = Promise.resolve()

  // This is a real custom SyncConfig wrapper. It forwards core operations and
  // retains logical demands while its delegate cleans up. Reacquisition waits
  // for that cleanup, then uses the very same callback object. The outer core
  // sync run never ends, so its callback fence cannot retire this old delegate.
  config.sync = {
    ...config.sync,
    sync: (params) => {
      coreEntries++
      let delegate: SyncConfigRes
      let admission: Promise<void> | undefined
      let previousParams: object | undefined
      const enter = (): SyncConfigRes => {
        delegateEntries++
        if (previousParams !== undefined)
          sameParams = previousParams === wrapped
        previousParams = wrapped
        return normalize(querySync(wrapped))
      }
      const wrapped = {
        ...params,
        commit: (signal?: AbortSignal) => {
          const receipt = params.commit(signal)
          if (armed) {
            armed = false
            acceptedBeforeRetirement = receipt === true
            const retired = delegate
            const demands = [...active]
            let resume!: () => void
            admission = new Promise((resolve) => {
              resume = resolve
            })
            // Calling cleanup now retires Query synchronously. In particular,
            // it clears timers before this old commit has returned to Query.
            const cleanup = retired.cleanup?.()
            restarting = Promise.resolve(cleanup).then(async () => {
              delegate = enter()
              resume()
              admission = undefined
              for (const demand of demands)
                if (active.has(demand)) await delegate.loadSubset?.(demand)
            })
            void restarting.catch(() => undefined)
          }
          return receipt
        },
      }
      delegate = enter()
      return {
        loadSubset: (options) => {
          active.add(options)
          if (admission)
            return admission.then(async () => {
              if (active.has(options)) await delegate.loadSubset?.(options)
            })
          return delegate.loadSubset?.(options) ?? true
        },
        unloadSubset: (options) => {
          active.delete(options)
          delegate.unloadSubset?.(options)
        },
        cleanup: () => delegate.cleanup?.(),
      }
    },
  }
  const source = createCollection(config)
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank, history.direction)
      .limit(1),
  )
  let invalidations = 0
  source.on(`loadedSubsets:invalidated`, () => {
    invalidations++
  })
  const window = (): WindowObservation => ({
    rows: live.toArray.map(({ id: rowId, rank }) => ({ id: rowId, rank })),
    invalidations,
  })
  const observeOperation = async (
    checkpoint: string,
    operation: () => Promise<unknown>,
    mayCancel = false,
  ) => {
    try {
      await operation()
    } catch (error) {
      const cancelled =
        mayCancel &&
        (isCancelledError(error) ||
          (typeof error === `object` &&
            error !== null &&
            `name` in error &&
            error.name === `AbortError`))
      observe(checkpoint, {
        outcome: cancelled ? `cancelled` : `rejected`,
        error: String(error),
      } satisfies Outcome)
      if (!cancelled) throw error
      return
    }
    observe(checkpoint, { outcome: `fulfilled`, error: null } satisfies Outcome)
  }
  let primary: { error: unknown } | undefined
  try {
    await observeOperation(`initial preload outcome`, () => live.preload())
    await settle()
    observe(`initial window`, window())
    backend.splice(0, backend.length, ...changedRows(history))
    armed = true
    // Explicit Query cleanup may cancel this exact fetch. Cancellation is an
    // allowed result here; an unrelated failure remains its original error.
    await observeOperation(
      `retired refetch outcome`,
      () => source.utils.refetch({ throwOnError: true }),
      true,
    )
    // The chain also contains this fixture's normalization/admission work.
    // Its failures remain raw; they are not public Query-operation outcomes.
    await restarting
    await settle()
    const retirement: Retirement = {
      coreEntries,
      delegateEntries,
      acceptedBeforeRetirement,
      sameParams,
      functionKey: keyCalls > 0,
    }
    observe(`delegate retirement`, retirement)
    if (
      retirement.coreEntries === 1 &&
      retirement.delegateEntries === 2 &&
      retirement.acceptedBeforeRetirement &&
      retirement.sameParams
    )
      observe(`reach`, stateFor(retirement.functionKey))
    observe(`after delegate replacement`, window())
    await observeOperation(`current refetch outcome`, () =>
      source.utils.refetch({ throwOnError: true }),
    )
    await settle()
    observe(`after current refetch`, window())
    observe(`retired-sync history completed`, true)
  } catch (error) {
    primary = { error }
  }
  // A failed fetch must not move the planned restart into teardown's commits.
  armed = false
  const cleanupFailures: Array<unknown> = []
  // Await work that the wrapper started even when an earlier public operation
  // failed. Keep its failure separate from that operation's original error.
  await restarting.catch((error: unknown) => {
    if (error !== primary?.error) cleanupFailures.push(error)
  })
  for (const cleanup of [() => live.cleanup(), () => source.cleanup()]) {
    try {
      await cleanup()
    } catch (error) {
      cleanupFailures.push(error)
    }
  }
  try {
    client.clear()
  } catch (error) {
    cleanupFailures.push(error)
  }
  if (primary !== undefined) {
    if (cleanupFailures.length)
      throw new AggregateError(
        [primary.error, ...cleanupFailures],
        `retired-sync history and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (cleanupFailures.length)
    throw new AggregateError(cleanupFailures, `retired-sync cleanup failed`)
}

// The model has no Query session counter, timer or ownership machinery. It
// predicts the input relation's first row and the cleanup law's zero retired
// callbacks. Only the deliberately retired public fetch may be cancelled.
const retiredSyncModel = (history: RetiredSyncHistory) => ({
  initial: firstRow(providerRows(history), history.direction),
  current: firstRow(changedRows(history), history.direction),
  invalidations: 0,
})
function checkRetiredSync(
  history: RetiredSyncHistory,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof retiredSyncModel>,
): Verdict {
  for (const observation of observations) {
    if (observation.checkpoint.endsWith(` outcome`)) {
      const outcome = observation.value as Outcome
      if (
        outcome.outcome !== `fulfilled` &&
        !(
          observation.checkpoint === `retired refetch outcome` &&
          outcome.outcome === `cancelled`
        )
      )
        return {
          kind: `violation`,
          law: `Query delegate operation outcome at ${observation.checkpoint}`,
          checkpoint: observation.checkpoint,
          difference: `Successful controlled-provider operations must fulfill; only the deliberately retired fetch may cancel.`,
          values: {
            actual: outcome,
            expected:
              observation.checkpoint === `retired refetch outcome`
                ? `fulfilled or cancelled`
                : `fulfilled`,
          },
        }
    }
    const rows =
      observation.checkpoint === `initial window`
        ? expected.initial
        : observation.checkpoint === `after delegate replacement` ||
            observation.checkpoint === `after current refetch`
          ? expected.current
          : undefined
    if (rows === undefined) continue
    const actual = observation.value as WindowObservation
    if (!isDeepStrictEqual(actual.rows, rows))
      return {
        kind: `violation`,
        law: `Query delegate window at ${observation.checkpoint}`,
        checkpoint: observation.checkpoint,
        difference: `The active delegate must expose its complete current ordered window.`,
        values: { actual: actual.rows, expected: rows },
      }
    if (actual.invalidations !== expected.invalidations)
      return {
        kind: `violation`,
        law: `retired Query sync callback`,
        checkpoint: observation.checkpoint,
        difference: `A retired Query sync invocation invalidated the replacement's current core run.`,
        values: {
          actual: actual.invalidations,
          expected: expected.invalidations,
        },
      }
  }
  const completed = observations.find(
    ({ checkpoint }) => checkpoint === `retired-sync history completed`,
  )
  if (completed === undefined) return { kind: `pass` }
  const requiredCuts = [
    `initial preload outcome`,
    `initial window`,
    `retired refetch outcome`,
    `delegate retirement`,
    `after delegate replacement`,
    `current refetch outcome`,
    `after current refetch`,
  ]
  if (
    requiredCuts.some((cut) => !observations.some((o) => o.checkpoint === cut))
  )
    return {
      kind: `violation`,
      law: `Query delegate observation completeness`,
      checkpoint: completed.checkpoint,
      difference: `The completed wrapper history omitted a public operation or window cut.`,
    }
  const reached = new Set(
    observations.filter((o) => o.checkpoint === `reach`).map((o) => o.value),
  )
  const missing = (requirements.get(history) ?? []).filter(
    (state) => !reached.has(state),
  )
  return missing.length
    ? {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: completed.checkpoint,
        difference: `Missing generated construction states: ${missing.join(`, `)}`,
      }
    : { kind: `pass` }
}

export function registerRetiredSyncHistories(): void {
  oracleProperty({
    id: `query-db.refetch-retired-sync`,
    law: {
      statement: `For every custom wrapper that retires and replaces a Query sync invocation under unchanged core callbacks, the retired invocation emits no later loaded-subsets invalidation and the replacement retains a correct usable ordered window.`,
      authority: `docs/guides/collection-options-creator.md, Sync Implementation: every sync invocation owns callbacks until returned cleanup ends them; CleanupFn in packages/db/src/types.ts; Query Collection guide, explicit cleanup cancels tracked Query keys; query/live/ARCHITECTURE.md, ordered requests and atomic window publication.`,
      limits: `One reentrant custom-wrapper replacement after a visible accepted commit; static/function Query keys, ascending/descending unique numeric ranks, width one and one inserted/promoted head. Settled public cuts only; no intermediate publication, provider-failure, arbitrary-wrapper or persistence-protocol claim.`,
    },
    owns: [
      `src/query.ts#queryCollectionOptions`,
      `src/query-sync.ts`,
      `src/query-extensions.ts`,
    ],
    histories: {
      arbitrary: retiredSyncHistory,
      runs: 25,
      fixedSeeds: [20261124],
      states: [false, true].map(stateFor),
      constructed: [false, true].map((functionKey) => ({
        name: stateFor(functionKey),
        enters: [stateFor(functionKey)],
        build: (history: RetiredSyncHistory): RetiredSyncHistory => {
          const built = { ...history, functionKey }
          requirements.set(built, [stateFor(functionKey)])
          return built
        },
      })),
      fixed: ([`asc`, `desc`] as const).flatMap((direction) =>
        [false, true].map((functionKey) => ({
          name: `${direction} accepted frame retires with ${functionKey ? `function` : `static`} key`,
          history: {
            direction,
            functionKey,
            firstId: 0,
            firstRank: 0,
            spacing: 1,
            count: 3,
            change: `insert` as const,
          },
        })),
      ),
    },
    model: retiredSyncModel,
    driver: driveRetiredSync,
    check: checkRetiredSync,
    calibrations: [
      {
        name: `rejects a failed public refetch before replacement completes`,
        history: { constructed: stateFor(false) },
        law: `Query delegate operation outcome at retired refetch outcome`,
        corrupt: (observations) => {
          const cut = observations.findIndex(
            ({ checkpoint }) => checkpoint === `retired refetch outcome`,
          )
          return observations.slice(0, cut + 1).map((observation) =>
            observation.checkpoint === `retired refetch outcome`
              ? {
                  ...observation,
                  value: { outcome: `rejected`, error: `unexpected failure` },
                }
              : observation,
          )
        },
      },
      {
        name: `rejects a retired invocation's late invalidation`,
        history: { constructed: stateFor(false) },
        law: `retired Query sync callback`,
        corrupt: (observations) =>
          observations.map((observation) =>
            observation.checkpoint === `after delegate replacement`
              ? {
                  ...observation,
                  value: {
                    ...(observation.value as WindowObservation),
                    invalidations: 1,
                  },
                }
              : observation,
          ),
      },
      ...[false, true].map((functionKey) => ({
        name: `rejects missing ${stateFor(functionKey)}`,
        history: { constructed: stateFor(functionKey) },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ],
    timeout: 120_000,
  })
}
