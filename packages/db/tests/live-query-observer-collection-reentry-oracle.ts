import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createLiveQueryObserver } from '../src/live-query-observer.js'
import { createTransaction } from '../src/transactions.js'
import { eq, include, liveQueryCollectionOptions } from '../src/query/index.js'
import {
  describeOracleCleanupError,
  withOracleCleanup,
} from './oracle-cleanup.js'
import type { Collection } from '../src/collection/index.js'
import type {
  ChangeMessage,
  SyncAppliedReceipt,
  SyncConfig,
} from '../src/types.js'
import type { Observation, Verdict } from './oracle-property.js'

/**
 * A Collection subscriber can run before the observer's Collection subscription.
 * Its cleanup invalidates the emitting sync run; an old suffix must not restore
 * the observer's discarded rows. Nested optimistic edits preserve the final
 * authored set, including unrelated outer changes. These are the observer's
 * existing cleanup/restart and granular-convergence laws, not a new policy for
 * user callback order (ARCHITECTURE, Cleanup and Coherent publication).
 *
 * The independent model is an authored row table plus a local row edit. It has
 * no production dispatch queue, subscription membership, or replay classifier.
 * Histories vary receiver, observer mode, subscriber position, changed-key shape,
 * and equal/changed restart. Real Collections supply all publication boundaries.
 * An authored eligibility bit crosses all initial/outer/nested predicate
 * memberships, judged by direct filtered subscribers and a real filtered query
 * with its observer. The model filters its authored table, never event before-
 * images. A ready-only reload keeps already-applied rows while cleanup discards
 * them; both lifetimes cross the same publication callback boundary. Held
 * adapter release separates local invalidation from final cleaned-up status;
 * a status listener may restart synchronously at that final boundary.
 * This bounded oracle does not model hydration, remote providers, or ordering.
 */
type Mode = 'granular' | 'wholesale'
type Receiver = 'source' | 'root' | 'facade'
type Reaction =
  | 'none'
  | 'cleanup inside'
  | 'cleanup outside'
  | 'update'
  | 'insert'
  | 'delete'
  | 'unrelated'
  | 'reload inside'
  | 'reload outside'
type Scenario = {
  mode: Mode
  receiver: Receiver
  observerFirst: boolean
  reaction: Reaction
  changedRestart: boolean
  singleRow?: true
  membership?: readonly [boolean, boolean, boolean]
  heldCleanup?: true
  restartInsideStatus?: true
  nestedCleanup?: true
}
export type CollectionReentryHistory = {
  value: number
  keyOffset: number
  rowCount: number
  leadingSubscribers: number
  scenario: Scenario
}
type Row = { id: number; value: number; eligible: boolean }
type SourceRow = Row & {
  publicId: number
  group: number
  kind: 'parent' | 'child'
}
type Rows = Array<[number, number]>

export const collectionReentryLaw =
  'Observer and subscribed predicate sets converge after Collection callback reentry; reload retains applied rows, cleanup discards them, and restarted rows reach the observer as new.'
export const collectionReentryCases: Array<Scenario> = (
  ['granular', 'wholesale'] as const
).flatMap((mode) =>
  (['source', 'root', 'facade'] as const).flatMap((receiver) =>
    [false, true].flatMap((observerFirst) =>
      (
        [
          'none',
          'cleanup inside',
          'cleanup outside',
          'update',
          'insert',
          'delete',
          'unrelated',
          'reload inside',
          'reload outside',
        ] as const
      ).flatMap((reaction) =>
        (reaction.startsWith('cleanup') ? [false, true] : [false]).map(
          (changedRestart) => ({
            mode,
            receiver,
            observerFirst,
            reaction,
            changedRestart,
          }),
        ),
      ),
    ),
  ),
)
// One changed outer key can be wholly superseded; the untouched anchor stays.
collectionReentryCases.push(
  ...collectionReentryCases
    .filter(({ reaction }) => reaction === 'update' || reaction === 'delete')
    .map((scenario): Scenario => ({ ...scenario, singleRow: true })),
)
// Adapter resource release can stay pending after local cleanup has retired
// the publication. A final-status listener can immediately restart a new run.
collectionReentryCases.push(
  ...collectionReentryCases
    .filter(({ reaction }) => reaction.startsWith('cleanup'))
    .map((scenario): Scenario => ({ ...scenario, heldCleanup: true })),
)
collectionReentryCases.push(
  ...collectionReentryCases
    .filter(
      ({ reaction, changedRestart }) =>
        reaction.startsWith('cleanup') && !changedRestart,
    )
    .map((scenario): Scenario => ({ ...scenario, restartInsideStatus: true })),
)
// Cleanup can cut a nested optimistic publication while an outer suffix is
// still pending. A final-status restart must not restore either retired frame.
collectionReentryCases.push(
  ...collectionReentryCases
    .filter(({ reaction, singleRow }) => reaction === 'update' && !singleRow)
    .flatMap((scenario): Array<Scenario> =>
      [false, true].flatMap((held) =>
        [false, true].map((restart) => ({
          ...scenario,
          nestedCleanup: true,
          ...(held && { heldCleanup: true }),
          ...(restart && { restartInsideStatus: true }),
        })),
      ),
    ),
)
// The three authored bits are initial membership, the outer source write,
// and the nested optimistic write. They cross departures, arrivals and returns
// independently of the subscription's own before-image classifier.
collectionReentryCases.push(
  ...collectionReentryCases
    .filter(
      ({ reaction, singleRow, nestedCleanup: scenarioNestedCleanup }) =>
        (reaction === 'update' || reaction === 'delete') &&
        !singleRow &&
        !scenarioNestedCleanup,
    )
    .flatMap((scenario): Array<Scenario> =>
      [false, true].flatMap((initial) =>
        [false, true].flatMap((outer) =>
          (scenario.reaction === 'delete' ? [false] : [false, true]).map(
            (nested) => ({
              ...scenario,
              membership: [initial, outer, nested] as const,
            }),
          ),
        ),
      ),
    ),
)
const mutates = ({ reaction }: Scenario) =>
  ['update', 'insert', 'delete', 'unrelated'].includes(reaction)
const changedRowCount = (history: CollectionReentryHistory) =>
  history.scenario.singleRow ? 1 : history.rowCount
export const collectionReentryName = (scenario: Scenario) =>
  `${scenario.mode}:${scenario.receiver}:${scenario.observerFirst ? 'observer first' : 'reactor first'}:${scenario.reaction}:${scenario.changedRestart ? 'changed restart' : 'equal restart'}${scenario.singleRow ? ':wholly superseded outer' : ''}${scenario.membership ? ':membership ' + scenario.membership.map(Number).join('') : ''}${scenario.heldCleanup ? ':adapter cleanup held' : ''}${scenario.restartInsideStatus ? ':restart in final status' : ''}${scenario.nestedCleanup ? ':cleanup during nested update' : ''}`
export const cleanupReentryCases = collectionReentryCases.filter(cleans)
export const optimisticReentryCases = collectionReentryCases.filter(
  (scenario) => !cleans(scenario),
)
export const collectionReentryArbitrary = (
  scenarios: ReadonlyArray<Scenario>,
) =>
  fc.record({
    value: fc.integer({ min: 1, max: 50 }),
    keyOffset: fc.integer({ min: 1, max: 50 }),
    rowCount: fc.integer({ min: 1, max: 4 }),
    leadingSubscribers: fc.integer({ min: 0, max: 2 }),
    scenario: fc.constantFrom(...scenarios),
  })
function cleans({ reaction, nestedCleanup }: Scenario) {
  return nestedCleanup || reaction.startsWith('cleanup')
}
const editedRows = (history: CollectionReentryHistory): Rows => [
  ...Array.from(
    { length: changedRowCount(history) },
    (_, index): [number, number] => [
      history.keyOffset + index,
      history.value + index,
    ],
  ),
  [history.keyOffset + changedRowCount(history), 0],
]
export function modelCollectionReentry(history: CollectionReentryHistory) {
  const { scenario, keyOffset, value } = history
  const rows = editedRows(history)
  const nested: Rows =
    scenario.reaction === 'delete'
      ? rows.slice(1)
      : rows.map(([key, number]) => [
          key,
          key === keyOffset && scenario.reaction === 'update'
            ? value + 100
            : number,
        ])
  if (scenario.reaction === 'insert')
    nested.push([keyOffset + changedRowCount(history) + 1, value + 100])
  if (scenario.reaction === 'unrelated')
    nested[nested.length - 1] = [
      keyOffset + changedRowCount(history),
      value + 100,
    ]
  const current = cleans(scenario) ? [] : nested
  const selected = (values: Rows, eligible: boolean) =>
    values.filter(([key]) => key !== keyOffset || eligible)
  const restarted: Rows =
    scenario.receiver === 'facade'
      ? []
      : rows.map(([key, number]) => [
          key,
          number + Number(scenario.changedRestart) * 10,
        ])
  return [
    {
      checkpoint: 'after reentry',
      value: {
        rows: scenario.restartInsideStatus ? restarted : current,
        status:
          cleans(scenario) &&
          (!scenario.restartInsideStatus || scenario.receiver === 'facade')
            ? 'cleaned-up'
            : 'ready',
        receipt: 'fulfilled',
        ...(scenario.membership && {
          filtered: selected(current, scenario.membership[2]),
        }),
      },
    },
    ...(cleans(scenario)
      ? [
          {
            checkpoint: 'after restart',
            value: {
              rows: restarted,
              status: scenario.receiver === 'facade' ? 'cleaned-up' : 'ready',
              receipt: 'fulfilled',
              replacement: rows.map(([key, number]): [number, number] => [
                key,
                number + Number(scenario.changedRestart) * 10,
              ]),
            },
          },
        ]
      : []),
    ...(mutates(scenario) && !cleans(scenario)
      ? [
          {
            checkpoint: 'after rollback',
            value: {
              rows,
              status: 'ready',
              receipt: 'fulfilled',
              ...(scenario.membership && {
                filtered: selected(rows, scenario.membership[1]),
              }),
            },
          },
        ]
      : []),
  ]
}

/** Each cut checks actual observer captures and the documented delta consumer.
 * Subscriber callbacks are also retained to judge no old rows after cleanup and
 * fresh inserts on restart, even if a later status notification repairs a view.
 */
export function checkCollectionReentry(
  history: CollectionReentryHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelCollectionReentry>,
): Verdict {
  const productFailure = trace.find(
    ({ checkpoint }) => checkpoint === 'unexpected product throw',
  )
  const fail = (
    checkpoint: string,
    difference: string,
    values?: unknown,
  ): Verdict => ({
    kind: 'violation',
    checkpoint,
    law: collectionReentryLaw,
    difference,
    values:
      values === undefined
        ? undefined
        : { actual: values, expected: `authored model` },
  })
  const unreadyRestart = trace.find(
    ({ checkpoint }) => checkpoint === 'eager restart unready',
  )
  if (unreadyRestart)
    return fail(
      'eager restart progress',
      'the restarted eager graph remains unready after source application and cleanup settlement with no held input',
      unreadyRestart.value,
    )
  if (productFailure)
    return fail(
      'product action',
      'a legal publication action threw',
      productFailure.value,
    )
  if (
    !reachedCollectionReentry(history, trace).includes(
      collectionReentryName(history.scenario),
    )
  )
    return fail(
      'reentry premise',
      'the authored callback and observing subscription did not run',
    )
  if (history.scenario.heldCleanup) {
    const held = trace.find(({ checkpoint }) => checkpoint === 'cleanup held')
      ?.value as
      | {
          cleanupState: string
          adapterEntered: boolean
          rootStatus: string
          callbacks: Array<{ changes?: Array<unknown> }>
        }
      | undefined
    if (
      !held ||
      held.cleanupState !== 'pending' ||
      !held.adapterEntered ||
      held.rootStatus !== 'ready' ||
      held.callbacks.some(({ changes }) => changes && changes.length > 0)
    )
      return fail(
        'cleanup before adapter release',
        'a discarded publication delivered row changes while cleanup resource release was held, or the held premise was not reached',
        held,
      )
  }
  for (const cut of expected) {
    const actual = trace.find(({ checkpoint }) => checkpoint === cut.checkpoint)
      ?.value as
      | {
          rows: Rows
          consumer: Rows
          status: string
          receipt: string
          replacement?: Rows
          downstream?: Rows
          filtered?: Rows
          filteredQuery?: Rows
          filteredObserver?: Rows
          filteredGranular?: Rows
        }
      | undefined
    const expectedFiltered =
      'filtered' in cut.value ? cut.value.filtered : undefined
    if (
      !actual ||
      JSON.stringify({
        rows: actual.rows,
        status: actual.status,
        receipt: actual.receipt,
        ...('replacement' in cut.value && { replacement: actual.replacement }),
        ...('filtered' in cut.value && { filtered: actual.filtered }),
      }) !== JSON.stringify(cut.value) ||
      (history.scenario.mode === 'granular' &&
        JSON.stringify(actual.consumer) !== JSON.stringify(cut.value.rows)) ||
      (!cleans(history.scenario) &&
        JSON.stringify(actual.downstream) !== JSON.stringify(cut.value.rows)) ||
      ('filtered' in cut.value &&
        [
          actual.filteredQuery,
          actual.filteredObserver,
          ...(history.scenario.mode === 'granular'
            ? [actual.filteredGranular]
            : []),
        ].some(
          (selected) =>
            JSON.stringify(selected) !== JSON.stringify(expectedFiltered),
        ))
    )
      return fail(
        cut.checkpoint,
        'observer or granular rows differ from the authored result',
        { actual, expected: cut.value },
      )
  }
  const callbacks = trace.find(
    ({ checkpoint }) => checkpoint === 'callback observations',
  )?.value as
    | Array<{
        phase: string
        status: string
        rows: Rows
        consumer: Rows
        changes?: Array<{ type: string; key: number }>
      }>
    | undefined
  if (!callbacks)
    return fail('callback observations', 'the callback recorder did not run')
  for (const callback of callbacks) {
    if (
      callback.status === 'cleaned-up' &&
      (callback.rows.length ||
        (history.scenario.mode === 'granular' && callback.consumer.length))
    )
      return fail(
        'cleaned-up callback',
        'an old batch restored discarded observer rows',
        callback,
      )
    if (
      history.scenario.mode === 'granular' &&
      callback.phase === 'restart' &&
      callback.changes?.some(({ type }) => type !== 'insert')
    )
      return fail(
        'restart callback',
        'a fresh sync run reused discarded subscriber membership',
        callback,
      )
  }
  return { kind: 'pass' }
}
export function reachedCollectionReentry(
  history: CollectionReentryHistory,
  trace: ReadonlyArray<Observation>,
) {
  const premise = trace.find(
    ({ checkpoint }) => checkpoint === 'reentry premise',
  )?.value as
    | {
        reacted: boolean
        observerNotifications: number
        outerKeys: number
        leadingCalls: number
        observerBeforeReactor: boolean
        syncRuns: number
        reload: string
        filteredReady: boolean
        heldCleanupObserved: boolean
        restartedInsideStatus: boolean
      }
    | undefined
  return premise?.reacted &&
    premise.observerNotifications > 0 &&
    premise.filteredReady &&
    (!history.scenario.heldCleanup || premise.heldCleanupObserved) &&
    (!history.scenario.restartInsideStatus || premise.restartedInsideStatus) &&
    premise.outerKeys === changedRowCount(history) &&
    premise.leadingCalls >= history.leadingSubscribers &&
    premise.observerBeforeReactor === history.scenario.observerFirst &&
    (!history.scenario.reaction.startsWith('reload') ||
      (premise.syncRuns === 2 && premise.reload === 'fulfilled'))
    ? [collectionReentryName(history.scenario)]
    : []
}

export async function driveCollectionReentry(
  history: CollectionReentryHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { keyOffset, value, scenario } = history
  const rowCount = changedRowCount(history)
  const backend = new Map<number, SourceRow>()
  const initialEligibility = (index: number) =>
    index !== 0 || (scenario.membership?.[0] ?? true)
  const targetId = (index: number) => keyOffset + index
  if (scenario.receiver === 'source')
    for (let index = 0; index <= rowCount; index++)
      backend.set(targetId(index), {
        id: targetId(index),
        publicId: targetId(index),
        value: 0,
        eligible: initialEligibility(index),
        group: 0,
        kind: 'parent',
      })
  else {
    for (
      let index = 0;
      index < (scenario.receiver === 'root' ? rowCount + 1 : 1);
      index++
    )
      backend.set(1000 + index, {
        id: 1000 + index,
        publicId: targetId(index),
        value: 0,
        eligible: initialEligibility(index),
        group: index,
        kind: 'parent',
      })
    for (let index = 0; index <= rowCount; index++)
      backend.set(targetId(index), {
        id: targetId(index),
        publicId: targetId(index),
        value: 0,
        eligible: initialEligibility(index),
        group: scenario.receiver === 'root' ? index : 0,
        kind: 'child',
      })
  }
  // Root output keys use the same independent table as the other receivers.
  const publicKey = (row: { id: number }) => row.id
  let syncRuns = 0
  let keepRowsOnReload = false
  let reload: Promise<void> | undefined
  let reloadState = 'none'
  let releaseCleanup = () => {}
  const cleanupGate = new Promise<void>((resolve) => {
    releaseCleanup = resolve
  })
  let adapterCleanupEntered = false
  const holdAdapterCleanup = () => {
    adapterCleanupEntered = true
    return cleanupGate
  }
  let writer!: Parameters<SyncConfig<SourceRow, number>['sync']>[0]
  const source = createCollection<SourceRow, number>({
    getKey: ({ id }) => id,
    gcTime: Infinity,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        syncRuns++
        if (!keepRowsOnReload) {
          params.begin()
          for (const row of backend.values())
            params.write({ type: 'insert', value: row })
          params.commit()
        }
        params.markReady()
        if (scenario.receiver === 'source' && scenario.heldCleanup)
          return holdAdapterCleanup
        return undefined
      },
    },
  })
  const options = liveQueryCollectionOptions({
    getKey: publicKey,
    query: (q) =>
      q
        .from({ parent: source })
        .where(({ parent }) => eq(parent.kind, 'parent'))
        .select(({ parent }) => ({
          id: parent.publicId,
          value: parent.value,
          eligible: parent.eligible,
          children: include(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.kind, 'child'))
              .where(({ child }) => eq(child.group, parent.group))
              .select(({ child }) => ({
                id: child.publicId,
                value: child.value,
                eligible: child.eligible,
              })),
          ),
        })),
  })
  let rootReceipt: SyncAppliedReceipt = true
  const root =
    scenario.receiver === 'source'
      ? source
      : createCollection({
          ...options,
          gcTime: Infinity,
          sync: {
            ...options.sync,
            sync: (params) => {
              const result = options.sync.sync({
                ...params,
                commit: (signal) => (rootReceipt = params.commit(signal)),
              })
              if (!scenario.heldCleanup) return result
              const release =
                typeof result === 'function' ? result : result?.cleanup
              return {
                ...(typeof result === 'object' ? result : {}),
                cleanup: async () => {
                  const released = release?.()
                  await Promise.all([released, holdAdapterCleanup()])
                },
              }
            },
          },
        })
  await root.preload()
  const facade =
    scenario.receiver === 'facade'
      ? (
          root.get(keyOffset) as
            { children: Collection<Row, number> } | undefined
        )?.children
      : undefined
  const target = (facade ?? root) as unknown as Collection<Row, number>
  const observer = createLiveQueryObserver(target, { mode: scenario.mode })
  const consumer = new Map<number, Row>()
  const subscriptions: Array<() => void> = []
  let mutation: ReturnType<typeof createTransaction> | undefined
  let cleanup: Promise<void> | undefined
  let cleanupState = 'none'
  let cleanupStarted = false
  let heldCleanupObserved = false
  let restartedInsideStatus = false
  let statusRestart: Promise<void> | undefined
  let productFailed = false
  const productFailure = (action: string, error: unknown) => {
    productFailed = true
    observe('unexpected product throw', {
      action,
      error: describeOracleCleanupError(error),
    })
  }
  let armed = false,
    reacted = false,
    observerNotifications = 0,
    outerKeys = 0,
    leadingCalls = 0
  let downstream: Collection<Row, number> | undefined
  let filteredQuery: Collection<Row, number> | undefined
  let filteredObserver:
    ReturnType<typeof createLiveQueryObserver<Row, number>> | undefined
  const filtered = new Map<number, Row>()
  const filteredGranular = new Map<number, Row>()
  const fold = (
    table: Map<number, Row>,
    changes: ReadonlyArray<ChangeMessage<Row, number>>,
  ) => {
    for (const change of changes) {
      if (change.type === 'delete') table.delete(change.key)
      else table.set(change.key, change.value)
    }
  }
  let phase = 'initial'
  let outerObserverSeen = false
  let observerBeforeReactor = false
  const callbacks: Array<unknown> = []
  const rows = (entries: Iterable<readonly [number, Row]>): Rows =>
    [...entries]
      .map(([key, row]): [number, number] => [key, row.value])
      .sort(([left], [right]) => left - right)
  const view = () => {
    const snapshot = observer.getSnapshot()
    return {
      rows: rows(snapshot.state ?? []),
      consumer: rows(consumer),
      status: snapshot.status,
      receipt: 'fulfilled',
      ...(!cleans(scenario) && {
        downstream: downstream ? rows(downstream.entries()) : [],
        ...(scenario.membership && {
          filtered: rows(filtered),
          filteredQuery: filteredQuery ? rows(filteredQuery.entries()) : [],
          filteredObserver: rows(filteredObserver?.getSnapshot().state ?? []),
          filteredGranular: rows(filteredGranular),
        }),
      }),
    }
  }
  const startCleanup = () => {
    if (cleanupStarted) return
    cleanupStarted = true
    phase = 'cleanup pending'
    cleanupState = 'pending'
    cleanup = root.cleanup().then(() => {
      cleanupState = 'fulfilled'
    })
  }
  const startReload = () => {
    keepRowsOnReload = true
    reloadState = 'pending'
    reload = source
      .reload()
      .then(
        () => {
          reloadState = 'fulfilled'
        },
        (error: unknown) => {
          reloadState = 'rejected'
          throw error
        },
      )
      .finally(() => {
        keepRowsOnReload = false
      })
  }
  const subscribeReactor = () => {
    const subscription = target.subscribeChanges(
      (changes) => {
        if (!armed) {
          if (
            scenario.nestedCleanup &&
            !cleanupStarted &&
            changes.some(
              ({ key, value: row }) =>
                key === keyOffset && row.value === value + 100,
            )
          )
            startCleanup()
          return
        }
        armed = false
        observerBeforeReactor = outerObserverSeen
        reacted = true
        outerKeys = changes.length
        if (scenario.reaction === 'cleanup inside') startCleanup()
        else if (scenario.reaction === 'reload inside') startReload()
        else if (mutates(scenario)) {
          mutation = createTransaction({
            autoCommit: false,
            mutationFn: async () => {},
          })
          mutation.mutate(() => {
            if (scenario.reaction === 'delete') target.delete(keyOffset)
            else if (scenario.reaction === 'update')
              target.update(keyOffset, (row) => {
                row.value = value + 100
                row.eligible = scenario.membership?.[2] ?? true
              })
            else if (scenario.reaction === 'unrelated')
              target.update(keyOffset + rowCount, (row) => {
                row.value = value + 100
              })
            else
              target.insert({
                ...target.get(keyOffset)!,
                id: keyOffset + rowCount + 1,
                value: value + 100,
                ...(scenario.receiver === 'facade' && {
                  $key: keyOffset + rowCount + 1,
                }),
              })
          })
        }
      },
      { includeInitialState: false },
    )
    subscriptions.push(() => subscription.unsubscribe())
  }
  return withOracleCleanup(async () => {
    if (scenario.restartInsideStatus)
      subscriptions.push(
        root.on('status:change', ({ status }) => {
          if (status !== 'cleaned-up' || restartedInsideStatus) return
          restartedInsideStatus = true
          phase = 'restart'
          statusRestart = root.preload()
          void statusRestart.catch(() => {})
        }),
      )
    for (let index = 0; index < history.leadingSubscribers; index++) {
      const subscription = target.subscribeChanges(
        () => {
          leadingCalls++
        },
        { includeInitialState: false },
      )
      subscriptions.push(() => subscription.unsubscribe())
    }
    if (!scenario.observerFirst) subscribeReactor()
    subscriptions.push(
      observer.subscribe(
        (changes: Array<ChangeMessage<Row, number>> | undefined) => {
          observerNotifications++
          if (phase === 'outer') outerObserverSeen = true
          if (scenario.mode === 'granular' && changes)
            for (const change of changes) {
              if (change.type === 'delete') consumer.delete(change.key)
              else consumer.set(change.key, change.value)
            }
          else {
            consumer.clear()
            for (const [key, row] of observer.getSnapshot().state ?? [])
              consumer.set(key, row)
          }
          callbacks.push({
            phase,
            ...view(),
            changes: changes?.map(({ type, key }) => ({ type, key })),
          })
        },
      ),
    )
    if (!cleans(scenario)) {
      const receivingQuery = createCollection(
        liveQueryCollectionOptions({
          getKey: (row: Row) => row.id,
          gcTime: Infinity,
          query: (q) =>
            q.from({ row: target }).select(({ row }) => ({
              id: row.id,
              value: row.value,
              eligible: row.eligible,
            })),
        }),
      )
      // The receiving key callback returns numbers; the options type widens its key.
      downstream = receivingQuery as unknown as Collection<Row, number>
      await receivingQuery.preload()
    }
    if (scenario.membership) {
      const listening = target.subscribeChanges(
        (changes) => fold(filtered, changes),
        {
          includeInitialState: true,
          where: (row) => eq(row.eligible, true),
        },
      )
      subscriptions.push(() => listening.unsubscribe())
      filteredQuery = createCollection(
        liveQueryCollectionOptions({
          gcTime: Infinity,
          getKey: (row: Row) => row.id,
          query: (q) =>
            q
              .from({ row: target })
              .where(({ row }) => eq(row.eligible, true))
              .select(({ row }) => ({
                id: row.id,
                value: row.value,
                eligible: row.eligible,
              })),
        }),
      ) as unknown as Collection<Row, number>
      await filteredQuery.preload()
      filteredObserver = createLiveQueryObserver(filteredQuery, {
        mode: scenario.mode,
      })
      subscriptions.push(
        filteredObserver.subscribe((changes) => {
          if (changes) fold(filteredGranular, changes)
        }),
      )
    }
    if (scenario.observerFirst) subscribeReactor()
    phase = 'outer'
    armed = true
    writer.begin()
    for (const [id, previous] of backend) {
      const index =
        scenario.receiver === 'root'
          ? previous.kind === 'parent'
            ? id - 1000
            : id - keyOffset
          : id - keyOffset
      if (index < 0 || index >= rowCount) continue
      const row = {
        ...previous,
        value: value + index,
        eligible: index === 0 ? (scenario.membership?.[1] ?? true) : true,
      }
      backend.set(id, row)
      writer.write({ type: 'update', value: row })
    }
    try {
      const sourceReceipt = writer.commit()
      if (scenario.reaction === 'cleanup outside') startCleanup()
      if (scenario.reaction === 'reload outside') startReload()
      if (scenario.heldCleanup && cleanup) {
        await Promise.resolve()
        const pendingCallbacks = callbacks.filter(
          (entry) => (entry as { phase: string }).phase === 'cleanup pending',
        )
        observe('cleanup held', {
          cleanupState,
          adapterEntered: adapterCleanupEntered,
          rootStatus: root.status,
          callbacks: pendingCallbacks,
        })
        heldCleanupObserved =
          cleanupState === 'pending' && adapterCleanupEntered
        releaseCleanup()
      }
      if (scenario.restartInsideStatus)
        observe('restart before applied settlement', {
          rootStatus: root.status,
          sourceStatus: source.status,
          rows: rows(target.entries()),
        })
      await sourceReceipt
      if (scenario.restartInsideStatus)
        observe('restart before cleanup settlement', {
          rootStatus: root.status,
          sourceStatus: source.status,
          rows: rows(target.entries()),
        })
      await cleanup
      if (scenario.restartInsideStatus)
        observe('restart awaiting readiness', {
          rootStatus: root.status,
          sourceStatus: source.status,
          rows: rows(target.entries()),
        })
      // The original applied write and cleanup have settled, and every input
      // here is eager with its only resource-release gate already opened.
      // Record a missing graph handoff instead of awaiting an orphaned job.
      if (scenario.restartInsideStatus && root.status !== 'ready') {
        observe('eager restart unready', {
          rootStatus: root.status,
          sourceStatus: source.status,
          rows: rows(target.entries()),
        })
        return
      }
      await statusRestart
      if (scenario.restartInsideStatus)
        observe('restart reached readiness', {
          rootStatus: root.status,
          sourceStatus: source.status,
          rows: rows(target.entries()),
        })
      await reload
    } catch (error) {
      productFailure('source publication', error)
      return
    }
    let receipt = 'fulfilled'
    try {
      await rootReceipt
    } catch {
      receipt = 'rejected'
    }
    await Promise.resolve()
    observe('after reentry', { ...view(), receipt })
    if (cleans(scenario)) {
      if (scenario.changedRestart) {
        writer.begin()
        for (const [id, previous] of backend) {
          const row = { ...previous, value: previous.value + 10 }
          backend.set(id, row)
          writer.write({ type: 'update', value: row })
        }
        await writer.commit()
      }
      phase = 'restart'
      await root.preload()
      await Promise.resolve()
      const replacement =
        scenario.receiver === 'facade'
          ? (
              root.get(keyOffset) as unknown as {
                children: Collection<Row, number>
              }
            ).children
          : target
      observe('after restart', {
        ...view(),
        receipt,
        replacement: rows(replacement.entries()),
      })
    } else if (mutation) {
      phase = 'rollback'
      try {
        mutation.rollback()
      } catch (error) {
        productFailure('optimistic rollback', error)
        return
      }
      observe('after rollback', { ...view(), receipt })
    }
    observe('callback observations', callbacks)
    observe('reentry premise', {
      reacted,
      observerNotifications,
      outerKeys,
      leadingCalls,
      observerBeforeReactor,
      syncRuns,
      reload: reloadState,
      heldCleanupObserved,
      restartedInsideStatus,
      filteredReady:
        !scenario.membership ||
        (filteredQuery?.status === 'ready' &&
          filteredObserver?.getSnapshot().status === 'ready'),
    })
  }, [
    () => releaseCleanup(),
    () => {
      if (mutation?.state === 'pending') mutation.rollback()
    },
    () => {
      for (const stop of subscriptions) stop()
    },
    () => observer.dispose(),
    () => filteredObserver?.dispose(),
    () => filteredQuery?.cleanup(),
    () => downstream?.cleanup(),
    () => root.cleanup(),
    () => source.cleanup(),
  ]).catch((error: unknown) => {
    if (!productFailed) throw error
    observe('secondary cleanup failure', describeOracleCleanupError(error))
  })
}
