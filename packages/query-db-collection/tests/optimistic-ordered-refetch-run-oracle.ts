import { QueryClient } from '@tanstack/query-core'
import {
  BTreeIndex,
  createCollection,
  createLiveQueryCollection,
  eq,
  whenSyncAccepted,
} from '@tanstack/db'
import { createDeferred } from '../../db/src/deferred.js'
import { queryCollectionOptions } from '../src/query.js'
import { applyPredicates } from '../e2e/query-filter.js'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { atMutationCheckpoint } from '../../db/tests/mutation-confirmation-support'
import { isNarrowRankTieProbe } from './optimistic-ordered-refetch-probe.js'
import { expectedPublicWindow } from './optimistic-ordered-refetch-model-oracle.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type { QueryCollectionConfig } from '../src/query'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { Row } from './optimistic-ordered-refetch-probe.js'
import type { OrderedMutationHistory } from './optimistic-ordered-refetch-model-oracle.js'

type ProviderPhase =
  `initial` | `optimistic` | `held-invalidation` | `handler-refetch`

/**
 * # Does a Query DB refetch preserve an optimistic ordered departure?
 *
 * The public window is the first two inbox rows by descending `at`. An
 * optimistic move from inbox to archive removes its row synchronously, even
 * when only the old two-row prefix is installed. A missing replacement may
 * arrive through a bounded provider request, but its Collection write cannot
 * become public before it applies behind the pending mutation. After the
 * authoritative write and refill, the window matches the backend.
 * A prewrite rejection restores the earlier row; a post-confirmation rejection
 * preserves the server edit. Insertions keep their optimistic head while held.
 * The mutation handler calls `utils.refetch()` after changing the provider,
 * matching the receiving path reported in #2169. A second history applies an
 * earlier ordered reanswer, then adds a new provider head and invalidates the
 * Query while an independent mutation holds the later answer. A permitted
 * report for the earlier applied reanswer starts a bounded repair at that cut. The
 * repair preserves the immediate optimistic publication, and the final
 * window follows the backend edit and the handler's confirmation.
 * CRUD, fulfilled void/legacy returns and rejection before/after confirmation
 * use the same window model. Source publication may need ordered repair after
 * handler settlement; the final cut drains actual public application and
 * acquisition obligations and the fixture's host reactions before comparing
 * the observed window with the model.
 *
 * The reference is the plain remote row ledger and filter/sort/slice below.
 * The real QueryClient and queryCollectionOptions adapter receive each request
 * through their public API. The backend applies LoadSubsetOptions, while the
 * assertions compare public live-query rows and callback snapshots at the
 * immediate, held-refetch, and settled checkpoints. The backend evaluator is
 * only driver wiring: it never computes the expected window.
 */
export const orderedMutationHistories: Array<OrderedMutationHistory> = (
  [`insert`, `update`, `delete`] as const
).flatMap((operation) =>
  (
    [
      `fulfilled-void`,
      `fulfilled-legacy`,
      `reject-before-write`,
      `reject-after-write`,
    ] as const
  ).flatMap((ending) =>
    [false, true].map((reportDuringHold) => ({
      operation,
      ending,
      reportDuringHold,
    })),
  ),
)
// Poll an observation cut without making its timing part of the comparison.
// The trial and its failure have the same behavior in Node and the browser.
async function waitForCut(check: () => void): Promise<void> {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      check()
      return
    } catch (error) {
      if (Date.now() >= deadline) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export async function driveOptimisticOrderedRefetch(
  history: OrderedMutationHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { operation, ending, reportDuringHold } = history
  const failure = new Error(`ordered handler failure`)
  let handlerConfirmed = false
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  // The fixture supplies synchronous provider answers and has no polling,
  // retries, or GC timers. Track actual public demand and application promises;
  // settlement is observed after these obligations and host reactions drain,
  // independently of whether the public rows agree with the model.
  const pending = new Set<Promise<void>>()
  let activity = 0
  const stopQueryActivity = queryClient
    .getQueryCache()
    .subscribe(() => activity++)
  const trackWork = (result: true | Promise<void>) => {
    activity++
    if (result === true) return
    pending.add(result)
    const settled = () => {
      pending.delete(result)
      activity++
    }
    void result.then(settled, settled)
  }
  const remote: Array<Row> = [-1, 0, 1, 2, 3, 4].map((id) => ({
    id,
    folder: id === 4 ? `archive` : `inbox`,
    at: id,
  }))
  const persistence = createDeferred<void>()
  let providerPhase: ProviderPhase = `initial`
  const requests: Array<{
    options: LoadSubsetOptions
    ids: Array<number>
    phase: ProviderPhase
  }> = []
  const handler = async ({
    collection,
  }: Pick<
    Parameters<NonNullable<QueryCollectionConfig<Row>[`onUpdate`]>>[0],
    `collection`
  >) => {
    await persistence.promise
    if (ending === `reject-before-write`) throw failure
    if (operation === `insert`) remote.push({ id: 5, folder: `inbox`, at: 5 })
    else if (operation === `delete`)
      remote.splice(
        remote.findIndex(({ id }) => id === 3),
        1,
      )
    else remote.find(({ id }) => id === 3)!.folder = `archive`
    providerPhase = `handler-refetch`
    await collection.utils.refetch()
    handlerConfirmed = true
    if (ending === `reject-after-write`) throw failure
    return ending === `fulfilled-legacy` ? { refetch: false } : undefined
  }
  const runtimeHandler = handler as unknown as (
    params: Parameters<typeof handler>[0],
  ) => Promise<void>
  let unsubscribe: (() => void) | undefined
  let verdict: Promise<unknown> | undefined
  let cleanupSource: (() => Promise<void>) | undefined
  let cleanupLive: (() => Promise<void>) | undefined
  let cleanupEarlierWindow: (() => Promise<void>) | undefined
  await withOracleCleanup(async () => {
    let reportAppliedAnswer!: () => void
    let heldHead: number | undefined
    let laterAnswer: { accepted: boolean; applied: boolean } | undefined
    const config = queryCollectionOptions<Row>({
      id: `optimistic-query-refetch`,
      queryKey: [`optimistic-query-refetch`],
      queryClient,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      queryFn: ({ meta }) => {
        const options = meta?.loadSubsetOptions ?? {}
        const rows = applyPredicates(remote, options).map((row) => ({
          ...row,
        }))
        requests.push({
          options,
          ids: rows.map(({ id }) => id),
          phase: providerPhase,
        })
        return rows
      },
      // JavaScript legacy results remain runtime inputs; TypeScript admission
      // is judged separately by the generated handler type owner.
      onInsert: runtimeHandler,
      onUpdate: runtimeHandler,
      onDelete: runtimeHandler,
    })
    const source = createCollection({
      ...config,
      sync: {
        ...config.sync,
        sync: (operations) => {
          reportAppliedAnswer = operations.invalidateLoadedSubsets
          let writesHead = false
          const result = config.sync.sync({
            ...operations,
            begin: (...args) => {
              writesHead = false
              operations.begin(...args)
            },
            write: (change) => {
              if (change.type === `insert` && change.value.id === heldHead)
                writesHead = true
              operations.write(change)
            },
            commit: (...args) => {
              const containsHead = writesHead
              const applied = operations.commit(...args)
              trackWork(applied)
              if (containsHead) {
                laterAnswer = {
                  accepted: whenSyncAccepted(applied) === true,
                  applied: applied === true,
                }
              }
              return applied
            },
            // The chosen history supplies one permitted report at its exact
            // cut. Automatic reports would give the core receiver another cause.
            invalidateLoadedSubsets: reportDuringHold
              ? () => undefined
              : operations.invalidateLoadedSubsets,
          })
          if (!result || typeof result === `function` || !result.loadSubset)
            return result
          const loadSubset = result.loadSubset
          return {
            ...result,
            loadSubset: (options) => {
              const loaded = loadSubset(options)
              trackWork(loaded)
              return loaded
            },
          }
        },
      },
    })
    cleanupSource = () => source.cleanup()
    source.createIndex((row) => row.at, { indexType: BTreeIndex })
    let reports = 0
    let requestCountAtReport = 0
    source.on(`loadedSubsets:invalidated`, () => {
      reports++
      requestCountAtReport = requests.length
    })
    const live = createLiveQueryCollection({
      query: (q) =>
        q
          .from({ row: source })
          .where(({ row }) => eq(row.folder, `inbox`))
          .orderBy(({ row }) => row.at, `desc`)
          .limit(2),
    })
    cleanupLive = () => live.cleanup()
    const publicIds = () => live.toArray.map(({ id }) => id)
    const publications: Array<Array<number>> = []
    await live.preload()
    observe(`initial`, publicIds())
    observe(`installed`, source.toArray.map(({ id }) => id).sort())
    const subscription = live.subscribeChanges(
      () => publications.push(publicIds()),
      { includeInitialState: true },
    )
    unsubscribe = () => subscription.unsubscribe()
    if (reportDuringHold) {
      // A different ordered page provides the eligible reason. Moving its
      // end cannot change the inbox's established prefix or optimistic cut.
      const earlierWindow = createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .where(({ row }) => eq(row.folder, `archive`))
          .orderBy(({ row }) => row.at, `desc`)
          .limit(1),
      )
      cleanupEarlierWindow = () => earlierWindow.cleanup()
      await earlierWindow.preload()
      remote.find(({ id }) => id === 4)!.at = 4.5
      await source.utils.refetch()
      observe(`earlier applied page end`, source.base.get(4)?.at)
    }
    publications.length = 0

    const initialRequests = requests.length
    providerPhase = `optimistic`
    const transaction =
      operation === `insert`
        ? source.insert({ id: 5, folder: `inbox`, at: 7 })
        : operation === `delete`
          ? source.delete(3)
          : source.update(3, (draft) => {
              draft.folder = `archive`
            })
    verdict = transaction.when(`settled`).then(
      () => undefined,
      (error: unknown) => error,
    )
    observe(`optimistic`, publicIds())
    observe(
      `optimistic-publications`,
      publications.map((ids) => [...ids]),
    )
    observe(`cut optimistic`, true)

    if (operation !== `insert`) {
      await waitForCut(() => {
        if (
          !requests
            .slice(initialRequests)
            .some(
              ({ options, ids }) =>
                options.orderBy?.[0]?.compareOptions.direction === `desc` &&
                options.limit !== undefined &&
                options.limit <= 4 &&
                ids.includes(1),
            )
        )
          throw new Error(`the held departure did not request a bounded refill`)
      })
      observe(`cut bounded-refill`, true)
    }
    for (const { options, ids } of requests.filter(
      ({ phase }) => phase === `optimistic`,
    )) {
      const orderedPage =
        options.orderBy?.[0]?.compareOptions.direction === `desc` &&
        options.limit !== undefined &&
        options.limit <= 4
      const rankTieProbe = isNarrowRankTieProbe(options, remote)
      observe(`optimistic-request`, {
        orderedOrTie: orderedPage || rankTieProbe,
        archiveIncluded: ids.includes(4),
      })
    }
    observe(`held-optimistic`, publicIds())
    observe(
      `held-publications`,
      publications.map((ids) => [...ids]),
    )

    if (reportDuringHold) {
      const head = operation === `insert` ? 6 : 5
      heldHead = head
      remote.push({ id: head, folder: `inbox`, at: head })
      providerPhase = `held-invalidation`
      await queryClient.invalidateQueries({
        queryKey: [`optimistic-query-refetch`],
      })
      observe(`later answer before report`, {
        accepted: laterAnswer?.accepted,
        applied: laterAnswer?.applied,
        held: transaction.state === `persisting`,
        headApplied: source.base.has(head),
      })
      reportAppliedAnswer()
      await waitForCut(() => {
        if (reports !== 1)
          throw new Error(`expected the earlier answer's report`)
        if (
          !requests
            .slice(requestCountAtReport)
            .some(
              ({ options, ids, phase }) =>
                phase === `held-invalidation` &&
                options.orderBy?.[0]?.compareOptions.direction === `desc` &&
                options.limit !== undefined &&
                options.limit <= 4 &&
                ids.includes(head),
            )
        )
          throw new Error(`the report did not request a bounded refill`)
      })
      observe(`reported-optimistic`, publicIds())
      observe(
        `reported-publications`,
        publications.map((ids) => [...ids]),
      )
      observe(`cut held-report`, true)
    }

    persistence.resolve()
    const actualError = await atMutationCheckpoint(
      verdict,
      `ordered handler settlement`,
    )
    observe(
      `handler-error-identity`,
      actualError === (ending.startsWith(`reject`) ? failure : undefined),
    )
    observe(`transaction-state`, transaction.state)
    if (ending !== `reject-before-write`) {
      observe(`handler-confirmed`, handlerConfirmed)
      observe(`cut handler-confirmation`, true)
    }
    if (
      !reportDuringHold &&
      operation !== `insert` &&
      ending !== `reject-before-write`
    ) {
      observe(
        `handler-refill`,
        requests.some(
          ({ phase, ids }) =>
            phase === `handler-refetch` && ids.includes(1) && !ids.includes(3),
        ),
      )
    }
    // Every admitted source result and subset acquisition joins the cut.
    // A host task drains native Promise, Query notification, and graph reactions
    // in this fixture. Repeat if those reactions start or settle more work.
    // This is a quiescent fixture observation, not a time-to-correctness law.
    for (;;) {
      await Promise.allSettled([...pending])
      const beforeDrain = activity
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (
        beforeDrain === activity &&
        pending.size === 0 &&
        queryClient.isFetching() === 0 &&
        !source.isLoadingSubset &&
        !live.isLoadingSubset
      )
        break
    }
    observe(`settled`, publicIds())
    observe(`settled-publication`, publications.at(-1))
    observe(`cut settled-fixed-point`, true)
  }, [
    () => persistence.resolve(),
    () =>
      verdict && atMutationCheckpoint(verdict, `ordered cleanup settlement`),
    () => unsubscribe?.(),
    () => cleanupLive?.(),
    () => cleanupEarlierWindow?.(),
    () => cleanupSource?.(),
    () => queryClient.clear(),
    () => stopQueryActivity(),
  ])
}

// Recompute the original immediate and settled windows from the authored
// operation and handler ending. Request shapes stay observations of the real
// adapter; they do not decide the independent row ledger.
export function modelOrderedMutation(history: OrderedMutationHistory) {
  const { operation, ending, reportDuringHold } = history
  const remote: Array<Row> = [-1, 0, 1, 2, 3, 4].map((id) => ({
    id,
    folder: id === 4 ? `archive` : `inbox`,
    at: id,
  }))
  const installed = remote
    .filter((row) => expectedPublicWindow(remote).includes(row.id))
    .map((row) => ({ ...row }))
  const optimisticRows =
    operation === `insert`
      ? [...installed, { id: 5, folder: `inbox` as const, at: 7 }]
      : operation === `delete`
        ? installed.filter(({ id }) => id !== 3)
        : installed.map((row) =>
            row.id === 3 ? { ...row, folder: `archive` as const } : row,
          )
  const immediate = expectedPublicWindow(optimisticRows)
  const initial = expectedPublicWindow(remote)
  if (reportDuringHold) {
    const head = operation === `insert` ? 6 : 5
    remote.push({ id: head, folder: `inbox`, at: head })
  }
  if (ending !== `reject-before-write`) {
    if (operation === `insert`) remote.push({ id: 5, folder: `inbox`, at: 5 })
    else if (operation === `delete`)
      remote.splice(
        remote.findIndex(({ id }) => id === 3),
        1,
      )
    else remote.find(({ id }) => id === 3)!.folder = `archive`
  }
  const settled = expectedPublicWindow(remote)
  return {
    initial,
    installed: [2, 3],
    optimistic: immediate,
    'optimistic-publications': [immediate],
    'cut optimistic': true,
    ...(operation !== `insert` ? { 'cut bounded-refill': true } : {}),
    'held-optimistic': immediate,
    'held-publications': immediate,
    ...(reportDuringHold
      ? {
          'earlier applied page end': 4.5,
          'later answer before report': {
            accepted: true,
            applied: false,
            held: true,
            headApplied: false,
          },
          'reported-optimistic': immediate,
          'reported-publications': [immediate],
          'cut held-report': true,
        }
      : {}),
    'handler-error-identity': true,
    'transaction-state': ending.startsWith(`reject`) ? `failed` : `completed`,
    ...(ending !== `reject-before-write`
      ? { 'handler-confirmed': true, 'cut handler-confirmation': true }
      : {}),
    ...(!reportDuringHold &&
    operation !== `insert` &&
    ending !== `reject-before-write`
      ? { 'handler-refill': true }
      : {}),
    settled,
    'settled-publication': settled,
    'cut settled-fixed-point': true,
  }
}
// These observations contain only row IDs, booleans, strings, and records
// whose field order is authored in the shared driver and model.
function differs(
  checkpoint: string,
  law: string,
  actual: unknown,
  expected: unknown,
): Verdict | undefined {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return undefined
  return {
    kind: `violation`,
    checkpoint,
    law,
    difference: `the observed value differs from the owed value`,
    values: { actual, expected },
  }
}

export function checkOrderedMutationTrace(
  _history: OrderedMutationHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOrderedMutation>,
): Verdict {
  const owed: Readonly<Record<string, unknown>> = expected
  const seen = new Set<string>()
  for (const observation of trace) {
    if (observation.checkpoint === `optimistic-request`) {
      const verdict = differs(
        observation.checkpoint,
        `bounded optimistic refill`,
        observation.value,
        { orderedOrTie: true, archiveIncluded: false },
      )
      if (verdict) return verdict
    } else if (observation.checkpoint === `held-publications`) {
      const snapshots = observation.value as Array<Array<number>>
      seen.add(observation.checkpoint)
      for (const ids of snapshots) {
        const verdict = differs(
          observation.checkpoint,
          `optimistic publication`,
          ids,
          expected.optimistic,
        )
        if (verdict) return verdict
      }
    } else {
      const verdict = differs(
        observation.checkpoint,
        `ordered mutation`,
        observation.value,
        owed[observation.checkpoint],
      )
      if (verdict) return verdict
      seen.add(observation.checkpoint)
    }
  }
  return (
    differs(
      `complete ordered mutation`,
      `ordered mutation`,
      [...seen].sort(),
      Object.keys(expected).sort(),
    ) ?? { kind: `pass` }
  )
}
