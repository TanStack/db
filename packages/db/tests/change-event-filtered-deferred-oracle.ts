import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createLiveQueryObserver } from '../src/live-query-observer.js'
import { eq, liveQueryCollectionOptions } from '../src/query/index.js'
import {
  describeOracleCleanupError,
  withOracleCleanup,
} from './oracle-cleanup.js'
import type { Collection } from '../src/collection/index.js'
import type { ChangeMessage, SyncConfig } from '../src/types.js'
import type { Observation, Verdict } from './oracle-property.js'

/**
 * The change-message contract owes a valid keyed stream, also when several
 * authored transitions of one key share a deferred callback. A filtered set
 * starts from its selected rows, then each insert names an absent key and each
 * update/delete a present key. Folding the stream and reading the real query
 * must give the authored final selection. This is the existing primary change-
 * event owner's reconstruction and same-key causal-order law; callback counts
 * and raw before-images under callback reentry are not judged here.
 *
 * All initial/middle/final memberships cross two source updates (or update then
 * delete) behind one real publication deferral. An untouched matching anchor
 * distinguishes an omitted callback/query from an empty selected target row.
 * The model uses authored rows and a native boolean selection. The checker
 * folds raw recorded messages without production classifiers or D2 helpers.
 */
type Row = { id: number; value: number; eligible: boolean }
type Case = {
  initial: boolean
  middle: boolean
  final: boolean
  remove: boolean
}
export type FilteredDeferredHistory = {
  key: number
  value: number
  scenario: Case
}
export const filteredDeferredCases: Array<Case> = [false, true].flatMap(
  (initial) =>
    [false, true].flatMap((middle) =>
      [false, true].flatMap((remove) =>
        (remove ? [false] : [false, true]).map((final) => ({
          initial,
          middle,
          final,
          remove,
        })),
      ),
    ),
)
export const filteredDeferredName = ({
  initial,
  middle,
  final,
  remove,
}: Case) =>
  `${Number(initial)}${Number(middle)}${Number(final)}:${remove ? 'delete' : 'update'}`
export const filteredDeferredArbitrary = fc.record({
  key: fc.integer({ min: 1, max: 40 }),
  value: fc.integer({ min: 1, max: 50 }),
  scenario: fc.constantFrom(...filteredDeferredCases),
})
export const filteredDeferredLaw =
  'Each filtered deferred change is valid for its keyed consumer, whose rows and real downstream query agree with the authored final selection.'
export function modelFilteredDeferred({
  key,
  value,
  scenario,
}: FilteredDeferredHistory) {
  const anchor: Row = { id: key + 1, value: 0, eligible: true }
  const target: Row = { id: key, value, eligible: scenario.initial }
  return {
    initial: [target, anchor].filter((row) => row.eligible),
    final: [
      ...(scenario.remove
        ? []
        : [{ ...target, value: value + 2, eligible: scenario.final }]),
      anchor,
    ].filter((row) => row.eligible),
  }
}
type Trace = {
  batches: Array<{ phase: string; changes: Array<ChangeMessage<Row, number>> }>
  source: Array<Row>
  query: Array<Row>
  observer: Array<Row>
  silentWhileHeld: boolean
  rawPublished: boolean
}
const order = (rows: Iterable<Row>) => [...rows].sort((a, b) => a.id - b.id)
export function reachedFilteredDeferred(
  history: FilteredDeferredHistory,
  trace: ReadonlyArray<Observation>,
) {
  const seen = trace.find((entry) => entry.checkpoint === 'filtered deferred')
    ?.value as Trace | undefined
  return seen?.silentWhileHeld && seen.rawPublished
    ? [filteredDeferredName(history.scenario)]
    : []
}
export function checkFilteredDeferred(
  history: FilteredDeferredHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelFilteredDeferred>,
): Verdict {
  const fail = (
    checkpoint: string,
    difference: string,
    actual?: unknown,
  ): Verdict => ({
    kind: 'violation',
    checkpoint,
    law: filteredDeferredLaw,
    difference,
    values: { actual, expected },
  })
  const thrown = trace.find(
    (entry) => entry.checkpoint === 'unexpected product throw',
  )
  if (thrown)
    return fail(
      'filtered deferred action',
      'a legal deferred source write threw',
      thrown.value,
    )
  if (!reachedFilteredDeferred(history, trace).length)
    return fail(
      'filtered deferred premise',
      'the two held writes and actual publication were not reached',
    )
  const seen = trace.find((entry) => entry.checkpoint === 'filtered deferred')!
    .value as Trace
  const consumer = new Map<number, Row>()
  const same = (left: Array<Row>, right: Array<Row>) =>
    JSON.stringify(order(left)) === JSON.stringify(order(right))
  for (const phase of ['initial', 'deferred']) {
    for (const { changes } of seen.batches.filter(
      (batch) => batch.phase === phase,
    ))
      for (const change of changes) {
        if (change.key !== change.value.id)
          return fail(
            'filtered deferred key',
            'a message key differs from its authored row ID',
            change,
          )
        if (
          change.type !== 'insert' &&
          JSON.stringify(
            change.type === 'update' ? change.previousValue : change.value,
          ) !== JSON.stringify(consumer.get(change.key))
        )
          return fail(
            'filtered deferred causal value',
            'a non-reentrant causal message does not name its consumer row',
            { change, previous: consumer.get(change.key) },
          )
        if ((change.type === 'insert') === consumer.has(change.key))
          return fail(
            'filtered deferred message validity',
            `${change.type} names a key with the wrong consumer presence`,
            {
              change,
              consumer: order(consumer.values()),
              batches: seen.batches,
            },
          )
        if (change.type === 'delete') consumer.delete(change.key)
        else consumer.set(change.key, change.value)
      }
    if (phase === 'initial' && !same([...consumer.values()], expected.initial))
      return fail(
        'filtered initial selection',
        'the subscribed initial rows differ from the authored selection',
        [...consumer.values()],
      )
  }
  for (const [name, rows] of [
    ['consumer', [...consumer.values()]],
    ['source', seen.source],
    ['query', seen.query],
    ['observer', seen.observer],
  ] as const)
    if (!same([...rows], expected.final))
      return fail(
        'filtered deferred final sets',
        `${name} differs from the authored selected rows`,
        rows,
      )
  return { kind: 'pass' }
}

// Both hosts run this exact source/deferral path. Rows are projected at capture
// time so later cleanup or publication cannot rewrite earlier recorded values.
export async function driveFilteredDeferred(
  history: FilteredDeferredHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const { key, value, scenario } = history
  let writer!: Parameters<SyncConfig<Row, number>['sync']>[0]
  const source = createCollection<Row, number>({
    gcTime: Infinity,
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: 'full',
      sync(params) {
        writer = params
        params.begin()
        params.write({
          type: 'insert',
          value: { id: key, value, eligible: scenario.initial },
        })
        params.write({
          type: 'insert',
          value: { id: key + 1, value: 0, eligible: true },
        })
        params.commit()
        params.markReady()
      },
    },
  })
  const releases: Array<() => void> = []
  let query: Collection<Row, number> | undefined
  let observer:
    ReturnType<typeof createLiveQueryObserver<Row, number>> | undefined
  let publication: ReturnType<typeof source._deferPublication> | undefined
  const batches: Trace['batches'] = []
  const raw: Array<unknown> = []
  let phase = 'initial'
  const row = ({ id, value: n, eligible }: Row): Row => ({
    id,
    value: n,
    eligible,
  })
  return withOracleCleanup(async () => {
    await source.preload()
    const subscription = source.subscribeChanges(
      (changes) =>
        batches.push({
          phase,
          changes: changes.map((change) => ({
            ...change,
            value: row(change.value),
            ...(change.previousValue && {
              previousValue: row(change.previousValue),
            }),
          })),
        }),
      { includeInitialState: true, where: (ref) => eq(ref.eligible, true) },
    )
    releases.push(() => subscription.unsubscribe())
    const unfiltered = source.subscribeChanges((changes) => raw.push(changes), {
      includeInitialState: false,
    })
    releases.push(() => unfiltered.unsubscribe())
    query = createCollection(
      liveQueryCollectionOptions({
        gcTime: Infinity,
        getKey: (item: Row) => item.id,
        query: (q) =>
          q
            .from({ item: source })
            .where(({ item }) => eq(item.eligible, true))
            .select(({ item }) => ({
              id: item.id,
              value: item.value,
              eligible: item.eligible,
            })),
      }),
    ) as unknown as Collection<Row, number>
    await query.preload()
    observer = createLiveQueryObserver(query, { mode: 'granular' })
    releases.push(observer.subscribe(() => {}))
    phase = 'deferred'
    const before = batches.length
    publication = source._deferPublication()
    try {
      writer.begin()
      writer.write({
        type: 'update',
        value: { id: key, value: value + 1, eligible: scenario.middle },
      })
      await writer.commit()
      writer.begin()
      if (scenario.remove) writer.write({ type: 'delete', key })
      else
        writer.write({
          type: 'update',
          value: { id: key, value: value + 2, eligible: scenario.final },
        })
      await writer.commit()
      const silentWhileHeld = before === batches.length && raw.length === 0
      publication.publish()
      observe('filtered deferred', {
        batches,
        source: [...source.values()].filter((item) => item.eligible).map(row),
        query: [...query.values()].map(row),
        observer: [...(observer.getSnapshot().state?.values() ?? [])].map(row),
        silentWhileHeld,
        rawPublished: raw.length > 0,
      } satisfies Trace)
    } catch (error) {
      observe('unexpected product throw', describeOracleCleanupError(error))
    }
  }, [
    () => publication?.discard(),
    () => {
      for (const release of releases) release()
    },
    () => observer?.dispose(),
    () => query?.cleanup(),
    () => source.cleanup(),
  ])
}
