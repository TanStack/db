/**
 * # When does a public refetch settle?
 *
 * This oracle owns when Query Collection's public refetch settles, checked on
 * promise outcomes, public rows, publications, exact error identities and
 * work through real QueryClient and Collection paths. It owns
 * `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * collection.utils.refetch() // → fulfills after its exact accepted application, including a valid empty result
 *                            // → rejects, when the successful Query result has an invalid shape
 *                            // → stays pending until the replacement applies, when its result is deferred
 *                            // → is cancelled, when cleanup retires it while deferred
 *                            // → settles at the fetch boundary, when called inside a mutation handler
 * ```
 *
 * A successful admitted result has an explicit applied, rejected or cancelled
 * terminal outcome. Deferring a result is not terminal: its caller waits for
 * the replacement. Outside an active mutation phase, successful public refetch
 * waits for its exact accepted application obligations, including a nested
 * reentrant receipt. Handler-phase refetch uses the fetch boundary so the
 * handler can settle, and later application failure is recorded separately.
 * Authority: Query guide, Controlling Refetch Behavior, and the ownership
 * oracle's original result-settlement and call-obligation contracts.
 *
 * The existing reducers compute expectations independently of the drivers.
 * These finite histories retain the original empty, invalid, recovered,
 * deferred, cleanup, overlapping-barrier and reentry cuts. Drivers record
 * promise outcomes, public rows, publications, exact error identities and work
 * through real QueryClient and Collection paths. Persistence is controlled;
 * this file makes no native-host or arbitrary retry claim.
 */
import { QueryObserver, hashKey, isCancelledError } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import { afterEach, vi } from 'vitest'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'

import { withOracleCleanup } from '../../db/tests/oracle-cleanup.js'
import { createDeferred } from '../../db/src/deferred.js'
import { queryCollectionOptions } from '../src/query.js'
import { InvalidQueryResultError } from '../src/errors.js'
import { createInMemorySyncMetadataApi } from './query-persistence-harness.js'
import {
  advanceResultSettlementModel,
  createRefetchCallSettlementModel,
  observeExplicitRefetchApplication,
  observeHandlerRefetchBoundary,
  observeRefetchCallSettlement,
  reduceExplicitRefetchApplication,
  reduceHandlerRefetchBoundary,
  reduceRefetchCallSettlement,
  startResultSettlementModel,
} from './ownership-model-oracle'
import {
  cleanups,
  createOwnershipFixture,
  createQueryClient,
  reportedError,
  rows,
  runCleanups,
  shared,
} from './ownership-lifecycle-support.js'
import type * as QuerySyncModule from '../src/query-sync.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'
import type {
  ExplicitRefetchApplicationModel,
  HandlerRefetchBoundaryModel,
  PublicRefetchObservation,
  RefetchApplicationOutcome,
  ResultSettlementModelAction,
  ResultSettlementModelState,
} from './ownership-model-oracle'
import type { Item } from './ownership-lifecycle-support.js'

function diagnosticField(
  error: unknown,
  field: 'name' | 'message',
): string | undefined {
  if (typeof error !== 'object' || error === null || !(field in error))
    return undefined
  const value = (error as Record<string, unknown>)[field]
  return typeof value === 'string' ? value : undefined
}
afterEach(runCleanups)
type RecordFact = (checkpoint: string, value: unknown) => void

/** Wait for a production boundary without computing an expected row. If the
 * boundary does not arrive, record the last fact and return; the property's
 * check identifies that cut rather than losing the mismatch to a setup error. */
async function boundary(test: () => boolean): Promise<boolean> {
  for (let turn = 0; turn < 200; turn++) {
    if (test()) return true
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  return test()
}

/** Domain checks retain every observation cut in the old driver. No expected
 * value is recorded by a production callback: models build the owed facts
 * from authored history data, and this check compares the ordered trace. */
function checkCuts(
  actual: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
  law: string,
): Verdict {
  for (let i = 0; i < expected.length; i++) {
    const wanted = expected[i]!
    const got = actual[i]
    if (!got)
      return violation(
        wanted.checkpoint,
        'the promised observation cut was not reached',
        law,
      )
    const difference = differs(wanted.checkpoint, law, got, wanted)
    if (difference) return difference
  }
  return differs('trace-length', law, actual.length, expected.length) ?? pass
}

async function observeBoundary<T>(
  observe: RecordFact,
  checkpoint: string,
  read: () => T,
  ready: (value: T) => boolean,
): Promise<boolean> {
  const reached = await boundary(() => ready(read()))
  observe(checkpoint, read())
  return reached
}
async function settle<T>(
  promise: PromiseLike<T>,
): Promise<
  { outcome: 'resolved'; value: T } | { outcome: 'rejected'; error: unknown }
> {
  try {
    return { outcome: 'resolved', value: await promise }
  } catch (error) {
    return { outcome: 'rejected', error }
  }
}
/** The same result-settlement reducer judges every original public outcome.
 * This projection is the old checker's promised answer, without a Vitest
 * assertion. Call, publication, diagnostics, and work remain separate facts. */
function owedPublic(
  state: ResultSettlementModelState,
  id: string,
): PublicRefetchObservation {
  const operation = state.get(id)
  if (!operation) throw Error('Unknown authored public refetch')
  if (operation.phase !== 'terminal') return { settled: false }
  return operation.outcome === 'applied'
    ? {
        settled: true,
        outcome: 'fulfilled',
        ...(operation.rowCount === undefined
          ? {}
          : { rowCount: operation.rowCount }),
      }
    : { settled: true, outcome: 'rejected' }
}
function resultAfter(
  operation: string,
  result: 'applicable' | 'invalid-shape',
  rowCount?: 0 | 1,
  deferOn?: string,
): ResultSettlementModelState {
  return advanceResultSettlementModel(startResultSettlementModel(operation), {
    type: 'query-succeeded',
    operation,
    result,
    ...(rowCount === undefined ? {} : { rowCount }),
    ...(deferOn ? { deferOn } : {}),
  })
}
function resultFact(
  state: ResultSettlementModelState,
  id: string,
): Observation {
  return { checkpoint: 'public:' + id, value: owedPublic(state, id) }
}
const fact = (checkpoint: string, value: unknown): Observation => ({
  checkpoint,
  value,
})
function emptySettlementModel(): Array<Observation> {
  return [
    resultFact(resultAfter('empty-result', 'applicable', 0), 'empty-result'),
  ]
}
function deferredSettlementModel(): Array<Observation> {
  let model = resultAfter('deferred-result', 'applicable', 1, 'barrier-a')
  const expected = [
    fact('fetch-calls:2', 2),
    resultFact(model, 'deferred-result'),
    fact('held-name', 'Initial'),
    fact('fetch-calls:3', 3),
  ]
  model = advanceResultSettlementModel(model, {
    type: 'refresh-succeeded',
    barrier: 'barrier-a',
    result: 'applicable',
    rowCount: 1,
  })
  return [
    ...expected,
    resultFact(model, 'deferred-result'),
    fact('replacement-name', 'Replacement'),
  ]
}
function cleanupSettlementModel(): Array<Observation> {
  const model = advanceResultSettlementModel(
    resultAfter('deferred-cleanup', 'applicable', 1, 'barrier-a'),
    { type: 'retire' },
  )
  return [
    fact('fetch-calls:2', 2),
    resultFact(model, 'deferred-cleanup'),
    fact('cancelled-error', true),
  ]
}
function recoveredSettlementModel(): Array<Observation> {
  let model = resultAfter('invalid', 'invalid-shape')
  model = advanceResultSettlementModel(model, {
    type: 'start-refetch',
    operation: 'recovered',
  })
  model = advanceResultSettlementModel(model, {
    type: 'query-succeeded',
    operation: 'recovered',
    result: 'applicable',
  })
  return [
    fact('initial-load-error', true),
    fact('recovery-work', { queryCalls: 2, scanCalls: 1 }),
    resultFact(model, 'recovered'),
    fact('recovered-name', 'Recovered'),
  ]
}
function eagerRecoveredSettlementModel(): Array<Observation> {
  let model = resultAfter('invalid', 'invalid-shape')
  model = advanceResultSettlementModel(model, {
    type: 'start-refetch',
    operation: 'recovered',
  })
  model = advanceResultSettlementModel(model, {
    type: 'query-succeeded',
    operation: 'recovered',
    result: 'applicable',
    rowCount: 1,
  })
  return [
    fact('initial-load-error', true),
    fact('initial-error-status', { status: 'error', errorDefined: true }),
    fact('fetch-calls:2', 2),
    resultFact(model, 'recovered'),
    fact('recovery-error', undefined),
    fact('recovered-state', {
      status: 'error',
      errorDefined: true,
      name: 'Recovered',
    }),
  ]
}
function retainedInvalidSettlementModel(): Array<Observation> {
  return [
    fact('initial-work', { queryCalls: 1, scanCalls: 1 }),
    fact('fetch-calls:2', 2),
    resultFact(
      resultAfter('retained-invalid-result', 'invalid-shape'),
      'retained-invalid-result',
    ),
    fact('invalid-error', true),
  ]
}
function overlappingDeferralModel(): Array<Observation> {
  let model = new Map() as ResultSettlementModelState
  const step = (action: ResultSettlementModelAction) => {
    model = advanceResultSettlementModel(model, action)
  }
  step({ type: 'start-refetch', operation: 'first' })
  step({
    type: 'query-succeeded',
    operation: 'first',
    result: 'applicable',
    rowCount: 1,
    deferOn: 'barrier-a',
  })
  const expected = [
    fact('first-skipped', {
      queryCalls: 2,
      data: [{ ...shared, name: 'Skipped A' }],
    }),
  ]
  step({ type: 'start-refetch', operation: 'second' })
  step({
    type: 'query-succeeded',
    operation: 'second',
    result: 'applicable',
    rowCount: 1,
    deferOn: 'barrier-b',
  })
  expected.push(
    fact('second-skipped', {
      queryCalls: 3,
      data: [{ ...shared, name: 'Skipped B' }],
    }),
    fact('fetch-calls:4', 4),
  )
  step({
    type: 'refresh-succeeded',
    barrier: 'barrier-a',
    result: 'applicable',
    rowCount: 1,
    deferOn: 'barrier-b',
  })
  expected.push(
    resultFact(model, 'first'),
    resultFact(model, 'second'),
    fact('held-name', 'Initial'),
    fact('fetch-calls:5', 5),
  )
  step({
    type: 'refresh-succeeded',
    barrier: 'barrier-b',
    result: 'applicable',
    rowCount: 1,
  })
  return [
    ...expected,
    resultFact(model, 'first'),
    resultFact(model, 'second'),
    fact('replacement-name', 'Replacement'),
  ]
}
function independentSettlementModel(): Array<Observation> {
  let model = resultAfter('old', 'applicable', 1, 'barrier-a')
  model = advanceResultSettlementModel(model, {
    type: 'start-refetch',
    operation: 'fresh',
  })
  model = advanceResultSettlementModel(model, {
    type: 'query-succeeded',
    operation: 'fresh',
    result: 'applicable',
    rowCount: 1,
  })
  return [
    fact('old-skipped', {
      queryCalls: 2,
      data: [{ ...shared, name: 'Skipped' }],
    }),
    fact('fresh-applied', { queryCalls: 3, name: 'Fresh' }),
    resultFact(model, 'old'),
    resultFact(model, 'fresh'),
  ]
}
function applicationFailureModel(h: {
  throwOnError: boolean
}): Array<Observation> {
  let model: ExplicitRefetchApplicationModel = {
    calls: new Map(),
    publicValues: new Map([['query', 'Initial']]),
  }
  model = reduceExplicitRefetchApplication(model, {
    type: 'start-call',
    callId: 1,
    resultIds: ['query'],
    throwOnError: h.throwOnError,
  })
  model = reduceExplicitRefetchApplication(model, {
    type: 'accept-result',
    callId: 1,
    resultId: 'query',
    value: 'Invalid',
  })
  model = reduceExplicitRefetchApplication(model, {
    type: 'reject-application',
    callId: 1,
    resultId: 'query',
  })
  const outcome = observeExplicitRefetchApplication(model, 1)
  return [
    fact(
      'refetch-return',
      h.throwOnError
        ? { outcome: 'rejected', expectedError: true }
        : { outcome: 'resolved', length: 1 },
    ),
    fact('application-outcome', outcome.refetch),
    fact('explicit-refetch', outcome),
  ]
}
function handlerFailureModel(): Array<Observation> {
  let model: HandlerRefetchBoundaryModel = {
    fetch: 'pending',
    application: 'unaccepted',
    throwOnError: true,
  }
  model = reduceHandlerRefetchBoundary(model, { type: 'accept-application' })
  model = reduceHandlerRefetchBoundary(model, {
    type: 'settle-fetch',
    outcome: 'fulfilled',
  })
  model = reduceHandlerRefetchBoundary(model, {
    type: 'settle-application',
    outcome: 'rejected',
  })
  return [
    fact('application-error-recorded', true),
    fact('handler-boundary', observeHandlerRefetchBoundary(model)),
  ]
}
function reentrantSettlementModel(
  receiptOutcome: 'fulfilled' | 'rejected',
): Array<Observation> {
  let model = createRefetchCallSettlementModel(['query'], true)
  model = reduceRefetchCallSettlement(model, {
    type: 'accept-application',
    queryId: 'query',
    applicationId: 'reentrant-application',
  })
  model = reduceRefetchCallSettlement(model, {
    type: 'settle-fetch',
    queryId: 'query',
    outcome: 'fulfilled',
  })
  const publication = [
    [{ type: 'update', name: 'Updated', previousName: 'Initial' }],
  ]
  const expected = [
    fact('reentered', true),
    fact('nested-commits', 1),
    fact('fetch-calls:2', 2),
    fact('refetch-pending', observeRefetchCallSettlement(model).refetch),
    fact('held-publications', publication),
    fact(
      'refetch-return',
      receiptOutcome === 'fulfilled'
        ? { outcome: 'resolved', length: 1 }
        : { outcome: 'rejected', expectedError: true },
    ),
  ]
  model = reduceRefetchCallSettlement(model, {
    type: 'settle-application',
    applicationId: 'reentrant-application',
    outcome: receiptOutcome,
  })
  return [
    ...expected,
    fact('refetch-terminal', observeRefetchCallSettlement(model).refetch),
    fact('applied-name', 'Updated'),
    fact('terminal-publications', publication),
  ]
}

function invalidResultModel(h: { diagnostic: string }) {
  return {
    settlement: owedPublic(
      resultAfter('invalid-result', 'invalid-shape'),
      'invalid-result',
    ),
    diagnostic: h.diagnostic,
  }
}
function invalidResultCheck(
  _h: unknown,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof invalidResultModel>,
): Verdict {
  const outcome = trace[0]
  const failed = differs(
    'public:invalid-result',
    'public result settlement',
    outcome,
    { checkpoint: 'public:invalid-result', value: expected.settlement },
  )
  if (failed) return failed
  const diagnostics = trace[1]
  if (diagnostics?.checkpoint !== 'invalid-diagnostics')
    return violation(
      'invalid-diagnostics',
      'invalid-result diagnostics were not observed',
      'public result settlement',
    )
  const observed = diagnostics.value as {
    invalidClass: boolean
    rejectionMessage?: string
    rows: Array<string>
    consoleCalls: Array<{
      context: unknown
      errorName?: string
      errorMessage?: string
    }>
  }
  const call = observed.consoleCalls[0]
  return (
    differs(
      'invalid-diagnostics',
      'public result settlement',
      {
        invalidClass: observed.invalidClass,
        messageHasDiagnostic: observed.rejectionMessage?.includes(
          expected.diagnostic,
        ),
        rows: observed.rows,
        consoleCount: observed.consoleCalls.length,
        consolePrefix:
          typeof call?.context === 'string' &&
          call.context.includes('[QueryCollection] Error applying query'),
        consoleErrorName: call?.errorName,
        consoleErrorMessage: call?.errorMessage?.includes(
          '@tanstack/query-db-collection: queryFn must return an array of objects',
        ),
      },
      {
        invalidClass: true,
        messageHasDiagnostic: true,
        rows: [shared.id],
        consoleCount: 1,
        consolePrefix: true,
        consoleErrorName: 'InvalidQueryResultError',
        consoleErrorMessage: true,
      },
    ) ?? pass
  )
}
oracleProperty({
  id: 'query-db.ownership.application-failure',
  law: {
    statement: 'settles an application failure with throwOnError=$throwOnError',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{ throwOnError: true }, { throwOnError: false }],
  model: applicationFailureModel,
  driver: async ({ throwOnError }: { throwOnError: boolean }, observe) => {
    try {
      const initial = { ...shared, name: `Initial` }
      const invalid = { ...shared, name: `Invalid` }
      const applicationError = new Error(`Explicit refetch application failed`)
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([invalid])
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id: `explicit-refetch-application-failure-${throwOnError}`,
          queryClient,
          queryKey: [`explicit-refetch-application-failure`, throwOnError],
          queryFn,
          getKey: (item) => {
            if (item.name === invalid.name) throw applicationError
            return item.id
          },
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        consoleError.mockRestore()
        await collection.cleanup()
        queryClient.clear()
      })
      await collection.stateWhenReady()

      let actualOutcome: RefetchApplicationOutcome
      const refetch = collection.utils.refetch({ throwOnError })
      if (throwOnError) {
        const result = await settle(refetch)
        observe('refetch-return', {
          outcome: result.outcome,
          expectedError:
            result.outcome === 'rejected' && result.error === applicationError,
        })
        actualOutcome = result.outcome
      } else {
        const result = await settle(refetch)
        observe(
          'refetch-return',
          result.outcome === 'resolved'
            ? { outcome: result.outcome, length: result.value.length }
            : { outcome: result.outcome, expectedError: false },
        )
        actualOutcome = result.outcome
      }
      observe('application-outcome', actualOutcome)
      observe('explicit-refetch', {
        publicValues: { query: collection.get(shared.id)?.name },
        refetch: actualOutcome,
        ...(actualOutcome === `resolved`
          ? { resultOrder: [`query`] }
          : undefined),
      })
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.handler-failure',
  law: {
    statement:
      'records a handler-phase application failure after fetch settlement',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: handlerFailureModel,
  driver: async (_history, observe) => {
    try {
      const initial = { ...shared, name: `Initial` }
      const invalid = { ...shared, name: `Invalid` }
      const applicationError = new Error(`Handler application failed`)
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([invalid])
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      let handlerOutcome: RefetchApplicationOutcome = `pending`
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id: `handler-refetch-application-failure`,
          queryClient,
          queryKey: [`handler-refetch-application-failure`],
          queryFn,
          getKey: (item) => {
            if (item.name === invalid.name) throw applicationError
            return item.id
          },
          startSync: true,
          onUpdate: async ({ collection: handlerCollection }) => {
            await handlerCollection.utils.refetch({ throwOnError: true }).then(
              () => {
                handlerOutcome = `resolved`
              },
              (error: unknown) => {
                handlerOutcome = `rejected`
                throw error
              },
            )
          },
        }),
      )
      cleanups.push(async () => {
        consoleError.mockRestore()
        await collection.cleanup()
        queryClient.clear()
      })
      await collection.stateWhenReady()

      const mutation = collection.update(shared.id, (draft) => {
        draft.name = `Optimistic`
      })
      await mutation.when(`settled`)

      if (
        !(await observeBoundary(
          observe,
          'application-error-recorded',
          () => reportedError(collection) === applicationError,
          (found) => found,
        ))
      )
        return

      observe('handler-boundary', {
        refetch: handlerOutcome,
        applicationErrorRecorded:
          reportedError(collection) === applicationError,
      })
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.empty-result',
  law: {
    statement: 'fulfills a public refetch after applying a valid empty result',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: emptySettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `empty-result-settlement`
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([shared])
        .mockResolvedValueOnce([])
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      const refetch = collection.utils.refetch({ throwOnError: true })
      await refetch

      const operation = `empty-result`

      observe('public:' + operation, {
        settled: true,
        outcome: `fulfilled`,
        rowCount: collection.size,
      })
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.reentrant-receipt',
  law: {
    statement:
      'keeps a same-result reentrant $receiptOutcome receipt attached to its refetch',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [`fulfilled`, `rejected`] as const,
  model: reentrantSettlementModel,
  driver: async (receiptOutcome, observe) => {
    try {
      const id = `same-result-reentrant-application`
      const initial = { ...shared, name: `Initial` }
      const updated = { ...shared, name: `Updated` }
      const applicationFailure = new Error(`Reentrant application failed`)
      const reentrantApplication = createDeferred<void>()
      const reentrantApplicationStarted = createDeferred<void>()
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([updated])
      const baseOptions = queryCollectionOptions<Item>({
        id,
        queryClient,
        queryKey: [id],
        queryFn,
        getKey: (item) => item.id,
        startSync: true,
      })
      const originalSync = baseOptions.sync
      let commitDepth = 0
      let holdReentrantApplication = false
      let reentrantCommitCount = 0
      const collection = createCollection({
        ...baseOptions,
        sync: {
          sync: (params: Parameters<typeof originalSync.sync>[0]) =>
            originalSync.sync({
              ...params,
              commit: (signal) => {
                commitDepth++
                try {
                  const applied = params.commit(signal)
                  if (holdReentrantApplication && commitDepth > 1) {
                    reentrantCommitCount++
                    reentrantApplicationStarted.resolve(undefined)
                    return Promise.resolve(
                      applied === true ? undefined : applied,
                    ).then(() => reentrantApplication.promise)
                  }
                  return applied
                } finally {
                  commitDepth--
                }
              },
            }),
        },
      })
      const consoleError =
        receiptOutcome === `rejected`
          ? vi.spyOn(console, `error`).mockImplementation(() => {})
          : undefined
      let subscription = collection.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      cleanups.push(async () => {
        consoleError?.mockRestore()
        reentrantApplication.resolve(undefined)
        subscription.unsubscribe()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      let reentered = false
      const publications: Array<
        Array<{ type: string; name: string; previousName?: string }>
      > = []
      subscription.unsubscribe()
      subscription = collection.subscribeChanges(
        (batch) => {
          if (batch.length > 0) {
            publications.push(
              batch.map((change) => ({
                type: change.type,
                name: change.value.name,
                ...(change.type === `update`
                  ? { previousName: change.previousValue?.name }
                  : {}),
              })),
            )
          }
          if (reentered || collection.get(shared.id)?.name !== updated.name)
            return
          reentered = true
          // Dropping the last subscriber and immediately adding another makes
          // Query DB apply this observer's exact current result again while the
          // outer synchronous commit is still delivering its change.
          subscription.unsubscribe()
          subscription = collection.subscribeChanges(() => {}, {
            includeInitialState: false,
          })
        },
        { includeInitialState: false },
      )
      holdReentrantApplication = true

      let refetchOutcome: RefetchApplicationOutcome = `pending`
      const refetch = collection.utils.refetch({ throwOnError: true }).then(
        (result) => {
          refetchOutcome = `resolved`
          return result
        },
        (error: unknown) => {
          refetchOutcome = `rejected`
          throw error
        },
      )
      void refetch.catch(() => undefined)

      await reentrantApplicationStarted.promise
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()
      observe('reentered', reentered)
      observe('nested-commits', reentrantCommitCount)
      observe('fetch-calls:2', queryFn.mock.calls.length)
      observe('refetch-pending', refetchOutcome)
      observe(
        'held-publications',
        publications.map((batch) => batch.map((change) => ({ ...change }))),
      )

      if (receiptOutcome === `fulfilled`) {
        reentrantApplication.resolve(undefined)
        const result = await settle(refetch)
        observe(
          'refetch-return',
          result.outcome === 'resolved'
            ? { outcome: result.outcome, length: result.value.length }
            : { outcome: result.outcome, expectedError: false },
        )
      } else {
        reentrantApplication.reject(applicationFailure)
        const result = await settle(refetch)
        observe('refetch-return', {
          outcome: result.outcome,
          expectedError:
            result.outcome === 'rejected' &&
            result.error === applicationFailure,
        })
      }

      observe('refetch-terminal', refetchOutcome)
      observe('applied-name', collection.get(shared.id)?.name)
      observe(
        'terminal-publications',
        publications.map((batch) => batch.map((change) => ({ ...change }))),
      )
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.invalid-result',
  law: {
    statement:
      'rejects a public refetch whose successful Query result has an invalid $invalidShape shape, throwOnError=$throwOnError',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [
    {
      invalidShape: `non-array`,
      throwOnError: false,
      invalidResult: 42,
      diagnostic: `Got: number`,
    },
    {
      invalidShape: `non-array`,
      throwOnError: true,
      invalidResult: 42,
      diagnostic: `Got: number`,
    },
    {
      invalidShape: `null array member`,
      throwOnError: false,
      invalidResult: [null],
      diagnostic: `Invalid item at index 0: null`,
    },
    {
      invalidShape: `null array member`,
      throwOnError: true,
      invalidResult: [null],
      diagnostic: `Invalid item at index 0: null`,
    },
  ] as const,
  model: invalidResultModel,
  driver: async (
    {
      throwOnError,
      invalidResult,
    }: { throwOnError: boolean; invalidResult: unknown; diagnostic: string },
    observe,
  ) => {
    try {
      const id = `invalid-result-settlement`
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([shared])
        .mockResolvedValueOnce(invalidResult as Array<Item>)
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        consoleError.mockRestore()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      let rejection: unknown
      const refetch = collection.utils.refetch({ throwOnError }).then(
        () => ({ settled: true, outcome: `fulfilled` as const }),
        (error: unknown) => {
          rejection = error
          return { settled: true, outcome: `rejected` as const }
        },
      )

      const operation = `invalid-result`

      observe('public:' + operation, await refetch)
      observe('invalid-diagnostics', {
        invalidClass: rejection instanceof InvalidQueryResultError,
        rejectionMessage:
          rejection instanceof Error ? rejection.message : undefined,
        rows: rows(collection),
        consoleCalls: consoleError.mock.calls.map(([context, error]) => ({
          context,
          errorName: diagnosticField(error, 'name'),
          errorMessage: diagnosticField(error, 'message'),
        })),
      })
    } finally {
      await runCleanups()
    }
  },
  check: invalidResultCheck,
})

oracleProperty({
  id: 'query-db.ownership.deferred-result',
  law: {
    statement:
      'keeps a deferred public refetch pending until its replacement applies',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: deferredSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `deferred-result-settlement`
      const barrier = createDeferred<void>()
      const initial = { ...shared, name: `Initial` }
      const skipped = { ...shared, name: `Skipped` }
      const replacement = { ...shared, name: `Replacement` }
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([skipped])
        .mockResolvedValueOnce([replacement])
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        collection.deferDataRefresh = null
        barrier.resolve()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      collection.deferDataRefresh = barrier.promise
      let observation: PublicRefetchObservation = { settled: false }
      const refetch = collection.utils.refetch({ throwOnError: true }).then(
        () => {
          observation = {
            settled: true,
            outcome: `fulfilled`,
            rowCount: collection.size,
          }
        },
        () => {
          observation = { settled: true, outcome: `rejected` }
        },
      )

      if (
        !(await observeBoundary(
          observe,
          'fetch-calls:2',
          () => queryFn.mock.calls.length,
          (n) => n === 2,
        ))
      )
        return
      for (let turn = 0; turn < 20; turn++) await Promise.resolve()

      const operation = `deferred-result`

      observe('public:' + operation, observation)
      observe('held-name', collection.get(shared.id)?.name)

      collection.deferDataRefresh = null
      barrier.resolve()
      if (
        !(await observeBoundary(
          observe,
          'fetch-calls:3',
          () => queryFn.mock.calls.length,
          (n) => n === 3,
        ))
      )
        return
      await refetch

      observe('public:' + operation, observation)
      observe('replacement-name', collection.get(shared.id)?.name)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.deferred-cleanup',
  law: {
    statement: 'cancels a deferred public refetch when cleanup retires it',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: cleanupSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `deferred-result-cleanup`
      const barrier = createDeferred<void>()
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([shared])
        .mockResolvedValueOnce([{ ...shared, name: `Skipped` }])
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        collection.deferDataRefresh = null
        barrier.resolve()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      collection.deferDataRefresh = barrier.promise
      const refetch = collection.utils.refetch({ throwOnError: true }).then(
        () => ({
          observation: { settled: true, outcome: `fulfilled` as const },
        }),
        (error: unknown) => ({
          observation: { settled: true, outcome: `rejected` as const },
          error,
        }),
      )

      if (
        !(await observeBoundary(
          observe,
          'fetch-calls:2',
          () => queryFn.mock.calls.length,
          (n) => n === 2,
        ))
      )
        return
      const operation = `deferred-cleanup`

      await collection.cleanup()

      const result = await refetch
      observe('public:' + operation, result.observation)
      observe(
        'cancelled-error',
        isCancelledError('error' in result ? result.error : undefined),
      )
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.recovered-result',
  law: {
    statement:
      'does not reuse an invalid result rejection for a later valid refetch',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: recoveredSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `recovered-result-settlement`
      const queryHash = hashKey([id])
      const persistedScan =
        createDeferred<
          Array<{ key: string | number; value: Item; metadata?: unknown }>
        >()
      const scanPersistedRows = vi.fn(() => persistedScan.promise)
      const invalidResult = 42 as unknown as Array<Item>
      const recovered = { ...shared, name: `Recovered` }
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      const { collection, queryFn } = createOwnershipFixture({
        id,
        results: [invalidResult, [recovered]],
        syncMode: `on-demand`,
        scanPersistedRows,
        setupMetadata: (metadata) => {
          metadata.collection.set(`queryCollection:gc:${queryHash}`, {
            queryHash,
            mode: `until-revalidated`,
          })
        },
      })
      cleanups.push(() => {
        consoleError.mockRestore()
        return Promise.resolve()
      })

      try {
        const initialLoad = collection._sync.loadSubset({})
        const initialOutcome = await settle(
          Promise.resolve(initialLoad === true ? undefined : initialLoad),
        )
        observe(
          'initial-load-error',
          initialOutcome.outcome === 'rejected' &&
            initialOutcome.error instanceof InvalidQueryResultError,
        )

        const refetch = collection.utils.refetch({ throwOnError: true }).then(
          () => ({ settled: true, outcome: `fulfilled` as const }),
          () => ({ settled: true, outcome: `rejected` as const }),
        )
        if (
          !(await observeBoundary(
            observe,
            'recovery-work',
            () => ({
              queryCalls: queryFn.mock.calls.length,
              scanCalls: scanPersistedRows.mock.calls.length,
            }),
            (work) => work.queryCalls === 2 && work.scanCalls === 1,
          ))
        )
          return
        persistedScan.resolve([])

        observe('public:' + `recovered`, await refetch)
        await observeBoundary(
          observe,
          'recovered-name',
          () => collection.get(shared.id)?.name,
          (name) => name === recovered.name,
        )
      } finally {
        persistedScan.resolve([])
      }
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.eager-recovery',
  law: {
    statement:
      'does not reuse an eager initial rejection when a refetch applies a valid result',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: eagerRecoveredSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `eager-recovered-result-settlement`
      const invalidResult = 42 as unknown as Array<Item>
      const recovered = { ...shared, name: `Recovered` }
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce(invalidResult)
        .mockResolvedValueOnce([recovered])
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          syncMode: `eager`,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        consoleError.mockRestore()
        await collection.cleanup()
        queryClient.clear()
      })

      const initialOutcome = await settle(collection.stateWhenReady())
      observe(
        'initial-load-error',
        initialOutcome.outcome === 'rejected' &&
          initialOutcome.error instanceof InvalidQueryResultError,
      )

      observe('initial-error-status', {
        status: collection.status,
        errorDefined: reportedError(collection) !== undefined,
      })

      let rejection: unknown
      const recovery = collection.utils.refetch({ throwOnError: true }).then(
        () => ({
          settled: true,
          outcome: `fulfilled` as const,
          rowCount: collection.size,
        }),
        (error: unknown) => {
          rejection = error
          return { settled: true, outcome: `rejected` as const }
        },
      )
      if (
        !(await observeBoundary(
          observe,
          'fetch-calls:2',
          () => queryFn.mock.calls.length,
          (n) => n === 2,
        ))
      )
        return

      observe('public:' + `recovered`, await recovery)
      observe('recovery-error', rejection)
      // An initial error is final for its sync run. The refetch applies its
      // rows, but the Collection keeps its initial error until a restart.
      observe('recovered-state', {
        status: collection.status,
        errorDefined: reportedError(collection) !== undefined,
        name: collection.get(shared.id)?.name,
      })
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.retained-invalid',
  law: {
    statement:
      'rejects an invalid retained revalidation before its persisted baseline loads',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: retainedInvalidSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `retained-invalid-result-settlement`
      const queryHash = hashKey([id])
      const persistedScan =
        createDeferred<
          Array<{ key: string | number; value: Item; metadata?: unknown }>
        >()
      const scanPersistedRows = vi.fn(() => persistedScan.promise)
      const invalidResult = 42 as unknown as Array<Item>
      const consoleError = vi
        .spyOn(console, `error`)
        .mockImplementation(() => {})
      const { collection, queryFn } = createOwnershipFixture({
        id,
        results: [[shared], invalidResult],
        syncMode: `on-demand`,
        scanPersistedRows,
        setupMetadata: (metadata) => {
          metadata.collection.set(`queryCollection:gc:${queryHash}`, {
            queryHash,
            mode: `until-revalidated`,
          })
        },
      })
      cleanups.push(() => {
        consoleError.mockRestore()
        return Promise.resolve()
      })

      const initialLoad = collection._sync.loadSubset({})
      const initialLoadPromise = Promise.resolve(
        initialLoad === true ? undefined : initialLoad,
      )
      void initialLoadPromise.catch(() => undefined)

      try {
        if (
          !(await observeBoundary(
            observe,
            'initial-work',
            () => ({
              queryCalls: queryFn.mock.calls.length,
              scanCalls: scanPersistedRows.mock.calls.length,
            }),
            (work) => work.queryCalls === 1 && work.scanCalls === 1,
          ))
        )
          return

        let rejection: unknown
        const refetch = collection.utils.refetch({ throwOnError: true }).then(
          () => ({ settled: true, outcome: `fulfilled` as const }),
          (error: unknown) => {
            rejection = error
            return { settled: true, outcome: `rejected` as const }
          },
        )
        if (
          !(await observeBoundary(
            observe,
            'fetch-calls:2',
            () => queryFn.mock.calls.length,
            (n) => n === 2,
          ))
        )
          return

        const operation = `retained-invalid-result`

        observe('public:' + operation, await refetch)
        observe('invalid-error', rejection instanceof InvalidQueryResultError)
      } finally {
        persistedScan.resolve([])
        await initialLoadPromise.catch(() => undefined)
      }
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.overlapping-deferral',
  law: {
    statement:
      'keeps refetches pending when an older barrier refresh reaches a newer barrier',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: overlappingDeferralModel,
  driver: async (_history, observe) => {
    try {
      const id = `overlapping-defer-generations`
      const barrierA = createDeferred<void>()
      const barrierB = createDeferred<void>()
      const initial = { ...shared, name: `Initial` }
      const skippedA = { ...shared, name: `Skipped A` }
      const skippedB = { ...shared, name: `Skipped B` }
      const replacement = { ...shared, name: `Replacement` }
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([skippedA])
        .mockResolvedValueOnce([skippedB])
        .mockResolvedValueOnce([{ ...shared, name: `Refresh while B active` }])
        .mockResolvedValue([replacement])
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        collection.deferDataRefresh = null
        barrierA.resolve()
        barrierB.resolve()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()

      let firstObservation: PublicRefetchObservation = { settled: false }
      let secondObservation: PublicRefetchObservation = { settled: false }

      const barrierAPromise = barrierA.promise
      collection.deferDataRefresh = barrierAPromise
      const clearBarrierA = barrierAPromise.finally(() => {
        if (collection.deferDataRefresh === barrierAPromise) {
          collection.deferDataRefresh = null
        }
      })

      const first = collection.utils.refetch({ throwOnError: true }).then(
        () => {
          firstObservation = {
            settled: true,
            outcome: `fulfilled`,
            rowCount: 1,
          }
        },
        () => {
          firstObservation = { settled: true, outcome: `rejected` }
        },
      )
      if (
        !(await observeBoundary(
          observe,
          'first-skipped',
          () => ({
            queryCalls: queryFn.mock.calls.length,
            data: queryClient.getQueryData([id]),
          }),
          (value) =>
            value.queryCalls === 2 &&
            JSON.stringify(value.data) === JSON.stringify([skippedA]),
        ))
      )
        return

      const barrierBPromise = barrierB.promise
      collection.deferDataRefresh = barrierBPromise
      const clearBarrierB = barrierBPromise.finally(() => {
        if (collection.deferDataRefresh === barrierBPromise) {
          collection.deferDataRefresh = null
        }
      })

      const second = collection.utils.refetch({ throwOnError: true }).then(
        () => {
          secondObservation = {
            settled: true,
            outcome: `fulfilled`,
            rowCount: 1,
          }
        },
        () => {
          secondObservation = { settled: true, outcome: `rejected` }
        },
      )
      if (
        !(await observeBoundary(
          observe,
          'second-skipped',
          () => ({
            queryCalls: queryFn.mock.calls.length,
            data: queryClient.getQueryData([id]),
          }),
          (value) =>
            value.queryCalls === 3 &&
            JSON.stringify(value.data) === JSON.stringify([skippedB]),
        ))
      )
        return

      barrierA.resolve()
      await clearBarrierA
      if (
        !(await observeBoundary(
          observe,
          'fetch-calls:4',
          () => queryFn.mock.calls.length,
          (n) => n === 4,
        ))
      )
        return

      for (let turn = 0; turn < 20; turn++) await Promise.resolve()

      observe('public:' + `first`, firstObservation)
      observe('public:' + `second`, secondObservation)
      observe('held-name', collection.get(shared.id)?.name)

      barrierB.resolve()
      await clearBarrierB
      await Promise.all([first, second])
      observe('fetch-calls:5', queryFn.mock.calls.length)

      observe('public:' + `first`, firstObservation)
      observe('public:' + `second`, secondObservation)
      observe('replacement-name', collection.get(shared.id)?.name)
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

oracleProperty({
  id: 'query-db.ownership.independent-result',
  law: {
    statement:
      'settles a fresh applied refetch independently of an older deferred result',
    authority:
      'docs/collections/query-collection.md#controlling-refetch-behavior and the independent ownership result/call-settlement models.',
    limits:
      'Original bounded real QueryClient history and all its public/persistence/receipt cuts; no native SDK or transport retry claim.',
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: [{}],
  model: independentSettlementModel,
  driver: async (_history, observe) => {
    try {
      const id = `independent-refetch-settlement`
      const barrier = createDeferred<void>()
      const initial = { ...shared, name: `Initial` }
      const skipped = { ...shared, name: `Skipped` }
      const fresh = { ...shared, name: `Fresh` }
      const queryClient = createQueryClient()
      const queryFn = vi
        .fn<() => Promise<Array<Item>>>()
        .mockResolvedValueOnce([initial])
        .mockResolvedValueOnce([skipped])
        .mockResolvedValueOnce([fresh])
      const collection = createCollection(
        queryCollectionOptions<Item>({
          id,
          queryClient,
          queryKey: [id],
          queryFn,
          getKey: (item) => item.id,
          startSync: true,
        }),
      )
      cleanups.push(async () => {
        barrier.resolve()
        await collection.cleanup()
        queryClient.clear()
      })

      await collection.stateWhenReady()
      collection.deferDataRefresh = barrier.promise
      let oldObservation: PublicRefetchObservation = { settled: false }
      const oldRefetch = collection.utils.refetch({ throwOnError: true }).then(
        () => {
          oldObservation = { settled: true, outcome: `fulfilled` }
        },
        () => {
          oldObservation = { settled: true, outcome: `rejected` }
        },
      )
      if (
        !(await observeBoundary(
          observe,
          'old-skipped',
          () => ({
            queryCalls: queryFn.mock.calls.length,
            data: queryClient.getQueryData([id]),
          }),
          (value) =>
            value.queryCalls === 2 &&
            JSON.stringify(value.data) === JSON.stringify([skipped]),
        ))
      )
        return

      collection.deferDataRefresh = null

      let freshObservation: PublicRefetchObservation = { settled: false }
      const freshRefetch = collection.utils
        .refetch({ throwOnError: true })
        .then(
          () => {
            freshObservation = {
              settled: true,
              outcome: `fulfilled`,
              rowCount: collection.size,
            }
          },
          () => {
            freshObservation = { settled: true, outcome: `rejected` }
          },
        )
      if (
        !(await observeBoundary(
          observe,
          'fresh-applied',
          () => ({
            queryCalls: queryFn.mock.calls.length,
            name: collection.get(shared.id)?.name,
          }),
          (value) => value.queryCalls === 3 && value.name === fresh.name,
        ))
      )
        return

      for (let turn = 0; turn < 20; turn++) await Promise.resolve()

      observe('public:' + `old`, oldObservation)
      observe('public:' + `fresh`, freshObservation)
      await collection.cleanup()
      barrier.resolve()
      await Promise.allSettled([oldRefetch, freshRefetch])
    } finally {
      await runCleanups()
    }
  },
  check: (_h, trace, expected) =>
    checkCuts(trace, expected, 'public result settlement'),
})

/**
 * A refetch during persisted eager startup owes the same application boundary
 * as a refetch in an installed sync run. The first provider request can already
 * be running. Expired retention delays the first request until the runtime
 * is installed and maintenance releases the expired entry. Joining an
 * existing request preserves it, and a later fetch
 * can supersede its still-unapplied result. A mutation handler waits for the
 * provider only, so it can finish while runtime delivery is held.
 *
 * Enumerate each schedule with memory persistence and native SQLite. Hold
 * module delivery or the expiry scan while the provider and storage run
 * normally. The model predicts provider work at the corresponding gate and
 * rows at the contract's fetch or application boundary. The driver captures
 * promise outcomes and base rows in the refetch settlement callback.
 */
const startupRefetchModes = [
  'runtime refusal',
  'manual',
  'select refusal',
  'join first fetch',
  'superseded',
  'cleanup',
  'handler',
] as const

type StartupRefetchHistory = {
  mode: (typeof startupRefetchModes)[number]
  storage: 'fake' | 'sqlite'
  throwOnError: boolean
  retention?: 'expired' | 'live'
  duringMaintenance?: true
}

const retentionRefetchReach = ({
  mode,
  storage,
  retention,
  duringMaintenance,
}: StartupRefetchHistory) =>
  `${storage} ${retention} retention ${mode} ${duringMaintenance ? 'during maintenance' : 'before import'}`

function startupRefetchModel(history: StartupRefetchHistory) {
  const { mode, throwOnError, retention, duringMaintenance } = history
  if (mode === 'runtime refusal') {
    return [
      fact('reach', mode),
      fact('retired bootstrap', { status: 'error', observers: 0, calls: 1 }),
      fact('restart', { status: 'ready', rows: ['second'], calls: 2 }),
    ]
  }
  const applied =
    mode !== 'select refusal' && mode !== 'handler' && mode !== 'cleanup'
  const result =
    mode === 'select refusal'
      ? {
          outcome: throwOnError ? 'select error' : 'fulfilled',
          ids: [],
          selectionObserved: true,
        }
      : mode === 'cleanup'
        ? {
            outcome: throwOnError ? 'AbortError' : 'fulfilled',
            ...(!throwOnError && { fetched: [{ id: 'first', value: 1 }] }),
            ids: [],
            beforeRuntime: !duringMaintenance,
            ...(duringMaintenance ? { beforeMaintenance: true } : {}),
          }
        : {
            outcome: 'fulfilled',
            ids: applied ? [mode === 'superseded' ? 'second' : 'first'] : [],
            ...(mode === 'handler'
              ? { beforeRuntime: retention !== 'expired' }
              : {}),
          }
  return [
    ...(mode === 'join first fetch'
      ? [fact('provider calls before refetch', 1)]
      : []),
    ...(retention
      ? [
          fact('reach', retentionRefetchReach(history)),
          fact(
            'provider calls at held startup',
            retention === 'expired' ? 0 : 1,
          ),
        ]
      : [fact('reach', mode)]),
    ...(mode === 'superseded' ? [fact('superseded row publications', 0)] : []),
    fact(
      'settlements',
      mode === 'superseded'
        ? [{ outcome: 'AbortError', stalePublished: false }, result]
        : [result],
    ),
    fact(
      'provider calls',
      mode === 'superseded'
        ? 2
        : mode === 'cleanup' && retention === 'expired'
          ? 0
          : 1,
    ),
    fact(
      'final rows',
      mode === 'select refusal' || mode === 'cleanup'
        ? []
        : [mode === 'superseded' ? 'second' : 'first'],
    ),
  ]
}

async function driveStartupRefetch(
  history: StartupRefetchHistory,
  observe: RecordFact,
) {
  const {
    mode,
    storage: kind,
    throwOnError,
    retention,
    duringMaintenance,
  } = history
  vi.resetModules()
  const { queryCollectionOptions: coldOptions } =
    await import('../src/query.js')
  const { createCollection: makeCollection } = await import('@tanstack/db')
  const { createStorage } = await import('./persisted-direct-write-support.js')
  const { persistedCollectionOptions } =
    await import('../../db-sqlite-persistence-core/src/index.js')
  const moduleRequested = createDeferred<void>()
  const deliverModule = createDeferred<void>()
  const runtimeError = new Error('runtime import failed')
  const maintenanceStarted = createDeferred<void>()
  const finishMaintenance = createDeferred<void>()
  vi.doMock('../src/query-sync', async (importOriginal) => {
    moduleRequested.resolve()
    await deliverModule.promise
    return importOriginal()
  })

  const first = [{ id: 'first', value: 1 }]
  const second = [{ id: 'second', value: 2 }]
  const firstReply = createDeferred<typeof first>()
  const secondReply = createDeferred<typeof second>()
  const queryClient = createQueryClient()
  const queryKey = ['cold-refetch', mode]
  const queryFn = vi
    .fn<() => Promise<typeof first>>()
    .mockReturnValueOnce(firstReply.promise)
    .mockReturnValueOnce(secondReply.promise)
  const selectError = new Error('select refused the first provider response')
  const select = vi.fn((response: typeof first) => {
    if (mode === 'select refusal') throw selectError
    return response
  })
  const id = 'cold-refetch'
  const storage = createStorage(kind, [], id)
  const entered = createDeferred<void>()
  const handlerResult = createDeferred<unknown>()
  const options = coldOptions({
    id,
    queryClient,
    queryKey,
    queryFn,
    enabled: mode === 'join first fetch' || mode === 'runtime refusal',
    select,
    getKey: (row) => row.id,
    onInsert: async ({ collection }) => {
      handlerResult.resolve(
        await snapshot(collection.utils.refetch({ throwOnError })),
      )
    },
  })
  const collection = makeCollection(
    persistedCollectionOptions({
      ...options,
      persistence: storage.persistence,
      sync: {
        ...options.sync,
        sync(params) {
          const persistence = params.metadata?.persistence
          const configured = options.sync.sync(
            duringMaintenance && params.metadata && persistence
              ? {
                  ...params,
                  metadata: {
                    ...params.metadata,
                    persistence: {
                      ...persistence,
                      async scanPersistedRows() {
                        const rows = await persistence.scanPersistedRows()
                        maintenanceStarted.resolve()
                        await finishMaintenance.promise
                        return rows
                      },
                    },
                  },
                }
              : params,
          )
          entered.resolve()
          return configured
        },
      },
    }),
  )
  let moduleDelivered = false
  let maintenanceReleased = false
  let supersededPublications = 0
  let stopRecording: (() => void) | undefined
  const snapshot = (
    call: ReturnType<typeof collection.utils.refetch>,
    canBeSuperseded = false,
  ) => {
    const atSettlement = (outcome: string | undefined) => ({
      outcome,
      ...(canBeSuperseded
        ? { stalePublished: collection.base.has(first[0]!.id) }
        : { ids: [...collection.base.keys()] }),
      ...(mode === 'handler' || mode === 'cleanup'
        ? { beforeRuntime: !moduleDelivered }
        : {}),
      ...(duringMaintenance && mode === 'cleanup'
        ? { beforeMaintenance: !maintenanceReleased }
        : {}),
      ...(mode === 'select refusal'
        ? { selectionObserved: select.mock.calls.length > 0 }
        : {}),
    })
    return call.then(
      ([result]) => ({
        ...atSettlement(
          result?.isError
            ? 'error result'
            : result?.isSuccess
              ? 'fulfilled'
              : 'missing result',
        ),
        ...(mode === 'cleanup' &&
          !throwOnError && {
            fetched: result?.data,
          }),
      }),
      (error: unknown) =>
        atSettlement(
          error === selectError
            ? 'select error'
            : diagnosticField(error, 'name'),
        ),
    )
  }

  try {
    if (retention) {
      const hash = hashKey(queryKey)
      const value = {
        queryHash: hash,
        mode: 'ttl',
        expiresAt: Date.now() + (retention === 'expired' ? -60_000 : 600_000),
      }
      await storage.persistence.adapter.applyCommittedTx(
        { kind: 'eager', collectionId: id },
        {
          txId: 'seed-retention',
          term: 1,
          seq: 1,
          rowVersion: 1,
          mutations: [],
          collectionMetadataMutations: [
            { type: 'set', key: `queryCollection:gc:${hash}`, value },
          ],
        },
      )
    }
    const preload = settle(collection.preload())
    await entered.promise
    await moduleRequested.promise
    if (mode === 'runtime refusal') {
      observe('reach', mode)
      deliverModule.reject(runtimeError)
      await preload
      observe('retired bootstrap', {
        status: collection.status,
        observers:
          queryClient.getQueryCache().find({ queryKey })?.getObserversCount() ??
          0,
        calls: queryFn.mock.calls.length,
      })
      await collection.cleanup()
      vi.doUnmock('../src/query-sync')
      secondReply.resolve(second)
      const restarted = settle(collection.preload())
      if (!(await boundary(() => collection.status !== 'loading'))) {
        observe('restart', { status: collection.status })
        return
      }
      await restarted
      observe('restart', {
        status: collection.status,
        rows: [...collection.base.keys()],
        calls: queryFn.mock.calls.length,
      })
      return
    }
    if (duringMaintenance) {
      moduleDelivered = true
      deliverModule.resolve()
      await maintenanceStarted.promise
    }
    if (mode === 'join first fetch')
      observe('provider calls before refetch', queryFn.mock.calls.length)
    if (mode === 'superseded') {
      const subscription = collection.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.type !== 'delete' && change.key === first[0]!.id)
              supersededPublications++
          }
        },
        { includeInitialState: false },
      )
      stopRecording = () => subscription.unsubscribe()
    }
    const mutation =
      mode === 'handler' ? collection.insert(first[0]!) : undefined
    const mutationSettled =
      mutation && settle<unknown>(mutation.when('settled'))
    const refetches = [
      mutation
        ? handlerResult.promise
        : snapshot(
            collection.utils.refetch({ throwOnError }),
            mode === 'superseded',
          ),
    ]
    if (retention) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      observe('reach', retentionRefetchReach(history))
      observe('provider calls at held startup', queryFn.mock.calls.length)
    }
    if (retention === 'expired' && mode !== 'cleanup') {
      moduleDelivered = true
      deliverModule.resolve()
      maintenanceReleased = true
      finishMaintenance.resolve()
    }
    firstReply.resolve(first)
    if (
      retention !== 'expired' &&
      !(await boundary(() => queryClient.getQueryData(queryKey) === first))
    ) {
      throw new Error('first provider result did not reach Query cache')
    }
    if (mode === 'superseded') {
      refetches.push(snapshot(collection.utils.refetch({ throwOnError })))
      secondReply.resolve(second)
      if (
        !(await boundary(
          () =>
            queryClient.getQueryData<typeof second>(queryKey)?.[0]?.id ===
            'second',
        ))
      ) {
        throw new Error('second provider result did not reach Query cache')
      }
    }
    // Finish the fetch's synchronous notifications and queued promise jobs
    // without giving the adapter its result handlers yet.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    if (mode === 'cleanup') {
      await collection.cleanup()
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    moduleDelivered = true
    deliverModule.resolve()
    maintenanceReleased = true
    finishMaintenance.resolve()
    if (!retention) observe('reach', mode)
    const settlements = await Promise.all(refetches)
    await mutationSettled
    // A missed refetch leaves the disabled Collection loading indefinitely.
    if (!retention || queryFn.mock.calls.length > 0) await preload
    if (mode === 'superseded')
      observe('superseded row publications', supersededPublications)
    observe('settlements', settlements)
    observe('provider calls', queryFn.mock.calls.length)
    observe('final rows', [...collection.base.keys()])
  } finally {
    deliverModule.resolve()
    finishMaintenance.resolve()
    firstReply.resolve(first)
    secondReply.resolve(second)
    vi.doUnmock('../src/query-sync')
    stopRecording?.()
    try {
      await collection.cleanup()
    } finally {
      queryClient.clear()
      await storage.close()
    }
  }
}

const startupRefetchHistories = (['fake', 'sqlite'] as const).flatMap(
  (storage) =>
    startupRefetchModes.flatMap((mode): Array<StartupRefetchHistory> => [
      { mode, storage, throwOnError: true },
      ...(mode === 'select refusal' || mode === 'cleanup'
        ? [{ mode, storage, throwOnError: false }]
        : []),
    ]),
)

// Cross both real persistence entry points with the presence of an eager
// observer at the held delivery cut. Compare application, mutation-handler
// fetch settlement, and cleanup while refetch waits for an observer.
const retentionRefetchHistories = (['fake', 'sqlite'] as const).flatMap(
  (storage): Array<StartupRefetchHistory> => [
    ...(['expired', 'live'] as const).flatMap((retention) =>
      (['manual', 'handler'] as const).flatMap((mode) =>
        [false, true].map((throwOnError) => ({
          storage,
          mode,
          retention,
          throwOnError,
        })),
      ),
    ),
    { storage, mode: 'cleanup', retention: 'expired', throwOnError: true },
    ...(['manual', 'handler', 'cleanup'] as const).map((mode) => ({
      storage,
      mode,
      retention: 'expired' as const,
      throwOnError: true,
      duringMaintenance: true as const,
    })),
  ],
)

oracleProperty({
  id: 'query-db.ownership.cold-refetch',
  law: {
    statement:
      'Cold refetches settle after their own application, except inside mutation handlers.',
    authority:
      'docs/collections/query-collection.md#explicit-refetch-inside-a-handler',
    limits:
      'Held eager runtime import or retention scan, one Query, memory or Node SQLite persistence, controlled fetches, cleanup and runtime failure followed by restart.',
  },
  owns: ['src/query.ts#queryCollectionOptions'],
  histories: {
    enumerated: [...startupRefetchHistories, ...retentionRefetchHistories],
    states: [
      ...startupRefetchModes,
      ...new Set(retentionRefetchHistories.map(retentionRefetchReach)),
    ],
  },
  model: startupRefetchModel,
  driver: driveStartupRefetch,
  check: (_history, trace, expected) =>
    checkCuts(trace, expected, 'cold refetch settlement'),
  calibrations: (
    [
      ['join first fetch', 'provider calls before refetch', 0],
      ['superseded', 'superseded row publications', 1],
    ] as const
  ).map(([mode, checkpoint, value]) => ({
    name: `rejects a false observation at ${checkpoint}`,
    history: {
      enumerated: startupRefetchHistories.findIndex(
        (history) => history.mode === mode && history.storage === 'fake',
      ),
    },
    law: 'cold refetch settlement',
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === checkpoint ? { ...entry, value } : entry,
      ),
  })),
})

/**
 * A QueryClient mount and manual-write context belong to one active sync run.
 * A start refusal leaves no cache watcher, Collection listener, or observer
 * from partial admission. Existing Query cache data and a second Collection's
 * observer survive refusal. Import failure and installation failure occur
 * after sync returns, so their mount and write context remain until cleanup.
 */
const syncRefusals = ['key factory', 'persistence capability'] as const
const bootstrapRefusals = [
  'bootstrap key factory',
  'construct enabled',
  'bootstrap subscribe',
  'install options',
  'install subscribe',
  'runtime import',
  'warm subscribe',
  'warm construct',
] as const
// The same refusal law crosses ordinary eager, cold advanced and warm
// advanced starts. Existing cache and peer ownership distinguish rollback
// from successful-run cleanup. Each refusal occurs before provider work can begin.
const startRefusalHistories = [
  ...[false, true].flatMap((peer) => [
    ...syncRefusals.map((refusal) => ({ refusal, peer })),
    ...(['eager subscribe', 'eager construct'] as const).flatMap((refusal) =>
      [false, true].map((cached) => ({ refusal, peer, cached })),
    ),
    ...bootstrapRefusals.flatMap((refusal) =>
      (['fake', 'sqlite'] as const).flatMap((storage) =>
        [false, true].map((cached) => ({
          refusal,
          peer,
          storage,
          cached,
        })),
      ),
    ),
  ]),
  ...(['construct enabled', 'warm construct'] as const).flatMap((refusal) =>
    (['fake', 'sqlite'] as const).map((storage) => ({
      refusal,
      storage,
      peer: false,
      cached: false,
      adopted: true as const,
    })),
  ),
  {
    refusal: 'eager construct' as const,
    peer: false,
    cached: false,
    adopted: true as const,
  },
]

type StartRefusalHistory = (typeof startRefusalHistories)[number]

function refusalReach(history: StartRefusalHistory): string {
  return 'cached' in history
    ? `${'storage' in history ? history.storage : 'eager'} ${history.refusal} ${history.cached ? 'cached' : 'new query'}${'adopted' in history ? ' adopted peer' : ''}`
    : history.refusal
}
oracleProperty({
  id: 'query-db.ownership.sync-start-refusal',
  law: {
    statement:
      'Query sync start refusal preserves its cause and existing cache data, retires partial listeners and observers, and releases resources owned by the refused start.',
    authority:
      'Collection sync-run lifecycle, QueryClient mount/unmount ownership, and the Query guide’s documented standalone focus and reconnect behavior.',
    limits:
      'One failed ordinary eager, cold advanced, or warm advanced start. New and cached Queries, with or without a peer sharing the actual Query, in memory and Node SQLite. No arbitrary user callback failures.',
  },
  owns: ['src/query.ts#queryCollectionOptions'],
  histories: {
    enumerated: startRefusalHistories,
    states: [...new Set(startRefusalHistories.map(refusalReach))],
  },
  model: (history: StartRefusalHistory) => [
    fact('reach', refusalReach(history)),
    fact(
      'refusal phase',
      history.refusal === 'warm subscribe' ||
        history.refusal === 'warm construct' ||
        ['install subscribe', 'install options'].includes(history.refusal)
        ? 'advanced'
        : history.refusal === 'bootstrap subscribe' ||
            history.refusal === 'construct enabled'
          ? 'bootstrap'
          : history.refusal === 'eager subscribe' ||
              history.refusal === 'eager construct'
            ? 'eager'
            : undefined,
    ),
    fact('installation subscription', history.refusal === 'install subscribe'),
    fact('peer adoption', 'adopted' in history),
    fact('startup refusal', history.refusal),
    fact('resources after refusal', {
      mounts:
        Number(history.peer) +
        Number(
          history.refusal === 'runtime import' ||
            ['install subscribe', 'install options'].includes(history.refusal),
        ),
      watchers: Number(history.peer),
      listeners: 0,
      observers: Number(
        (history.peer && 'cached' in history) || 'adopted' in history,
      ),
      ...(!['runtime import', 'install subscribe', 'install options'].includes(
        history.refusal,
      ) && {
        write: 'SyncNotInitializedError',
      }),
      providerCalls: 0,
      ...('cached' in history && {
        cache:
          history.peer || 'adopted' in history
            ? ['peer']
            : history.cached
              ? ['cached']
              : [],
        cacheExists: history.peer || history.cached || 'adopted' in history,
      }),
    }),
    fact('resources after cleanup', { mounts: 0, watchers: 0 }),
  ],
  async driver(history: StartRefusalHistory, observe) {
    const { refusal, peer: hasPeer } = history
    const delivery = createDeferred<void>()
    const teardown: Array<() => unknown> = [
      () => {
        delivery.resolve()
        vi.doUnmock('../src/query-sync')
      },
    ]
    return withOracleCleanup(async () => {
      vi.resetModules()
      const { queryCollectionOptions: optionsFor } =
        await import('../src/query.js')
      const { createCollection: makeCollection } = await import('@tanstack/db')
      const { persistedCollectionOptions } =
        await import('../../db-sqlite-persistence-core/src/index.js')
      const { createStorage } =
        await import('./persisted-direct-write-support.js')
      const id = 'startup-refusal'
      const storage =
        'storage' in history
          ? createStorage(history.storage, [], id)
          : undefined
      teardown.push(() => storage?.close())
      let installing = false
      let enteredAdvanced = false
      let refusalPhase: string | undefined
      if (storage) {
        vi.doMock('../src/query-sync', async (original) => {
          await delivery.promise
          installing = true
          if (refusal === 'runtime import') throw keyError
          const module = await original<typeof QuerySyncModule>()
          return {
            ...module,
            startQuerySync(...args: Parameters<typeof module.startQuerySync>) {
              enteredAdvanced = true
              return module.startQuerySync(...args)
            },
          }
        })
      }
      if (refusal === 'warm subscribe' || refusal === 'warm construct') {
        delivery.resolve()
        // Constructing on-demand options starts the actual advanced runtime
        // import. This receiver then starts after that same module is warm.
        optionsFor({
          queryClient: createQueryClient(),
          queryKey: ['warm-runtime'],
          syncMode: 'on-demand',
          queryFn: async () => [],
          getKey: (row: { id: string }) => row.id,
        })
        await import('../src/query-sync')
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      const client = createQueryClient()
      teardown.splice(1, 0, () => client.clear())
      client.setQueryDefaults([id], { gcTime: Infinity })
      const mount = vi.spyOn(client, 'mount')
      const unmount = vi.spyOn(client, 'unmount')
      const mounts = () => mount.mock.calls.length - unmount.mock.calls.length
      const cache = client.getQueryCache()
      const subscribe = cache.subscribe
      const watchers = new Set<() => void>()
      let observerAdded = false
      let armed = false
      let preparedObserver: unknown
      let installationSubscription = false
      const subscribeObserver = QueryObserver.prototype.subscribe
      const subscriptionSpy = vi
        .spyOn(QueryObserver.prototype, 'subscribe')
        .mockImplementation(function (
          this: QueryObserver,
          ...args: Parameters<typeof subscribeObserver>
        ) {
          const unsubscribe = subscribeObserver.apply(this, args)
          if (armed && !enteredAdvanced) preparedObserver = this
          if (armed && enteredAdvanced && refusal === 'install subscribe') {
            installationSubscription = this === preparedObserver
            refusalPhase = 'advanced'
            throw keyError
          }
          return unsubscribe
        })
      teardown.splice(1, 0, () => subscriptionSpy.mockRestore())
      const retireObservers = new Set<() => void>()
      const stopRecording = subscribe((event) => {
        if (event.type === 'observerAdded')
          retireObservers.add(() => event.observer.destroy())
        if (
          armed &&
          event.type === 'observerAdded' &&
          event.query.queryKey[0] === id
        )
          observerAdded = true
      })
      vi.spyOn(cache, 'subscribe').mockImplementation((listener) => {
        const detach = subscribe(listener)
        watchers.add(detach)
        return () => {
          watchers.delete(detach)
          detach()
        }
      })
      const peer = hasPeer
        ? makeCollection(
            optionsFor({
              queryClient: client,
              queryKey: ['cached' in history ? id : 'startup-peer'],
              queryFn: async () => [{ id: 'peer' }],
              getKey: ({ id }) => id,
            }),
          )
        : undefined
      const keyError = new Error('query key refused startup')
      const queryFn = vi.fn(async () => [{ id: 'result' }])
      let keyReads = 0
      let adoptionObserved = false
      let retireAdopted: (() => void) | undefined
      const options = optionsFor({
        id,
        queryClient: client,
        queryKey: () => {
          if (armed) {
            keyReads++
            if (
              refusal === 'key factory' ||
              (refusal === 'bootstrap key factory' && keyReads === 2)
            )
              throw keyError
          }
          return [id]
        },
        enabled: () => {
          if (
            armed &&
            (([
              'bootstrap subscribe',
              'eager subscribe',
              'warm subscribe',
            ].includes(refusal) &&
              observerAdded) ||
              (refusal === 'install options' && installing) ||
              [
                'construct enabled',
                'warm construct',
                'eager construct',
              ].includes(refusal))
          ) {
            if ('adopted' in history && !adoptionObserved) {
              adoptionObserved = true
              const observer = new QueryObserver(client, {
                queryKey: [id],
                enabled: false,
                queryFn: async () => [{ id: 'peer' }],
              })
              client.setQueryData([id], [{ id: 'peer' }])
              const unsubscribe = observer.subscribe(() => {})
              retireAdopted = () => {
                unsubscribe()
                observer.destroy()
              }
            }
            refusalPhase = enteredAdvanced
              ? 'advanced'
              : watchers.size > Number(hasPeer)
                ? 'bootstrap'
                : 'eager'
            throw keyError
          }
          return false
        },
        queryFn,
        getKey: ({ id: key }) => key,
      })
      const metadata = createInMemorySyncMetadataApi<string, { id: string }>()
        .api
      const collection = makeCollection(
        storage
          ? persistedCollectionOptions({
              ...options,
              persistence: storage.persistence,
            })
          : {
              ...options,
              sync: {
                sync: (params: Parameters<typeof options.sync.sync>[0]) =>
                  options.sync.sync(
                    refusal === 'persistence capability'
                      ? {
                          ...params,
                          metadata: { ...metadata, persistence: undefined! },
                        }
                      : params,
                  ),
              },
            },
      )
      const listeners = new Set<() => void>()
      const on = collection.on.bind(collection)
      vi.spyOn(collection, 'on').mockImplementation(
        (...args: Parameters<typeof collection.on>) => {
          const off = on(...args)
          if (args[0] !== 'subscribers:change') return off
          listeners.add(off)
          return () => {
            listeners.delete(off)
            off()
          }
        },
      )
      return withOracleCleanup(async () => {
        await peer?.preload()
        if ('cached' in history && history.cached && !hasPeer)
          client.setQueryData([id], [{ id: 'cached' }])
        armed = true
        const starting = settle(
          Promise.resolve().then(() => collection.preload()),
        )
        if (
          ['install subscribe', 'install options', 'runtime import'].includes(
            refusal,
          )
        )
          delivery.resolve()
        const started = await starting
        const error = started.outcome === 'rejected' ? started.error : undefined
        const errorName = diagnosticField(error, 'name')
        const expectedPhase =
          refusal === 'warm subscribe' ||
          refusal === 'warm construct' ||
          ['install subscribe', 'install options'].includes(refusal)
            ? 'advanced'
            : refusal === 'bootstrap subscribe' ||
                refusal === 'construct enabled'
              ? 'bootstrap'
              : refusal === 'eager subscribe' || refusal === 'eager construct'
                ? 'eager'
                : undefined
        observe(
          'reach',
          refusalPhase === expectedPhase
            ? refusalReach(history)
            : `unexpected ${refusalPhase} refusal`,
        )
        observe('refusal phase', refusalPhase)
        observe('installation subscription', installationSubscription)
        observe('peer adoption', adoptionObserved)
        observe(
          'startup refusal',
          error === keyError ||
            (error instanceof Error && error.cause === keyError)
            ? refusal
            : errorName === 'InvalidSyncPersistenceCapabilityError'
              ? 'persistence capability'
              : errorName,
        )
        const failedInstallation = [
          'runtime import',
          'install subscribe',
          'install options',
        ].includes(refusal)
        const write = failedInstallation
          ? undefined
          : await settle(
              Promise.resolve().then(() =>
                options.utils.writeInsert({ id: 'write' }),
              ),
            )
        observe('resources after refusal', {
          mounts: mounts(),
          watchers: watchers.size,
          listeners: listeners.size,
          observers:
            cache.find({ queryKey: [id], exact: true })?.getObserversCount() ??
            0,
          ...(write && {
            write:
              write.outcome === 'rejected'
                ? diagnosticField(write.error, 'name')
                : 'accepted',
          }),
          providerCalls: queryFn.mock.calls.length,
          ...('cached' in history && {
            cacheExists:
              cache.find({ queryKey: [id], exact: true }) !== undefined,
            cache:
              client
                .getQueryData<Array<{ id: string }>>([id])
                ?.map(({ id: key }) => key) ?? [],
          }),
        })
        await collection.cleanup()
        await peer?.cleanup()
        observe('resources after cleanup', {
          mounts: mounts(),
          watchers: watchers.size,
        })
      }, [
        () => {
          armed = false
          installing = false
          delivery.resolve()
          vi.doUnmock('../src/query-sync')
        },
        () => collection.cleanup(),
        () => peer?.cleanup(),
        () => stopRecording(),
        () => retireAdopted?.(),
        () => {
          for (const retire of retireObservers) retire()
        },
        () => {
          for (const detach of watchers) detach()
        },
        () => {
          for (const off of listeners) off()
        },
        () => {
          while (mounts() > 0) client.unmount()
        },
      ])
    }, teardown)
  },
  check: (_history, trace, expected) =>
    checkCuts(trace, expected, 'Query sync start ownership'),
})
