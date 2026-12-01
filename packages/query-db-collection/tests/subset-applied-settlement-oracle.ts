import fc from 'fast-check'
import { QueryClient } from '@tanstack/query-core'
import {
  BTreeIndex,
  IR,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
  eq,
  getLoadSubsetDemandKey,
  isUndefined,
  whenSyncAccepted,
} from '@tanstack/db'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup.js'
import { createDeferred } from '../../db/src/deferred.js'
import {
  compileSingleRowExpression,
  toBooleanPredicate,
} from '../../db/src/query/compiler/evaluators.js'
import { queryCollectionOptions } from '../src/query.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'
import type { LoadSubsetOptions } from '@tanstack/db'

/**
 * A successful Query subset load waits for each source receipt that establishes
 * its answer (glossary: applied settlement; ARCHITECTURE: Source cancellation
 * and applied settlement). A waiting ordered window receives that same source
 * obligation. Provider completion and acceptance do not establish application.
 *
 * The independent model filters three authored root keys by one authored marker.
 * The driver holds an unrelated real optimistic transaction in the Query source,
 * then observes a provider answer, acceptance and application of its source
 * receipt, and the exact demand's load outcome. It never parks only a returned
 * wrapper Promise. Node and Chromium receive the same histories and judgment.
 * Empty answers matter: a correct eventual row set can still hide early load or
 * window fulfillment. These bounded fixtures require an actual pending receipt;
 * they impose no exact commit count or callback order.
 */
export const sourceAppliedLaw = {
  statement:
    'A Query subset load and its waiting window cannot fulfill before its establishing source application',
  authority:
    'docs/contributing/glossary.md, applied settlement; live-query ARCHITECTURE.md, Source cancellation and applied settlement and Atomic window publication.',
  limits:
    'One real QueryClient, an unrelated persisting source transaction, an empty or one-row provider answer, and a direct load or widening ordered anti-join window. No remote provider, cancellation or persistence-wrapper claim.',
}
const sourceAppliedCells = (['direct source', 'window'] as const).flatMap(
  (path) => [false, true].map((nonempty) => ({ path, nonempty })),
)
export const sourceAppliedState = ({
  path,
  nonempty,
}: Pick<SourceAppliedHistory, 'path' | 'nonempty'>) =>
  `${path}: ${nonempty ? 'one-row' : 'empty'} answer accepted behind source persistence`
export const sourceAppliedHistories = {
  arbitrary: fc.record({
    path: fc.constantFrom('direct source' as const, 'window' as const),
    nonempty: fc.boolean(),
    keyOffset: fc.integer({ min: 0, max: 40 }),
  }),
  fixedSeeds: [20261201],
  runs: 8,
  states: sourceAppliedCells.map(sourceAppliedState),
  constructed: sourceAppliedCells.map((cell) => ({
    name: sourceAppliedState(cell),
    enters: [sourceAppliedState(cell)],
    build: (base: SourceAppliedHistory): SourceAppliedHistory => ({
      ...base,
      ...cell,
    }),
  })),
}

// Only authored keys decide rows. The source result removes the matching root;
// no production demand key, cache state or receipt decides an expected row.
export function modelSourceApplied(history: SourceAppliedHistory) {
  const roots = [1, 2, 3].map((key) => key + history.keyOffset)
  const source = history.nonempty
    ? [history.keyOffset + (history.path === 'window' ? 2 : 1)]
    : []
  return {
    before: { source: [] as Array<number>, window: roots.slice(0, 1) },
    after: {
      source,
      window: roots.filter((id) => !source.includes(id)).slice(0, 2),
    },
  }
}

type SourceApplicationCut = {
  blocker?: string
  receipts: Array<{ acceptance: Outcome; application: Outcome }>
  loads: Array<{ answered?: boolean; outcome: Outcome }>
  operation: Outcome
  sourceBase: Array<number>
  window?: Array<number>
}
const cut = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((entry) => entry.checkpoint === checkpoint)?.value as
    SourceApplicationCut | undefined

// Reach records the actual answered demand and accepted pending receipt. Load
// and window correctness are deliberately absent: a wrong early outcome still
// reaches the state whose law must reject it.
export function reachedSourceApplied(
  history: SourceAppliedHistory,
  trace: ReadonlyArray<Observation>,
) {
  const held = cut(trace, 'while source application held')
  return held?.blocker === 'persisting' &&
    held.receipts.some(
      ({ acceptance, application }) =>
        acceptance === 'fulfilled' && application === 'pending',
    ) &&
    held.loads.some(({ answered }) => answered)
    ? [sourceAppliedState(history)]
    : []
}
export function checkSourceApplied(
  history: SourceAppliedHistory,
  trace: ReadonlyArray<Observation>,
  expected = modelSourceApplied(history),
): Verdict {
  const before = cut(trace, 'while source application held')
  const after = cut(trace, 'after source application')
  const fail = (checkpoint: string, difference: string): Verdict => ({
    kind: 'violation',
    law: sourceAppliedLaw.statement,
    checkpoint,
    difference,
  })
  if (
    !before ||
    !after ||
    !reachedSourceApplied(history, trace).includes(sourceAppliedState(history))
  )
    return fail(
      'source application premise',
      'the answered demand did not establish an accepted pending source receipt',
    )
  const loads = before.loads.filter(({ answered }) => answered)
  if (
    loads.some(({ outcome }) => outcome !== 'pending') ||
    before.operation !== 'pending'
  )
    return fail(
      'while source application held',
      'load or window fulfilled before its establishing source application',
    )
  if (
    JSON.stringify(before.sourceBase) !==
      JSON.stringify(expected.before.source) ||
    (history.path === 'window' &&
      JSON.stringify(before.window) !== JSON.stringify(expected.before.window))
  )
    return fail(
      'while source application held',
      'source or graph published proposed rows before application',
    )
  if (
    after.operation !== 'fulfilled' ||
    after.receipts.some(({ application }) => application !== 'fulfilled') ||
    after.loads.some(({ outcome }) => outcome !== 'fulfilled')
  )
    return fail(
      'after source application',
      'source application did not fulfill the owed load/window',
    )
  if (
    JSON.stringify(after.sourceBase) !==
      JSON.stringify(expected.after.source) ||
    (history.path === 'window' &&
      JSON.stringify(after.window) !== JSON.stringify(expected.after.window))
  )
    return fail(
      'after source application',
      'applied rows differ from authored marker facts',
    )
  return { kind: 'pass' }
}
export const sourceAppliedCalibrations = [
  {
    name: 'an answered source load fulfills before its application',
    cell: { path: 'direct source', nonempty: false } as const,
    change: 'load',
  },
  {
    name: 'an unchanged wider window fulfills before its source application',
    cell: { path: 'window', nonempty: false } as const,
    change: 'window',
  },
  {
    name: 'a constructed source hold loses its application premise',
    cell: { path: 'window', nonempty: true } as const,
    change: 'premise',
  },
].map(({ name, cell, change }) => ({
  name,
  law: sourceAppliedLaw.statement,
  history: { constructed: sourceAppliedState(cell) },
  corrupt: (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) => {
      if (entry.checkpoint !== 'while source application held') return entry
      const value = entry.value as SourceApplicationCut
      return {
        ...entry,
        value:
          change === 'load'
            ? {
                ...value,
                loads: value.loads.map((load) => ({
                  ...load,
                  outcome: 'fulfilled',
                })),
              }
            : change === 'window'
              ? { ...value, operation: 'fulfilled' }
              : { ...value, receipts: [] },
      }
    }),
}))

type Marker = { id: number; rowId: number }
type Root = { id: number }
export type SourceAppliedHistory = {
  path: 'direct source' | 'window'
  nonempty: boolean
  keyOffset: number
}
type Outcome = 'pending' | 'fulfilled' | 'rejected'

const hostTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const demandKey = (request: LoadSubsetOptions): string => {
  const key = getLoadSubsetDemandKey(request)
  if (key === undefined)
    throw new Error('The numeric fixture demand has no canonical key')
  return key
}

// The driver controls actual persistence rather than a returned wrapper
// Promise. No expected result is derived from Collection queue contents.
export async function driveSourceApplied(
  history: SourceAppliedHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const persistence = createDeferred<void>()
  const committedWhileHeld = createDeferred<void>()
  const client = new QueryClient({
    defaultOptions: {
      queries: { gcTime: Infinity, staleTime: Infinity, retry: false },
    },
  })
  let phase: 'initial' | 'held' | 'released' =
    history.path === 'window' ? 'initial' : 'held'
  const receipts: Array<{
    phase: string
    acceptance: Outcome
    application: Outcome
  }> = []
  const loads: Array<{
    phase: string
    demand: string
    outcome: Outcome
    synchronous: boolean
  }> = []
  const answered = new Set<string>()
  const markerIds = () =>
    [...markers.base.values()].map(({ id }) => id).sort((a, b) => a - b)
  const options = queryCollectionOptions<Marker>({
    id: 'fpm-u02-' + history.path + '-' + history.nonempty,
    queryClient: client,
    queryKey: ['fpm-u02', history.path, history.nonempty],
    getKey: ({ id }) => id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    gcTime: Infinity,
    retry: false,
    queryFn: (context) => {
      const request: LoadSubsetOptions = context.meta?.loadSubsetOptions ?? {}
      const row: Marker = {
        id: history.keyOffset + (history.path === 'window' ? 2 : 1),
        rowId: history.keyOffset + (history.path === 'window' ? 2 : 1),
      }
      const predicate = request.where
        ? compileSingleRowExpression(request.where)
        : undefined
      const rows =
        phase !== 'initial' &&
        history.nonempty &&
        (!predicate || toBooleanPredicate(predicate(row)))
          ? [row]
          : []
      if (phase === 'held') answered.add(demandKey(request))
      observe('provider result', {
        phase,
        demand: demandKey(request),
        ids: rows.map(({ id }) => id),
      })
      return Promise.resolve(rows)
    },
  })
  const markers = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params) =>
        options.sync.sync({
          ...params,
          commit: (signal) => {
            const receipt = params.commit(signal)
            const accepted = whenSyncAccepted(receipt)
            const record = {
              phase,
              acceptance:
                accepted === true
                  ? ('fulfilled' as const)
                  : ('pending' as const),
              application:
                receipt === true
                  ? ('fulfilled' as const)
                  : ('pending' as const),
            } as { phase: string; acceptance: Outcome; application: Outcome }
            receipts.push(record)
            if (accepted !== true)
              void accepted.then(
                () => {
                  record.acceptance = 'fulfilled'
                },
                () => {
                  record.acceptance = 'rejected'
                },
              )
            if (receipt !== true)
              void receipt.then(
                () => {
                  record.application = 'fulfilled'
                },
                () => {
                  record.application = 'rejected'
                },
              )
            if (phase === 'held') committedWhileHeld.resolve()
            return receipt
          },
        }),
    },
  })
  const load = markers._sync.loadSubset.bind(markers._sync)
  markers._sync.loadSubset = (request: LoadSubsetOptions) => {
    const result = load(request)
    const record = {
      phase,
      demand: demandKey(request),
      outcome: result === true ? ('fulfilled' as const) : ('pending' as const),
      synchronous: result === true,
    } as (typeof loads)[number]
    loads.push(record)
    if (result !== true)
      void result.then(
        () => {
          record.outcome = 'fulfilled'
          observe('load fulfilled', {
            demand: record.demand,
            issued: record.phase,
            phase,
            sourceBase: markerIds(),
            applications: receipts.map((r) => ({ ...r })),
          })
        },
        (error: unknown) => {
          record.outcome = 'rejected'
          observe('load rejected', {
            phase,
            name: error instanceof Error ? error.name : String(error),
          })
        },
      )
    return result
  }
  const roots = createCollection<Root>({
    id: 'fpm-u02-roots',
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    getKey: ({ id }) => id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const id of [1, 2, 3].map((key) => key + history.keyOffset))
          write({ type: 'insert', value: { id } })
        commit()
        markReady()
      },
    },
  })
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: roots })
      .leftJoin({ marker: markers }, ({ row, marker }) =>
        eq(row.id, marker.rowId),
      )
      .where(({ marker }) => isUndefined(marker.rowId))
      .orderBy(({ row }) => row.id)
      .limit(1)
      .select(({ row }) => ({ id: row.id })),
  )
  let blocker: ReturnType<typeof createTransaction> | undefined
  let pending: Promise<unknown> | undefined
  let operation: Outcome = 'pending'
  const stop = markers.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  await withOracleCleanup(async () => {
    if (history.path === 'window') {
      await live.preload()
      observe(
        'initial window',
        live.toArray.map(({ id }) => id),
      )
      phase = 'held'
    }
    blocker = createTransaction({ mutationFn: () => persistence.promise })
    blocker.mutate(() =>
      markers.insert({
        id: history.keyOffset + 999,
        rowId: history.keyOffset + 999,
      }),
    )
    const result =
      history.path === 'direct source'
        ? markers._sync.loadSubset({
            where: new IR.Func('eq', [
              new IR.PropRef(['rowId']),
              new IR.Value(history.keyOffset + 1),
            ]),
          })
        : live.utils.setWindow({ offset: 0, limit: 2 })
    pending = Promise.resolve(result === true ? undefined : result).then(
      () => {
        operation = 'fulfilled'
      },
      () => {
        operation = 'rejected'
      },
    )
    await committedWhileHeld.promise
    await hostTurn()
    observe('while source application held', {
      blocker: blocker.state,
      receipts: receipts
        .filter((r) => r.phase === 'held')
        .map((r) => ({ ...r })),
      loads: loads
        .filter((r) => r.phase === 'held')
        .map((r) => ({ ...r, answered: answered.has(r.demand) })),
      operation,
      sourceBase: markerIds(),
      window:
        history.path === 'window'
          ? live.toArray.map(({ id }) => id)
          : undefined,
    })
    phase = 'released'
    persistence.resolve()
    await blocker.when('settled')
    await pending
    await hostTurn()
    observe('after source application', {
      receipts: receipts
        .filter((r) => r.phase === 'held')
        .map((r) => ({ ...r })),
      loads: loads.filter((r) => r.phase === 'held').map((r) => ({ ...r })),
      operation,
      sourceBase: markerIds(),
      window:
        history.path === 'window'
          ? live.toArray.map(({ id }) => id)
          : undefined,
    })
  }, [
    () => persistence.resolve(),
    () => blocker?.when('settled').catch(() => undefined),
    () => pending?.catch(() => undefined),
    () => stop.unsubscribe(),
    () => live.cleanup(),
    () => markers.cleanup(),
    () => roots.cleanup(),
    () => client.clear(),
  ])
}
