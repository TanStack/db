import fc from 'fast-check'
import { hashKey } from '@tanstack/query-core'
import { getLoadSubsetDemandKey } from '@tanstack/db'
import { differs, pass, violation } from '../../db/tests/oracle-property.js'
import {
  categorySubset,
  createOwnershipStorage,
  createPersistedOwnershipFixture,
  persistedOwners,
  runCleanups,
  storedItems,
} from './ownership-lifecycle-support.js'
import type { Observation } from '../../db/tests/oracle-property.js'
import type { QueryFunctionContext } from '@tanstack/query-core'
import type { Item } from './ownership-lifecycle-support.js'

/**
 * A retained subset owes its own reconciliation after full application.
 * The authored provider response grants ownership to its full and exact
 * scopes. The controlled storage observation reads published rows and durable
 * row owners, and witnesses removal of the retained revalidation marker.
 */
export const retainedLeaseLaw = {
  statement:
    'a retained Query lease reconciles its own rows and removes its marker at applied settlement',
  authority:
    'Query collection guide, QueryFn and Predicate Push-Down; LoadSubsetFn; full-source reuse review, persisted retained-scope exception.',
  limits:
    'One retained detail row is omitted, unchanged or moved. Controlled persisted storage and a real QueryClient; no native storage or time-based expiry.',
}
const outcomes = ['omitted', 'unchanged', 'moved'] as const
type RetainedHistory = { result: (typeof outcomes)[number]; label: number }

export const retainedLeaseHistories = {
  arbitrary: fc.record({
    result: fc.constantFrom(...outcomes),
    label: fc.nat(100),
  }),
  fixedSeeds: [20261201],
  runs: 6,
  states: [...outcomes],
  constructed: outcomes.map((result) => ({
    name: result,
    enters: [result],
    build: (base: RetainedHistory): RetainedHistory => ({ ...base, result }),
  })),
}

function retainedRow(history: RetainedHistory): Item {
  return { id: 'detail-row', category: 'detail', name: 'row ' + history.label }
}

function currentSource(history: RetainedHistory): Array<Item> {
  const old = retainedRow(history)
  if (history.result === 'omitted') return []
  return [history.result === 'moved' ? { ...old, category: 'list' } : old]
}

export function modelRetainedLease(history: RetainedHistory) {
  const rows = currentSource(history)
  return {
    requests: ['full', 'exact'],
    publicRows: rows,
    durableRows: rows,
    owners:
      history.result === 'omitted'
        ? []
        : history.result === 'moved'
          ? ['full']
          : ['exact', 'full'],
    retentionPending: false,
  }
}

function requestScope({ meta }: QueryFunctionContext) {
  const request = meta?.loadSubsetOptions
  return request?.where === undefined ? 'full' : 'exact'
}

export async function driveRetainedLease(
  history: RetainedHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const id = 'retained-full-source-lease'
  const old = retainedRow(history)
  const subset = categorySubset('detail')
  const fullHash = hashKey([id])
  const exactHash = hashKey([id, getLoadSubsetDemandKey(subset)])
  const retentionKey = 'queryCollection:gc:' + exactHash
  const storage = createOwnershipStorage({
    rows: new Map([[old.id, old]]),
    rowMetadata: new Map([
      [old.id, { queryCollection: { owners: { [exactHash]: true } } }],
    ]),
    collectionMetadata: new Map([
      [retentionKey, { queryHash: exactHash, mode: 'until-revalidated' }],
    ]),
  })
  const { collection, queryFn } = createPersistedOwnershipFixture(
    id,
    storage,
    currentSource(history),
  )
  try {
    await collection.stateWhenReady()
    await collection._sync.loadSubset({})
    observe('retained lease after full application', {
      marker: storage.snapshot().collectionMetadata.has(retentionKey),
      fullStarted: queryFn.mock.calls.some(
        ([context]) => requestScope(context) === 'full',
      ),
    })
    try {
      await collection._sync.loadSubset(subset)
    } catch (error) {
      observe(
        'retained lease rejected',
        error instanceof Error ? error.name : typeof error,
      )
      return
    }
    const stored = storage.snapshot()
    observe('retained lease settled', {
      requests: queryFn.mock.calls.map(([context]) =>
        context.meta?.loadSubsetOptions?.where === undefined ? 'full' : 'exact',
      ),
      publicRows: collection.toArray.map(({ id: key, category, name }) => ({
        id: key,
        category,
        name,
      })),
      durableRows: storedItems(storage),
      owners: persistedOwners(stored.rowMetadata, old.id)
        .map((hash) =>
          hash === fullHash ? 'full' : hash === exactHash ? 'exact' : 'unknown',
        )
        .sort(),
      retentionPending: stored.collectionMetadata.has(retentionKey),
    })
  } finally {
    await runCleanups()
  }
}

export function reachedRetainedLease(
  history: RetainedHistory,
  trace: ReadonlyArray<Observation>,
) {
  const prepared = trace.find(
    ({ checkpoint }) => checkpoint === 'retained lease after full application',
  )?.value as { marker: boolean; fullStarted: boolean } | undefined
  return prepared?.marker && prepared.fullStarted ? [history.result] : []
}

export function checkRetainedLease(
  history: RetainedHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelRetainedLease(history),
) {
  const law = retainedLeaseLaw.statement
  if (!reachedRetainedLease(history, trace).length)
    return violation(
      'retained lease after full application',
      'the retained marker and applied full premise did not coexist',
      law,
    )
  return (
    differs(
      'retained lease settled',
      law,
      trace.find(({ checkpoint }) => checkpoint === 'retained lease settled')
        ?.value,
      expected,
    ) ?? pass
  )
}
