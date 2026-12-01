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
 * same cause. Retained index handles keep the prior membership at rejection,
 * in both crash callbacks, and while a later root awaits or rejects application.
 * A thrown value can be an Error, null, or undefined. Failure presence is
 * separate from that value: a healthy root has no matching cause.
 * See ARCHITECTURE.md,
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
export const failedGroupedPreparationCauseKinds = [
  'error',
  'null',
  'undefined',
] as const
export type FailedGroupedPreparationCauseKind =
  (typeof failedGroupedPreparationCauseKinds)[number]
type History = {
  keyOffset: number
  value: number
  scenario: Scenario
  causeKind?: FailedGroupedPreparationCauseKind
}

export function failedGroupedPreparationCauseState(
  scenario: Scenario,
  causeKind: FailedGroupedPreparationCauseKind,
) {
  return `${scenario}: thrown ${causeKind}` as const
}
type Row = { id: number; value: number }
type SourceRow = Row & { group: number; kind: 'parent' | 'child' }

const failedGroup = 'after required facade preparation fails'
const laterOffer = 'after a later independent or dependent write'
const laterSettlement = 'after the later write can apply'
const failureReached = 'failed grouped preparation reached both facades'
const retryGroup = 'a second child-only group uses the failed facade'
const firstHold = 'the original child-only group waits for its own facade'

type RetainedIndexReads = Array<{
  priorKeys: Array<string | number>
  proposedKeys: Array<string | number>
  repeatedGroupKeys: Array<string | number>
}>
type CrashIndexReads = Array<{
  callback: 'health' | 'status'
  indexes: RetainedIndexReads
}>

// Three independently routed parents give the failed group two participants
// and leave a third facade outside its causal scope. Expected row values come
// from the authored source and the publication's own readiness and verdict.
export function modelFailedGroupedPreparation({
  keyOffset,
  value,
  scenario,
}: History) {
  const failedBeforeAcceptance = scenario === facadeCrashesBeforeRootAcceptance
  const depends =
    failedBeforeAcceptance || scenario === failedGroupedPreparationCases[2]
  const held = scenario === failedGroupedPreparationCases[1] || depends
  // Neither failed group may replace either child's installed index membership.
  // Keys come from the authored children, independently of the BTree drafts.
  const retainedIndexes: RetainedIndexReads = [4, 5].map((offset) => ({
    priorKeys: [keyOffset + offset],
    proposedKeys: [],
    repeatedGroupKeys: [],
  }))
  const crashIndexReads: CrashIndexReads = (['health', 'status'] as const).map(
    (callback) => ({ callback, indexes: retainedIndexes }),
  )
  return [
    ...(scenario === failedGroupedPreparationCases[3]
      ? [
          {
            checkpoint: firstHold,
            value: {
              error: null,
              persisting: true,
              currentValues: [0, 0, 0],
              retainedIndexes,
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
        retainedIndexes,
        facadeCrashIndexReads: crashIndexReads,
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
              retainedIndexes,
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
        retainedIndexes,
      },
    },
    {
      checkpoint: laterSettlement,
      value: {
        rootStatus: depends ? 'crashed' : 'ready',
        rootHasOriginalCause: depends,
        rootValue: 0,
        facadeValues: [0, 0, depends ? 0 : value + 10],
        retainedIndexes,
        rootCrashIndexReads: depends ? crashIndexReads : [],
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

// Each calibration corrupts only one promised observation cut. Keeping the
// other reads intact distinguishes a callback-time leak from a settled leak.
export const failedGroupedIndexFaults = [
  {
    name: 'facade crash health reads rejected index membership',
    scenario: failedGroupedPreparationCases[0],
    checkpoint: failedGroup,
    field: 'facadeCrashIndexReads',
    callback: 'health',
  },
  {
    name: 'facade crash status reads rejected index membership',
    scenario: failedGroupedPreparationCases[0],
    checkpoint: failedGroup,
    field: 'facadeCrashIndexReads',
    callback: 'status',
  },
  {
    name: 'group rejection retains rejected index membership',
    scenario: failedGroupedPreparationCases[0],
    checkpoint: failedGroup,
    field: 'retainedIndexes',
  },
  {
    name: 'pre-acceptance rejection retains rejected index membership',
    scenario: facadeCrashesBeforeRootAcceptance,
    checkpoint: failedGroup,
    field: 'retainedIndexes',
  },
  {
    name: 'an accepted dependent root exposes rejected index membership',
    scenario: failedGroupedPreparationCases[2],
    checkpoint: laterOffer,
    field: 'retainedIndexes',
  },
  {
    name: 'root crash health reads rejected index membership',
    scenario: failedGroupedPreparationCases[2],
    checkpoint: laterSettlement,
    field: 'rootCrashIndexReads',
    callback: 'health',
  },
  {
    name: 'root crash status reads rejected index membership',
    scenario: failedGroupedPreparationCases[2],
    checkpoint: laterSettlement,
    field: 'rootCrashIndexReads',
    callback: 'status',
  },
  {
    name: 'dependent root rejection retains rejected index membership',
    scenario: facadeCrashesBeforeRootAcceptance,
    checkpoint: laterSettlement,
    field: 'retainedIndexes',
  },
] as const

export function corruptFailedGroupedIndex(
  trace: ReadonlyArray<Observation>,
  { keyOffset }: Pick<History, 'keyOffset'>,
  fault: (typeof failedGroupedIndexFaults)[number],
): Array<Observation> {
  const leak = (indexes: RetainedIndexReads): RetainedIndexReads =>
    indexes.map((index, position) =>
      position === 0
        ? { ...index, priorKeys: [], proposedKeys: [keyOffset + 4] }
        : index,
    )
  return trace.map((entry) => {
    if (entry.checkpoint !== fault.checkpoint) return entry
    const snapshot = entry.value as Record<string, unknown>
    const field =
      'callback' in fault
        ? (snapshot[fault.field] as CrashIndexReads).map((read) =>
            read.callback === fault.callback
              ? { ...read, indexes: leak(read.indexes) }
              : read,
          )
        : leak(snapshot[fault.field] as RetainedIndexReads)
    return { ...entry, value: { ...snapshot, [fault.field]: field } }
  })
}

export const failedGroupedCauseFaults = [
  {
    name: 'an absent healthy-root problem matches the thrown undefined value',
    scenario: failedGroupedPreparationCases[0],
    causeKind: 'undefined',
    field: 'rootHasOriginalCause',
    value: true,
  },
  {
    name: 'accepted dependent application loses the original null cause',
    scenario: failedGroupedPreparationCases[2],
    causeKind: 'null',
    field: 'application',
    value: 'unexpected rejection',
  },
  {
    name: 'accepted application loses the pre-acceptance undefined cause',
    scenario: facadeCrashesBeforeRootAcceptance,
    causeKind: 'undefined',
    field: 'application',
    value: 'unexpected rejection',
  },
] as const

// Cause fidelity includes an absent problem as a different observation. These
// corruptions preserve all rows, indexes, and receipt acceptance observations.
export function corruptFailedGroupedCause(
  trace: ReadonlyArray<Observation>,
  fault: (typeof failedGroupedCauseFaults)[number],
) {
  return trace.map((entry) =>
    entry.checkpoint === laterSettlement
      ? {
          ...entry,
          value: { ...(entry.value as object), [fault.field]: fault.value },
        }
      : entry,
  )
}

export function reachedFailedGroupedPreparation(
  { scenario, causeKind = 'error' }: History,
  trace: ReadonlyArray<Observation>,
) {
  const reach = trace.find(({ checkpoint }) => checkpoint === failureReached)
    ?.value as
    | {
        attempts: ReadonlyArray<number>
        sourceApplied: boolean
        thrownCauseKind: FailedGroupedPreparationCauseKind | 'missing'
      }
    | undefined
  return reach?.sourceApplied &&
    reach.thrownCauseKind === causeKind &&
    reach.attempts.includes(0) &&
    reach.attempts.includes(1)
    ? [
        scenario,
        ...(causeKind === 'error'
          ? []
          : [failedGroupedPreparationCauseState(scenario, causeKind)]),
      ]
    : []
}

// The same public sync entry writes two children, then only the independent
// child or its parent. Both prepared indexes are real BTree subclasses.
export async function driveFailedGroupedPreparation(
  { keyOffset, value, scenario, causeKind = 'error' }: History,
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
  const fault =
    causeKind === 'error'
      ? new Error('required grouped facade preparation failed')
      : causeKind === 'null'
        ? null
        : undefined
  const hasOriginalCause = ({ error }: Collection<Row>['health']) =>
    error != null && Object.is(error.cause, fault)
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
    const retainedIndexes: Array<ReturnType<Collection<Row>['createIndex']>> =
      []
    const readRetainedIndexes = (): RetainedIndexReads =>
      retainedIndexes.map((index) => ({
        priorKeys: [...index.equalityLookup(0)],
        proposedKeys: [...index.equalityLookup(value)],
        repeatedGroupKeys: [...index.equalityLookup(value + 5)],
      }))
    const facadeCrashIndexReads: CrashIndexReads = []
    const rootCrashIndexReads: CrashIndexReads = []
    const events: Array<[number, number]> = []
    const valuesAtCrash: Array<ReturnType<typeof facadeValues>> = []
    const valuesAtRootCrash: Array<{
      root: ReturnType<typeof rootValues>
      facades: ReturnType<typeof facadeValues>
    }> = []
    const attempts: Array<number> = []
    let indexThrew = false
    let thrownCauseKind: FailedGroupedPreparationCauseKind | 'missing' =
      'missing'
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
    // Crash status and health are separate public observation cuts. A correct
    // base alone cannot reveal a prepared index that escaped isolated storage.
    for (const [collection, reads] of [
      [facades[1]!, facadeCrashIndexReads],
      [root, rootCrashIndexReads],
    ] as const) {
      subscriptions.push(
        collection.on('status:crashed', () => {
          reads.push({ callback: 'status', indexes: readRetainedIndexes() })
        }),
        collection.on('health:change', () => {
          if (hasOriginalCause(collection.health))
            reads.push({ callback: 'health', indexes: readRetainedIndexes() })
        }),
      )
    }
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
              thrownCauseKind =
                fault === undefined
                  ? 'undefined'
                  : fault === null
                    ? 'null'
                    : 'error'
              throw fault
            }
          }
          super.update(id, previous, next)
        }
      }
      retainedIndexes.push(
        facade.createIndex((row) => row.value, { indexType: PreparingIndex }),
      )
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
        retainedIndexes: readRetainedIndexes(),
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
      failedFacadeHasOriginalCause: hasOriginalCause(facades[1]!.health),
      ...(failedBeforeAcceptance
        ? { rootOffer, rootValues: rootValues() }
        : {}),
      facadeValues: facadeValues(),
      retainedIndexes: readRetainedIndexes(),
      facadeCrashIndexReads: facadeCrashIndexReads.sort((left, right) =>
        left.callback.localeCompare(right.callback),
      ),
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
        retainedIndexes: readRetainedIndexes(),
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
      retainedIndexes: readRetainedIndexes(),
    })
    gate.resolve()
    await settle
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    observe(laterSettlement, {
      rootStatus: root.status,
      rootHasOriginalCause: hasOriginalCause(root.health),
      rootValue: root.base.get(parents[2]!.id)?.value,
      facadeValues: facadeValues(),
      retainedIndexes: readRetainedIndexes(),
      rootCrashIndexReads: rootCrashIndexReads.sort((left, right) =>
        left.callback.localeCompare(right.callback),
      ),
      acceptance,
      application,
      events: [...events],
      ...(failedBeforeAcceptance
        ? { rootValues: rootValues(), valuesAtRootCrash }
        : {}),
      reenteredFailedPreparation: attempts.length !== originalAttempts,
      scheduledFailures,
    })
    observe(failureReached, {
      attempts: firstAttempts,
      sourceApplied,
      thrownCauseKind,
    })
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
