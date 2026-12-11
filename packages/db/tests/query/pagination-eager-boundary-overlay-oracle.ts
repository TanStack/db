/**
 * An eager ordered window uses the source Collection's visible optimistic
 * rows while a mutation persists, then uses its restored rows after rejection.
 * This companion owns public rows and window fulfillment at the native
 * indexed Collection boundary of OrderedSourceLoader.complete.
 *
 * ```ts
 * await live.preload() // → the first ordered row
 * source.insert(row) // → the optimistic source row has pending writes
 * await live.utils.setWindow({ offset: 1, limit: 1 }) // → the full tuple's row
 * await transaction.when('settled') // → rejection removes the optimistic overlay
 * await live.utils.setWindow({ offset: 2, limit: 1 }) // → the restored source's row
 * ```
 * Why can a leading index choose a different row from the public window?
 * A and Target share their leading value. A has the smaller key, but Target
 * has the earlier secondary value. Some histories add another nonoptimistic
 * member before Target by key but after it by secondary order. That dimension
 * challenges a completion read after one local tied member was delivered.
 * A pending insert or secondary-field update
 * leaves that distinction visible while an explicit window move completes.
 * For every such completed move, the window equals the full ordered slice of
 * the visible source; before fulfillment, publications may retain the old
 * window or expose the completed chosen window. Rejection removes only the
 * optimistic state, and the next completed move uses that restored source.
 * Authority: ARCHITECTURE.md Ordered requests and Atomic window publication;
 * optimistic-history-oracle.ts's optimistic visibility and settlement contract.
 *
 * The existing optimistic model supplies source rows, virtual properties and
 * settlement outcomes. The primary pagination owner's supplied window callback
 * supplies ordered windows. This companion adds neither overlay rules nor a
 * comparator. Its model-only cut names combine a source-model checkpoint and
 * a public window operation. Histories vary both mutations, both directions,
 * direct predicates versus one-to-one matched eager LEFT joins, and one or two
 * nonoptimistic tied targets. A read-only
 * probe verifies the physical tie; actual loader snapshots are recorded apart
 * from that probe. No sampling order, internal boundary row or read count is
 * an expected result.
 *
 * Limits: one held optimistic mutation, eager in-memory sync sources, one
 * physical leading BTree index, homogeneous finite numeric terms and keys,
 * one-row windows, rollback rejection and complete marker coverage. No provider,
 * on-demand, native Query, framework, successful settlement or transfer claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { PropRef } from '../../src/query/ir.js'
import { oracleProperty } from '../oracle-config.js'
import {
  optimisticHistoryModel,
  resolveOptimisticHistory,
} from '../optimistic-history-oracle.js'
import type {
  HistoryRow,
  OptimisticHistory,
} from '../optimistic-history-oracle.js'
import type { Observation, Verdict } from '@tanstack/oracles'
import type { OrderBy } from '../../src/query/ir.js'

const history = fc.record({
  mutation: fc.constantFrom('insert' as const, 'update' as const),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  receiver: fc.constantFrom('predicate' as const, 'joined' as const),
  tiedTargets: fc.constantFrom(1 as const, 2 as const),
  firstId: fc.integer({ min: 1000, max: 1100 }),
  keyStep: fc.integer({ min: 1, max: 5 }),
  rank: fc.integer({ min: -30, max: 30 }),
  rankStep: fc.integer({ min: 1, max: 7 }),
  secondary: fc.integer({ min: -30, max: 30 }),
  secondaryStep: fc.integer({ min: 1, max: 7 }),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
type Route = Pick<
  History,
  'mutation' | 'direction' | 'receiver' | 'tiedTargets'
>
const routes = ([1, 2] as const).flatMap((tiedTargets) =>
  (['insert', 'update'] as const).flatMap((mutation) =>
    (['asc', 'desc'] as const).flatMap((direction) =>
      (['predicate', 'joined'] as const).map((receiver) => ({
        mutation,
        direction,
        receiver,
        tiedTargets,
      })),
    ),
  ),
)
// Keep the original single-target route names and add a disjoint construction
// for each two-target route. Every builder still returns a fresh History.
const routeName = (h: Route) =>
  `${h.receiver} ${h.direction} optimistic ${h.mutation}${h.tiedTargets === 2 ? ' two targets' : ''}`
const facts = [
  'pending overlay',
  'opposite leading tie',
  'native finite move snapshot',
  'rollback then next move',
] as const
const statesFor = (h: Route) =>
  [
    ...facts,
    ...(h.tiedTargets === 2 ? ['opposite nonoptimistic tie samples'] : []),
  ].map((fact) => `${routeName(h)}: ${fact}`)
const constructions = routes.map((route) => ({
  name: routeName(route),
  enters: statesFor(route),
  build: (base: History): History => ({ ...base, ...route }),
}))

// Keys intentionally disagree with secondary order inside the leading tie.
// These authored input rows are shared by the resolver and driver; they hold
// no expected source state or expected window.
function inputs(h: History) {
  const sign = h.direction === 'asc' ? 1 : -1
  const a: HistoryRow = {
    id: h.firstId,
    a: h.rank + sign * h.rankStep,
    b: h.secondary + (h.tiedTargets + 1) * h.secondaryStep,
    c: 1,
  }
  const head: HistoryRow = {
    id: h.firstId + h.keyStep,
    a: h.rank,
    b: h.secondary,
    c: 1,
  }
  const target: HistoryRow = {
    id: h.firstId + (h.tiedTargets + 1) * h.keyStep,
    a: a.a,
    b: h.secondary + h.secondaryStep,
    c: 1,
  }
  const earlierKeyTarget: HistoryRow = {
    id: h.firstId + 2 * h.keyStep,
    a: a.a,
    b: h.secondary + 2 * h.secondaryStep,
    c: 1,
  }
  const targets = h.tiedTargets === 2 ? [earlierKeyTarget, target] : [target]
  const tail: HistoryRow = {
    id: h.firstId + (h.tiedTargets + 2) * h.keyStep,
    a: h.rank + sign * 2 * h.rankStep,
    b: h.secondary,
    c: 1,
  }
  const initial = [head, ...targets, tail]
  if (h.mutation === 'update') initial.push({ ...a, b: a.b + h.secondaryStep })
  const optimistic: OptimisticHistory = {
    initial,
    steps: [
      {
        type: 'edit',
        key: a.id,
        fields: { a: a.a, b: a.b, c: a.c },
        optimistic: true,
      },
      {
        type: 'settle',
        slot: 0,
        success: false,
        cascade: false,
        failure: 'reject',
      },
    ],
  }
  return { a, head, target, targets, tail, initial, optimistic }
}

type SourceRow = HistoryRow & {
  $origin: 'local' | 'remote'
  $hasPendingWrites: boolean
}
type Window = { offset: number; limit: number }
type Snapshot = { rows: Array<number>; window: Window | null }
type Outcome = 'pending' | 'fulfilled' | 'rejected'
type MutationOutcome = Outcome | 'absent'
type Cut = 'initial' | 'immediate edit' | 'held move' | 'rollback' | 'next move'
type Phase = 'pending' | 'move' | 'rollback' | 'next'
type CutObservation = {
  source: Array<SourceRow>
  public: Snapshot
  mutation: MutationOutcome
}
type Publication = { phase: Phase; rows: Array<number> }
type OperationObservation = { status: 'fulfilled' | 'rejected'; error?: string }
const cuts: ReadonlyArray<Cut> = [
  'initial',
  'immediate edit',
  'held move',
  'rollback',
  'next move',
]
const operations = [
  'initial operation',
  'held move operation',
  'next move operation',
] as const
const pendingCuts = ['held move returned', 'next move returned'] as const
const requiredCheckpoints = [
  ...cuts,
  ...operations,
  ...pendingCuts,
  'mutation settlement',
  'physical tie probe',
  'actual native finite snapshot',
  'completed',
]
type WindowModel = (
  rows: ReadonlyArray<HistoryRow>,
  direction: History['direction'],
  offset: number,
) => Array<number>

const sourceRows = (rows: ReadonlyArray<SourceRow>) =>
  rows
    .map(({ id, a, b, c, $origin, $hasPendingWrites }) => ({
      id,
      a,
      b,
      c,
      $origin,
      $hasPendingWrites,
    }))
    .sort((left, right) => left.id - right.id)

// The sole source-state model remains the primary optimistic owner. Window
// results are delegated to the primary pagination owner without reordering or
// manufacturing model rows from production's observations.
function model(h: History, window: WindowModel) {
  const expected = optimisticHistoryModel(
    resolveOptimisticHistory(inputs(h).optimistic),
  )
  const owed = (checkpoint: string) => {
    const value = expected.owed.get(checkpoint)
    if (!value)
      throw new Error(`Missing shared optimistic checkpoint: ${checkpoint}`)
    return value
  }
  const initial = owed('initial')
  const pending = owed('step 0 (edit)')
  const rolledBack = owed('step 1 (settle)')
  const snapshot = (
    rows: ReadonlyArray<HistoryRow>,
    offset: number,
  ): Snapshot => ({
    rows: window(rows, h.direction, offset),
    window: { offset, limit: 1 },
  })
  const initialWindow = snapshot(initial.visible, 0)
  const pendingWindow = snapshot(pending.visible, 0)
  const movedWindow = snapshot(pending.visible, 1)
  const rollbackWindow = snapshot(rolledBack.visible, 1)
  const nextWindow = snapshot(rolledBack.visible, 2)
  const cut = (
    name: Cut,
    value: typeof initial,
    publicValue: Snapshot,
    mutation: MutationOutcome,
  ) => ({
    cut: name,
    source: sourceRows(value.visible),
    public: publicValue,
    mutation,
  })
  return {
    cuts: [
      cut('initial', initial, initialWindow, 'absent'),
      cut(
        'immediate edit',
        pending,
        pendingWindow,
        pending.outcomes[0]!.status,
      ),
      cut('held move', pending, movedWindow, pending.outcomes[0]!.status),
      cut(
        'rollback',
        rolledBack,
        rollbackWindow,
        rolledBack.outcomes[0]!.status,
      ),
      cut('next move', rolledBack, nextWindow, rolledBack.outcomes[0]!.status),
    ],
    allowed: {
      pending: [initialWindow.rows, pendingWindow.rows],
      move: [pendingWindow.rows, movedWindow.rows],
      rollback: [movedWindow.rows, rollbackWindow.rows],
      next: [rollbackWindow.rows, nextWindow.rows],
    },
    pendingCuts: {
      'held move returned': [pendingWindow.rows, movedWindow.rows],
      'next move returned': [rollbackWindow.rows, nextWindow.rows],
    },
    settlement: rolledBack.outcomes[0]!.status,
  }
}

let sequence = 0
async function drive(
  h: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const input = inputs(h)
  const gate = createDeferred<void>()
  void gate.promise.catch(() => undefined)
  const handlerError = new Error('overlay persistence rejected')
  const handler = async () => gate.promise
  const source = createCollection<HistoryRow, number>({
    id: `eager-overlay-source-${sequence++}`,
    getKey: (row) => row.id,
    autoIndex: 'off',
    defaultStringCollation: { stringSort: 'lexical' },
    onInsert: handler,
    onUpdate: handler,
    sync: {
      sync(syncCallbacks) {
        syncCallbacks.begin()
        for (const row of input.initial)
          syncCallbacks.write({ type: 'insert', value: { ...row } })
        syncCallbacks.commit()
        syncCallbacks.markReady()
      },
    },
  })
  source.createIndex((row) => row.a, {
    indexType: BTreeIndex,
    options: {
      compareOptions: {
        direction: h.direction,
        nulls: 'first',
        stringSort: 'lexical',
      },
    },
  })
  const markers = createCollection<{ id: number }, number>({
    id: `eager-overlay-markers-${sequence++}`,
    getKey: (row) => row.id,
    sync: {
      sync(syncCallbacks) {
        syncCallbacks.begin()
        for (const row of [input.a, input.head, ...input.targets, input.tail])
          syncCallbacks.write({ type: 'insert', value: { id: row.id } })
        syncCallbacks.commit()
        syncCallbacks.markReady()
      },
    },
  })
  let phase: Phase = 'pending'
  let recording = true
  let mutation: MutationOutcome = 'absent'
  const mutationOutcome = (): MutationOutcome => mutation
  const settlementFacts = { handlerRejected: false }
  const readSnapshot = source.currentStateAsChanges.bind(source)
  source.currentStateAsChanges = ((...args) => {
    const result = readSnapshot(...args)
    if (
      recording &&
      phase === 'move' &&
      mutationOutcome() === 'pending' &&
      args[0]?.orderBy &&
      args[0].limit !== undefined
    ) {
      const pending = source.get(input.a.id)?.$hasPendingWrites === true
      observe('actual native finite snapshot', {
        pending,
        terms: args[0].orderBy.length,
        limit: args[0].limit,
        keys: result?.map(({ key }) => key) ?? null,
      })
      if (pending && result !== undefined)
        observe('reach', `${routeName(h)}: native finite move snapshot`)
    }
    return result
  }) as typeof source.currentStateAsChanges
  const live = createLiveQueryCollection((query) => {
    const from =
      h.receiver === 'joined'
        ? query
            .from({ row: source })
            .leftJoin({ marker: markers }, ({ row, marker }) =>
              eq(row.id, marker.id),
            )
            .where(({ marker }) => not(isUndefined(marker.id)))
        : query.from({ row: source }).where(({ row }) => eq(row.c, 1))
    return from
      .orderBy(({ row }) => row.a, {
        direction: h.direction,
        nulls: 'first',
        stringSort: 'lexical',
      })
      .orderBy(({ row }) => row.b, {
        direction: 'asc',
        nulls: 'first',
        stringSort: 'lexical',
      })
      .orderBy(({ row }) => row.id, {
        direction: 'asc',
        nulls: 'first',
        stringSort: 'lexical',
      })
      .offset(0)
      .limit(1)
      .select(({ row }) => ({ id: row.id, a: row.a, b: row.b, c: row.c }))
  })
  const publicSnapshot = (): Snapshot => {
    const window = live.utils.getWindow()
    return {
      rows: live.toArray.map(({ id }) => id),
      window: window ? { ...window } : null,
    }
  }
  // Each semantic cut is copied and emitted when it occurs. A later adapter or
  // cleanup error cannot erase a mismatch by preventing a final trace bundle.
  const capture = (cut: Cut) =>
    observe(cut, {
      mutation: mutationOutcome(),
      source: sourceRows(source.toArray),
      public: publicSnapshot(),
    } satisfies CutObservation)
  const operation = async (
    checkpoint: (typeof operations)[number],
    run: () => unknown | Promise<unknown>,
  ) => {
    try {
      await run()
      observe(checkpoint, {
        status: 'fulfilled',
      } satisfies OperationObservation)
    } catch (error) {
      // Record the owed terminal outcome before any further public read or
      // cleanup. The checker judges this recorded prefix before completeness.
      observe(checkpoint, {
        status: 'rejected',
        error: String(error),
      } satisfies OperationObservation)
      throw error
    }
  }
  let unsubscribe: (() => void) | undefined
  let settled: Promise<void> | undefined
  let primary: { error: unknown } | undefined
  try {
    await operation('initial operation', () => live.preload())
    capture('initial')
    const subscription = live.subscribeChanges(
      () => {
        if (recording)
          observe('public window publication', {
            phase,
            rows: live.toArray.map(({ id }) => id),
          } satisfies Publication)
      },
      { includeInitialState: false },
    )
    unsubscribe = () => subscription.unsubscribe()
    mutation = 'pending'
    const transaction =
      h.mutation === 'insert'
        ? source.insert({ ...input.a }, { optimistic: true })
        : source.update(input.a.id, { optimistic: true }, (draft) => {
            draft.b = input.a.b
          })
    settled = transaction.when('settled').then(
      () => {
        mutation = 'fulfilled'
        if (recording)
          observe('mutation settlement', {
            status: mutationOutcome(),
            exactError: false,
          })
      },
      (error: unknown) => {
        mutation = 'rejected'
        settlementFacts.handlerRejected = error === handlerError
        if (recording)
          observe('mutation settlement', {
            status: mutationOutcome(),
            exactError: settlementFacts.handlerRejected,
          })
      },
    )
    // No await before this observation: the primary optimistic law owes its
    // overlay in the same tick as the mutation call.
    capture('immediate edit')
    if (source.get(input.a.id)?.$hasPendingWrites === true)
      observe('reach', `${routeName(h)}: pending overlay`)

    // autoIndex=off and an already configured physical index make these
    // public read-only probes incapable of adding an index or acquisition.
    // Bypassing the recorder keeps probes out of native completion reach.
    const before = source.getIndexMetadata()
    const leading: OrderBy = [
      {
        expression: new PropRef(['a']),
        compareOptions: {
          direction: h.direction,
          nulls: 'first',
          stringSort: 'lexical',
        },
      },
    ]
    const where = eq(new PropRef(['a']), input.target.a)
    const leadingSample = readSnapshot({
      where,
      orderBy: leading,
      limit: 1,
      optimizedOnly: true,
    })
    const tupleSample = readSnapshot({
      where,
      orderBy: [
        ...leading,
        {
          expression: new PropRef(['b']),
          compareOptions: {
            direction: 'asc',
            nulls: 'first',
            stringSort: 'lexical',
          },
        },
      ],
      limit: 1,
    })
    const unchangedIndex = isDeepStrictEqual(before, source.getIndexMetadata())
    observe('physical tie probe', {
      leading: leadingSample?.map(({ key }) => key) ?? null,
      tuple: tupleSample?.map(({ key }) => key) ?? null,
      unchangedIndex,
    })
    if (
      unchangedIndex &&
      leadingSample?.[0]?.key === input.a.id &&
      tupleSample?.[0]?.key === input.target.id
    )
      observe('reach', `${routeName(h)}: opposite leading tie`)
    if (h.tiedTargets === 2) {
      // Both physical samples concern the same visible source tie. Their
      // opposite nonoptimistic order is a measured input premise, not the
      // expected public answer or a required internal continuation choice.
      const leadingTie = readSnapshot({
        where,
        orderBy: leading,
        limit: 3,
        optimizedOnly: true,
      })?.map(({ key }) => key)
      const tupleTie = readSnapshot({
        where,
        orderBy: [
          ...leading,
          {
            expression: new PropRef(['b']),
            compareOptions: {
              direction: 'asc',
              nulls: 'first',
              stringSort: 'lexical',
            },
          },
        ],
        limit: 3,
      })?.map(({ key }) => key)
      observe('two-target tie probe', {
        leading: leadingTie ?? null,
        tuple: tupleTie ?? null,
      })
      if (
        isDeepStrictEqual(leadingTie, [
          input.a.id,
          ...input.targets.map(({ id }) => id),
        ]) &&
        isDeepStrictEqual(
          tupleTie,
          [...input.targets]
            .reverse()
            .map(({ id }) => id)
            .concat(input.a.id),
        )
      )
        observe('reach', `${routeName(h)}: opposite nonoptimistic tie samples`)
    }

    phase = 'move'
    await operation('held move operation', () => {
      const result = live.utils.setWindow({ offset: 1, limit: 1 })
      observe('held move returned', publicSnapshot())
      return result
    })
    capture('held move')
    phase = 'rollback'
    gate.reject(handlerError)
    await settled
    capture('rollback')
    phase = 'next'
    await operation('next move operation', () => {
      const result = live.utils.setWindow({ offset: 2, limit: 1 })
      observe('next move returned', publicSnapshot())
      return result
    })
    capture('next move')
    if (
      mutationOutcome() === 'rejected' &&
      settlementFacts.handlerRejected &&
      source.get(input.a.id)?.$hasPendingWrites !== true
    )
      observe('reach', `${routeName(h)}: rollback then next move`)
    observe('completed', true)
  } catch (error) {
    primary = { error }
  }
  recording = false
  // Cleanup may release an unfinished handler after an earlier driver error;
  // that release is teardown, not a successful settlement in the authored plan.
  gate.resolve(undefined)
  const errors: Array<unknown> = []
  for (const cleanup of [
    () => unsubscribe?.(),
    () => settled,
    () => live.cleanup(),
    () => source.cleanup(),
    () => markers.cleanup(),
  ]) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (primary) {
    if (errors.length)
      throw new AggregateError(
        [primary.error, ...errors],
        'Overlay history and cleanup failed',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length) throw new AggregateError(errors, 'Overlay cleanup failed')
}

function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  // Judge every recorded semantic prefix first. Completeness names its missing
  // checkpoint, so it cannot replace an earlier production/cleanup driver error
  // when that checkpoint was never recorded.
  for (const observation of observations) {
    const { checkpoint, value } = observation
    if ((operations as ReadonlyArray<string>).includes(checkpoint)) {
      const outcome = value as OperationObservation
      if (outcome.status !== 'fulfilled')
        return {
          kind: 'violation',
          law: 'ordered operation fulfillment',
          checkpoint,
          difference: `A valid eager operation rejected: ${JSON.stringify(outcome)}`,
        }
    }
    const cut = expected.cuts.find((entry) => entry.cut === checkpoint)
    if (cut) {
      const observed = value as CutObservation
      if (!isDeepStrictEqual(observed.public, cut.public))
        return {
          kind: 'violation',
          law: 'ordered overlay window',
          checkpoint,
          difference: `Expected ${JSON.stringify(cut.public)}, observed ${JSON.stringify(observed.public)}`,
        }
      if (
        !isDeepStrictEqual(observed.source, cut.source) ||
        observed.mutation !== cut.mutation
      )
        return {
          kind: 'violation',
          law: 'optimistic source refinement',
          checkpoint,
          difference: `Expected source/outcome ${JSON.stringify({ source: cut.source, mutation: cut.mutation })}, observed ${JSON.stringify(observed)}`,
        }
    }
    if (checkpoint === 'public window publication') {
      const publication = value as Publication
      if (
        !expected.allowed[publication.phase].some((rows) =>
          isDeepStrictEqual(rows, publication.rows),
        )
      )
        return {
          kind: 'violation',
          law: 'atomic overlay window publication',
          checkpoint,
          difference: `Unexpected public rows ${JSON.stringify(publication)}`,
        }
    }
    if ((pendingCuts as ReadonlyArray<string>).includes(checkpoint)) {
      const pending = value as Snapshot
      const allowed =
        expected.pendingCuts[checkpoint as (typeof pendingCuts)[number]]
      if (!allowed.some((rows) => isDeepStrictEqual(rows, pending.rows)))
        return {
          kind: 'violation',
          law: 'atomic overlay window publication',
          checkpoint,
          difference: `Unexpected pending rows ${JSON.stringify(pending.rows)}`,
        }
    }
    if (checkpoint === 'mutation settlement') {
      const settlement = value as {
        status: MutationOutcome
        exactError: boolean
      }
      if (settlement.status !== expected.settlement || !settlement.exactError)
        return {
          kind: 'violation',
          law: 'optimistic source refinement',
          checkpoint,
          difference: `Expected rejected settlement with the original handler Error; observed ${JSON.stringify(settlement)}`,
        }
    }
  }
  if (
    !observations.some(
      ({ checkpoint, value }) => checkpoint === 'completed' && value === true,
    )
  )
    return {
      kind: 'violation',
      law: 'completed cut integrity',
      checkpoint: 'completed',
      difference: 'The receiver omitted its completed marker',
    }
  for (const checkpoint of requiredCheckpoints)
    if (
      !observations.some((observation) => observation.checkpoint === checkpoint)
    )
      return {
        kind: 'violation',
        law: 'completed cut integrity',
        checkpoint,
        difference: `A completed receiver omitted ${checkpoint}`,
      }
  for (const state of statesFor(h))
    if (
      !observations.some(
        ({ checkpoint, value }) => checkpoint === 'reach' && value === state,
      )
    )
      return {
        kind: 'violation',
        law: 'constructed reach',
        checkpoint: 'completed',
        difference: `No measured receiving witness for ${state}`,
      }
  return { kind: 'pass' }
}

export function registerEagerBoundaryOverlayHistories(options: {
  owns: ReadonlyArray<string>
  window: WindowModel
}): void {
  oracleProperty({
    id: 'pagination.eager-optimistic-boundary',
    law: {
      statement:
        'Every completed eager window move equals the full ordered slice of the visible optimistic source, and rollback plus the next move refine the shared optimistic model without a partial publication.',
      authority:
        'ARCHITECTURE.md Ordered requests, continuation, and recovery and Atomic window publication; optimistic-history-oracle.ts optimistic visibility, rejection and settlement law.',
      limits:
        'Eager core sync sources, one physical leading BTree index, one pending insert or secondary-field update, one or two nonoptimistic tied targets, both primary directions, ascending secondary/key order, complete numeric source and one-to-one eager markers, one-row windows. No provider, on-demand, native Query, framework, successful settlement or transfer-cost claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 25,
      fixedSeeds: [20261201],
      states: routes.flatMap(statesFor),
      constructed: constructions,
    },
    model: (h) => model(h, options.window),
    driver: drive,
    check,
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: 'constructed reach',
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== 'reach' || value !== state,
            ),
        })),
      ),
      ...constructions.map(({ name }) => ({
        name: `rejects wrong completed ${name} window`,
        history: { constructed: name },
        law: 'ordered overlay window',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((observation) => {
            if (observation.checkpoint !== 'held move') return observation
            const cut = structuredClone(observation.value) as CutObservation
            cut.public.rows = []
            return { ...observation, value: cut }
          }),
      })),
      ...constructions.flatMap(({ name }) =>
        requiredCheckpoints.map((missing) => ({
          name: `rejects missing ${missing} cut in ${name}`,
          history: { constructed: name },
          law: 'completed cut integrity',
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(({ checkpoint }) => checkpoint !== missing),
        })),
      ),
      // This prefix has a semantic terminal rejection and no completed marker.
      // Its operation law must win before missing-completion bookkeeping.
      ...constructions.flatMap(({ name }) =>
        operations.map((operation) => ({
          name: `rejects ${operation} before final completion in ${name}`,
          history: { constructed: name },
          law: 'ordered operation fulfillment',
          corrupt: (observations: ReadonlyArray<Observation>) => {
            const index = observations.findIndex(
              ({ checkpoint }) => checkpoint === operation,
            )
            return index < 0
              ? undefined
              : observations.slice(0, index + 1).map((observation, position) =>
                  position === index
                    ? {
                        ...observation,
                        value: {
                          status: 'rejected',
                          error: 'calibrated operation rejection',
                        } satisfies OperationObservation,
                      }
                    : observation,
                )
          },
        })),
      ),
      // The driver throws after forwarding an earlier wrong cut. Its own late
      // error must remain the cause of the semantic verdict, not replace it.
      ...constructions.map(({ name }) => ({
        name: `retains wrong ${name} window before a later cleanup error`,
        history: { constructed: name },
        law: 'ordered overlay window',
        driver: async (
          h: History,
          observe: (checkpoint: string, value: unknown) => void,
        ) => {
          await drive(h, (checkpoint, value) => {
            if (checkpoint === 'held move') {
              const cut = structuredClone(value) as CutObservation
              cut.public.rows = []
              observe(checkpoint, cut)
            } else observe(checkpoint, value)
          })
          throw new Error('calibrated late overlay cleanup failure')
        },
      })),
      ...constructions.map(({ name }) => ({
        name: `rejects partial ${name} callback rows`,
        history: { constructed: name },
        law: 'atomic overlay window publication',
        corrupt: (observations: ReadonlyArray<Observation>) => [
          ...observations,
          {
            checkpoint: 'public window publication',
            value: { phase: 'move', rows: [] } satisfies Publication,
          },
        ],
      })),
    ],
    timeout: 120_000,
  })
}
