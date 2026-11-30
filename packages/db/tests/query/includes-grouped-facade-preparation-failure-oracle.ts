import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import {
  eq,
  include,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { whenSyncAccepted } from '../../src/sync-receipt.js'
import { createTransaction } from '../../src/transactions.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import type { Collection } from '../../src/collection/index.js'
import type { SyncAppliedReceipt, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'

/**
 * A child-only graph result fails as a group if one required facade cannot
 * prepare its index. It leaves the prior public snapshot, and the failing
 * facade crashes with the actual cause. An unrelated facade can publish its
 * own work when its queue permits it. A later accepted root result includes
 * the earlier child-only output and its failure. An immediate root offer
 * can fail before returning a receipt, but a later accepted root whose
 * output still needs the crashed facade must reject application with the
 * same cause. See ARCHITECTURE.md,
 * Coherent publication and applied sync receipts.
 */
const facadeCrashesBeforeRootAcceptance =
  'an accepted root preserves the failure of a facade that crashed before acceptance'

export const failedGroupedPreparationCases = [
  'an independent facade applies after grouped preparation fails',
  'an independent facade resumes after grouped preparation fails',
  'an accepted root depends on a failed child-only group',
  'an independent facade applies after held grouped preparation fails',
  'an independent facade applies after a second group touches the failed facade',
  facadeCrashesBeforeRootAcceptance,
] as const

type Scenario = (typeof failedGroupedPreparationCases)[number]
type History = { keyOffset: number; value: number; scenario: Scenario }
type Row = { id: number; value: number }
type SourceRow = Row & { group: number; kind: 'parent' | 'child' }

const failedGroup = 'after required facade preparation fails'
const laterOffer = 'after a later independent or dependent write'
const laterSettlement = 'after the later write can apply'
const failureReached = 'failed grouped preparation reached both facades'
const retryGroup = 'a second child-only group uses the failed facade'
const firstHold = 'the original child-only group waits for its own facade'

// Three independently routed parents give the failed group two participants
// and leave a third facade outside its causal scope. Expected row values come
// from the authored source and the publication's own readiness and verdict.
export function modelFailedGroupedPreparation({ value, scenario }: History) {
  const failedBeforeAcceptance = scenario === facadeCrashesBeforeRootAcceptance
  const depends =
    failedBeforeAcceptance || scenario === failedGroupedPreparationCases[2]
  const held = scenario === failedGroupedPreparationCases[1] || depends
  return [
    ...(scenario === failedGroupedPreparationCases[3]
      ? [
          {
            checkpoint: firstHold,
            value: {
              error: null,
              persisting: true,
              currentValues: [0, 0, 0],
              preparationCalls: 0,
            },
          },
        ]
      : []),
    {
      checkpoint: failedGroup,
      value: {
        error: 'original cause',
        rootStatus: 'ready',
        failedFacadeHasOriginalCause: true,
        ...(failedBeforeAcceptance
          ? {
              rootOffer: 'original cause without a receipt',
              rootValues: [0, 0, 0],
            }
          : {}),
        facadeValues: [0, 0, 0],
        valuesAtCrash: [[0, 0, 0]],
        events: [],
      },
    },
    ...(scenario === failedGroupedPreparationCases[4]
      ? [
          {
            checkpoint: retryGroup,
            value: {
              error: 'original cause',
              rootStatus: 'ready',
              facadeValues: [0, 0, 0],
              events: [],
              reenteredFailedPreparation: false,
            },
          },
        ]
      : []),
    {
      checkpoint: laterOffer,
      value: {
        error: null,
        sourceValue: value + 10,
        ownPersistence: held,
        acceptance: depends ? 'fulfilled' : 'missing',
        application: depends ? 'pending' : 'missing',
        independentFacade: held ? 0 : value + 10,
      },
    },
    {
      checkpoint: laterSettlement,
      value: {
        rootStatus: depends ? 'crashed' : 'ready',
        rootHasOriginalCause: depends,
        rootValue: 0,
        facadeValues: [0, 0, depends ? 0 : value + 10],
        acceptance: depends ? 'fulfilled' : 'missing',
        application: depends ? 'original cause' : 'missing',
        events: depends ? [] : [[2, value + 10]],
        ...(failedBeforeAcceptance
          ? {
              rootValues: [0, 0, 0],
              valuesAtRootCrash: [{ root: [0, 0, 0], facades: [0, 0, 0] }],
            }
          : {}),
        reenteredFailedPreparation: false,
        scheduledFailures: [],
      },
    },
  ]
}

export function reachedFailedGroupedPreparation(
  { scenario }: History,
  trace: ReadonlyArray<Observation>,
) {
  const reach = trace.find(({ checkpoint }) => checkpoint === failureReached)
    ?.value as
    { attempts: ReadonlyArray<number>; sourceApplied: boolean } | undefined
  return reach?.sourceApplied &&
    reach.attempts.includes(0) &&
    reach.attempts.includes(1)
    ? [scenario]
    : []
}

// The same public sync entry writes two children, then only the independent
// child or its parent. Both prepared indexes are real BTree subclasses.
export async function driveFailedGroupedPreparation(
  { keyOffset, value, scenario }: History,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const parents = [1, 2, 3].map((group): SourceRow => ({
    id: keyOffset + group,
    group,
    kind: 'parent',
    value: 0,
  }))
  const children = parents.map(({ group }): SourceRow => ({
    id: keyOffset + group + 3,
    group,
    kind: 'child',
    value: 0,
  }))
  let writer!: Parameters<SyncConfig<SourceRow>['sync']>[0]
  const source = createCollection<SourceRow>({
    getKey: ({ id }) => id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        writer.begin()
        for (const row of [...parents, ...children]) {
          writer.write({ type: 'insert', value: row })
        }
        writer.commit()
        writer.markReady()
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.id,
          value: parent.value,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({ id: child.id, value: child.value })),
          ),
        })),
  })
  const fault = new Error('required grouped facade preparation failed')
  const rejection = (error: unknown) =>
    error === fault ? 'original cause' : 'unexpected rejection'
  const failedBeforeAcceptance = scenario === facadeCrashesBeforeRootAcceptance
  let track = false
  let observeFirstRootOffer = false
  let rootOffer = 'missing'
  let acceptance = 'missing'
  let application = 'missing'
  const readReceipt = (receipt: SyncAppliedReceipt) => {
    acceptance = 'pending'
    application = 'pending'
    void Promise.resolve(whenSyncAccepted(receipt)).then(
      () => (acceptance = 'fulfilled'),
      (error: unknown) => (acceptance = rejection(error)),
    )
    void Promise.resolve(receipt).then(
      () => (application = 'fulfilled'),
      (error: unknown) => (application = rejection(error)),
    )
  }
  const root = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params) =>
        options.sync.sync({
          ...params,
          commit(signal) {
            try {
              const receipt = params.commit(signal)
              if (observeFirstRootOffer) rootOffer = 'returned a receipt'
              if (track) readReceipt(receipt)
              return receipt
            } catch (error) {
              if (observeFirstRootOffer)
                rootOffer = `${rejection(error)} without a receipt`
              throw error
            }
          },
        }),
    },
  })
  const gate = createDeferred<void>()
  const firstGate = createDeferred<void>()
  let settle: Promise<unknown> | undefined
  let firstSettlement: Promise<unknown> | undefined
  const scheduledFailures: Array<string> = []
  const queue = globalThis.queueMicrotask
  const recordScheduledFailures = () => {
    globalThis.queueMicrotask = (callback) =>
      queue(() => {
        try {
          callback()
        } catch (error) {
          if (error !== fault) throw error
          scheduledFailures.push(rejection(error))
        }
      })
  }
  const subscriptions: Array<() => void> = []
  const write = async (rows: ReadonlyArray<SourceRow>, next: number) => {
    writer.begin()
    for (const row of rows)
      writer.write({ type: 'update', value: { ...row, value: next } })
    try {
      await writer.commit()
      return null
    } catch (error) {
      return rejection(error)
    }
  }
  const hold = <T extends Row>(
    collection: Collection<T>,
    id: number,
    release: Promise<void>,
  ) => {
    const local = createTransaction({
      autoCommit: false,
      mutationFn: () => release,
    })
    local.mutate(() =>
      collection.update(id, { optimistic: false }, (row) => {
        row.value = -1
      }),
    )
    const settlement = local.commit().catch((error: unknown) => {
      if (error !== fault) throw error
    })
    return { local, settlement }
  }
  return withOracleCleanup(async () => {
    await root.preload()
    const facades: Array<Collection<Row>> = parents.map(
      ({ id }) => root.get(id)!.children,
    )
    const rootValues = () => parents.map(({ id }) => root.base.get(id)?.value)
    const facadeValues = () =>
      facades.map(
        (facade, index) => facade.base.get(children[index]!.id)?.value,
      )
    const events: Array<[number, number]> = []
    const valuesAtCrash: Array<ReturnType<typeof facadeValues>> = []
    const valuesAtRootCrash: Array<{
      root: ReturnType<typeof rootValues>
      facades: ReturnType<typeof facadeValues>
    }> = []
    const attempts: Array<number> = []
    let indexThrew = false
    const rootSubscription = root.subscribeChanges(
      (changes) => {
        for (const { value: row } of changes) events.push([-1, row.value])
      },
      { includeInitialState: false },
    )
    subscriptions.push(() => rootSubscription.unsubscribe())
    if (failedBeforeAcceptance) {
      subscriptions.push(
        root.on('status:crashed', () => {
          valuesAtRootCrash.push({
            root: rootValues(),
            facades: facadeValues(),
          })
        }),
      )
    }
    const stop = facades[1]!.on('status:crashed', () => {
      valuesAtCrash.push(facadeValues())
    })
    subscriptions.push(stop)
    for (const [index, facade] of facades.entries()) {
      const subscription = facade.subscribeChanges(
        (changes) => {
          for (const { value: row } of changes) events.push([index, row.value])
        },
        { includeInitialState: false },
      )
      subscriptions.push(() => subscription.unsubscribe())
      if (index === 2) continue
      class PreparingIndex extends BTreeIndex {
        override update(id: string | number, previous: Row, next: Row) {
          if (next.value === value) {
            attempts.push(index)
            if (index === 1 && (!failedBeforeAcceptance || !indexThrew)) {
              indexThrew = true
              throw fault
            }
          }
          super.update(id, previous, next)
        }
      }
      facade.createIndex((row) => row.value, { indexType: PreparingIndex })
    }
    const heldFirst = scenario === failedGroupedPreparationCases[3]
    const first = heldFirst
      ? hold(facades[1]!, children[1]!.id, firstGate.promise)
      : undefined
    firstSettlement = first?.settlement
    recordScheduledFailures()
    const firstRows = children.slice(0, 2)
    if (failedBeforeAcceptance) firstRows.push(parents[1]!)
    observeFirstRootOffer = failedBeforeAcceptance
    let groupError = await write(firstRows, value)
    observeFirstRootOffer = false
    if (heldFirst) {
      observe(firstHold, {
        error: groupError,
        persisting: first?.local.state === 'persisting',
        currentValues: facadeValues(),
        preparationCalls: attempts.length,
      })
      firstGate.resolve()
      await firstSettlement
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      groupError = scheduledFailures.shift() ?? null
    }
    observe(failedGroup, {
      error: groupError,
      rootStatus: root.status,
      failedFacadeHasOriginalCause: facades[1]!.health.error?.cause === fault,
      ...(failedBeforeAcceptance
        ? { rootOffer, rootValues: rootValues() }
        : {}),
      facadeValues: facadeValues(),
      valuesAtCrash,
      events: [...events],
    })
    const firstAttempts = [...attempts]
    const sourceApplied = firstRows.every(
      ({ id }) => source.base.get(id)?.value === value,
    )
    const originalAttempts = attempts.length
    if (scenario === failedGroupedPreparationCases[4]) {
      const retryError = await write(children.slice(1), value + 5)
      observe(retryGroup, {
        error: retryError,
        rootStatus: root.status,
        facadeValues: facadeValues(),
        events: [...events],
        reenteredFailedPreparation: attempts.length !== originalAttempts,
      })
    }
    const depends =
      failedBeforeAcceptance || scenario === failedGroupedPreparationCases[2]
    const target = depends ? parents[2]! : children[2]!
    const local = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    if (depends || scenario === failedGroupedPreparationCases[1]) {
      local.mutate(() => {
        const edit = (row: Row) => {
          row.value = -1
        }
        if (depends) root.update(target.id, { optimistic: false }, edit)
        else facades[2]!.update(target.id, { optimistic: false }, edit)
      })
      settle = local.commit().catch((error: unknown) => {
        if (error !== fault) throw error
      })
    }
    track = depends
    const laterError = await write([target], value + 10)
    observe(laterOffer, {
      error: laterError,
      sourceValue: source.base.get(target.id)?.value,
      ownPersistence: local.state === 'persisting',
      acceptance,
      application,
      independentFacade: facadeValues()[2],
    })
    gate.resolve()
    await settle
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    observe(laterSettlement, {
      rootStatus: root.status,
      rootHasOriginalCause: root.health.error?.cause === fault,
      rootValue: root.base.get(parents[2]!.id)?.value,
      facadeValues: facadeValues(),
      acceptance,
      application,
      events: [...events],
      ...(failedBeforeAcceptance
        ? { rootValues: rootValues(), valuesAtRootCrash }
        : {}),
      reenteredFailedPreparation: attempts.length !== originalAttempts,
      scheduledFailures,
    })
    observe(failureReached, { attempts: firstAttempts, sourceApplied })
  }, [
    () => firstGate.resolve(),
    () => firstSettlement,
    () => gate.resolve(),
    () => settle,
    () => {
      globalThis.queueMicrotask = queue
    },
    () => {
      for (const stop of subscriptions) stop()
    },
    () => root.cleanup(),
    () => source.cleanup(),
  ])
}
