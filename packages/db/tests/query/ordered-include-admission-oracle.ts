import { setImmediate as flush } from 'node:timers/promises'
import * as fc from 'fast-check'
import { createDeferred } from '../../src/deferred.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import type * as DbModule from '../../src/index.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'
import type { IncludePublicationProvider } from './ordered-include-publication-oracle.js'

/**
 * An established ordered window holds its prior publication while every
 * acquisition required by the requested result settles. A joined acquisition
 * can make another parent eligible after setWindow returns. Its include then
 * becomes part of the same move. A covered initial include can also grow into
 * a pending acquisition with no earlier deferred participant to resolve.
 * Atomic window publication and laws 6–10 in ARCHITECTURE.md govern both cuts.
 *
 * The model ranks the authored eligible rows and computes their child IDs.
 * The driver distinguishes its controlled adapter receipts from the expected
 * graph, and judges root callbacks, reads, and both kinds of window receipt.
 * The actual Query receiver serves the delayed include. Only the controlled
 * core receiver supplies a synchronous subset receipt.
 */
type History = {
  admission: 'after-join' | 'after-synchronous-load'
  direction: 'asc' | 'desc'
  width: 1 | 2
  rejects: boolean
}
type Row = { id: number; rank: number }
type Child = { id: number; parentId: number; value: number }
type PublicRow = { id: number; children: Array<number> }
type Outcome = 'pending' | 'fulfilled' | 'own-error' | 'other-error'
type Window = { offset: number; limit: number }
type Snapshot = { rows: Array<PublicRow>; window?: Window; outcome: Outcome }
type Db = Pick<
  typeof DbModule,
  | 'add'
  | 'BTreeIndex'
  | 'createCollection'
  | 'createLiveQueryCollection'
  | 'eq'
  | 'isUndefined'
  | 'not'
  | 'toArray'
>

const ids = [1, 2, 3, 4]
const child = (id: number): Child => ({ id: 100 + id, parentId: id, value: id })
const orderedIds = (direction: History['direction']) =>
  direction === 'asc' ? ids : [...ids].reverse()

// The older window contains the initial visible prefix. The joined response
// makes the next row eligible and its authored rank puts it first. Without
// the join change, expansion adds it at the end of the prefix.
function model(history: History) {
  const ordered = orderedIds(history.direction)
  const initial = ordered.slice(0, history.width)
  const added = ordered[history.width]!
  const moved =
    history.admission === 'after-join'
      ? [added, ...initial]
      : [...initial, added]
  const rows = (parents: Array<number>) =>
    parents.map((id) => ({ id, children: [child(id).id] }))
  return {
    added,
    prior: { rows: rows(initial), window: { offset: 0, limit: history.width } },
    settled: {
      rows: rows(history.rejects ? initial : moved),
      window: { offset: 0, limit: history.width + Number(!history.rejects) },
    },
  }
}

function matching(
  options: Pick<LoadSubsetOptions, 'where'>,
  candidates: Array<Child>,
) {
  const { where } = options
  return candidates.filter(
    (row) => !where || evaluateReferenceExpression(where, row) === true,
  )
}

function holdableSource(db: Db, initial: Array<number>, base: number) {
  const receipts: Array<{
    keys: Array<number>
    synchronous: boolean
    signal?: AbortSignal
  }> = []
  let held: ReturnType<typeof createDeferred<void>> | undefined
  const collection = db.createCollection<Child>({
    getKey: ({ id }) => id,
    autoIndex: 'eager',
    defaultIndexType: db.BTreeIndex,
    syncMode: 'on-demand',
    sync: {
      sync(ops) {
        ops.markReady()
        return {
          loadSubset(options) {
            const rows = matching(
              options,
              ids.map((id) => ({ ...child(id), id: base + id })),
            )
            const install = (values: Array<Child>) => {
              if (options.signal?.aborted) return true
              ops.begin()
              for (const value of values)
                ops.write({
                  type: collection.has(value.id) ? 'update' : 'insert',
                  value,
                })
              return ops.commit()
            }
            // The synchronous receipt covers the rows already installed when
            // loadSubset returns. A newer request can choose a held transport.
            const receipt = held
              ? held.promise.then(async () => {
                  await install(rows)
                })
              : install(
                  rows.filter(({ parentId }) => initial.includes(parentId)),
                )
            receipts.push({
              keys: rows.map(({ parentId }) => parentId),
              synchronous: receipt === true,
              signal: options.signal,
            })
            return receipt
          },
        }
      },
    },
  })
  return {
    collection,
    receipts,
    hold: () => {
      held = createDeferred<void>()
    },
    release: () => held?.resolve(),
  }
}

async function drive(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  db: Db,
  provider: IncludePublicationProvider,
) {
  const {
    createCollection,
    createLiveQueryCollection,
    eq,
    isUndefined,
    not,
    toArray,
  } = db
  const delayed = history.admission === 'after-join'
  const ordered = orderedIds(history.direction)
  const added = ordered[history.width]!
  let rootSync!: Parameters<SyncConfig<Row>['sync']>[0]
  const root = createCollection<Row>({
    getKey: ({ id }) => id,
    autoIndex: 'eager',
    defaultIndexType: db.BTreeIndex,
    syncMode: delayed ? 'on-demand' : 'eager',
    sync: {
      sync(ops) {
        rootSync = ops
        ops.begin()
        for (const id of ids)
          ops.write({ type: 'insert', value: { id, rank: id } })
        ops.commit()
        ops.markReady()
        return { loadSubset: () => true }
      },
    },
  })
  const join = holdableSource(db, ordered.slice(0, history.width), 200)
  const initialChildren = delayed ? undefined : holdableSource(db, ids, 100)
  const includeGate = createDeferred<void>()
  void includeGate.promise.catch(() => {})
  const includeReceipts: Array<{ keys: Array<number>; signal?: AbortSignal }> =
    []
  let holdIncludes = false
  const served = !initialChildren
    ? provider(async (options) => {
        const rows = matching(options, ids.map(child))
        if (holdIncludes) {
          includeReceipts.push({
            keys: rows.map(({ parentId }) => parentId),
            signal: options.signal,
          })
          await includeGate.promise
        }
        return options.signal?.aborted ? [] : rows
      })
    : {
        collection: initialChildren.collection,
        cleanup: () => initialChildren.collection.cleanup(),
      }
  const live = createLiveQueryCollection((q) => {
    const from = q.from({ row: root })
    const eligible = delayed
      ? from
          .leftJoin({ marker: join.collection }, ({ row, marker }) =>
            eq(row.id, marker.parentId),
          )
          .where(({ marker }) => not(isUndefined(marker.id)))
      : from
    return eligible
      .orderBy(({ row }) => row.rank, history.direction)
      .limit(history.width)
      .select(({ row }) => ({
        id: row.id,
        children: toArray(
          q
            .from({ child: served.collection })
            .where(({ child: nested }) => eq(nested.parentId, row.id))
            .select(({ child: nested }) => nested.id),
        ),
      }))
  })
  const read = () =>
    live.toArray.map(({ id, children }) => ({ id, children: [...children] }))
  let outcome: Outcome = 'pending'
  let recording = true
  const capture = (checkpoint: string) => {
    if (recording)
      observe(checkpoint, {
        rows: read(),
        window: live.utils.getWindow(),
        outcome,
      } satisfies Snapshot)
  }
  const failure = new Error('delayed include acquisition failed')
  let subscription: { unsubscribe: () => void } | undefined
  try {
    const preload = await Promise.race([
      live.preload().then(
        () => 'fulfilled' as const,
        () => 'rejected' as const,
      ),
      flush().then(() => 'pending' as const),
    ])
    observe('initial preload receipt', {
      outcome: preload,
      appliedKeys: [...served.collection.base.values()].map(
        ({ parentId }) => parentId,
      ),
      synchronous: initialChildren?.receipts.some(
        ({ synchronous }) => synchronous,
      ),
    })
    capture('preload')
    if (preload !== 'fulfilled') return
    subscription = live.subscribeChanges(() => capture('callback'))
    if (delayed) {
      join.hold()
      holdIncludes = true
      rootSync.begin()
      rootSync.write({
        type: 'update',
        value: {
          id: added,
          rank: history.direction === 'asc' ? 0 : ids.length + 1,
        },
      })
      await rootSync.commit()
      await flush()
    } else initialChildren?.hold()
    const pendingJoin = join.receipts.some(
      (r) => !r.synchronous && r.keys.includes(added) && !r.signal?.aborted,
    )
    const settle = (result: Outcome) => {
      outcome = result
      capture('window-receipt')
    }
    try {
      void Promise.resolve(
        live.utils.setWindow({ offset: 0, limit: history.width + 1 }),
      ).then(
        () => settle('fulfilled'),
        (error: unknown) =>
          settle(error === failure ? 'own-error' : 'other-error'),
      )
    } catch (error) {
      settle(error === failure ? 'own-error' : 'other-error')
    }
    capture('window-returned')
    await flush()
    capture('window-held')
    if (delayed) {
      const noIncludeBeforeJoin = includeReceipts.length === 0
      join.release()
      await flush()
      if (
        pendingJoin &&
        noIncludeBeforeJoin &&
        join.collection.has(200 + added) &&
        includeReceipts.some(
          (r) => r.keys.includes(added) && !r.signal?.aborted,
        ) &&
        !served.collection.has(child(added).id)
      )
        observe('reach', 'after-join')
      capture('include-admitted')
    } else if (
      initialChildren?.receipts.some(
        (r) => r.synchronous && r.keys.includes(ordered[0]!),
      ) &&
      initialChildren.receipts.some(
        (r) => !r.synchronous && r.keys.includes(added) && !r.signal?.aborted,
      )
    ) {
      observe('reach', 'after-synchronous-load')
    }
    observe('release-includes', null)
    if (history.rejects) includeGate.reject(failure)
    else includeGate.resolve()
    initialChildren?.release()
    await flush()
    capture('settled')
  } finally {
    recording = false
    join.release()
    initialChildren?.release()
    includeGate.resolve()
    subscription?.unsubscribe()
    await live.cleanup()
    await served.cleanup()
    await join.collection.cleanup()
    await root.cleanup()
  }
}

function check(
  history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
) {
  const law = 'required include admission preserves the settled window'
  const same = (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right)
  let released = false
  let published = false
  for (const { checkpoint, value } of trace) {
    if (checkpoint === 'reach') continue
    if (checkpoint === 'initial preload receipt') {
      const actual = value as { outcome: string }
      if (actual.outcome !== 'fulfilled')
        return violation(
          checkpoint,
          'initial preload did not fulfill after the provider delivered its rows',
          'initial readiness follows applied demand',
          { actual, expected: { outcome: 'fulfilled' } },
        )
      continue
    }
    if (checkpoint === 'release-includes') {
      released = true
      continue
    }
    const actual = value as Snapshot
    if (checkpoint === 'callback') {
      const replacement = released && same(actual.rows, expected.settled.rows)
      if (
        (!replacement && !same(actual.rows, expected.prior.rows)) ||
        (!released && !same(actual.window, expected.prior.window)) ||
        (published && !replacement)
      )
        return violation(
          checkpoint,
          'subscriber observed an incomplete window while its include was held',
          law,
          { actual, expected },
        )
      published ||= replacement
      continue
    }
    const final = checkpoint === 'window-receipt' || checkpoint === 'settled'
    const owed = final ? expected.settled : expected.prior
    if (
      !same(actual.rows, owed.rows) ||
      actual.window?.offset !== owed.window.offset ||
      actual.window.limit !== owed.window.limit ||
      actual.outcome !==
        (final ? (history.rejects ? 'own-error' : 'fulfilled') : 'pending')
    )
      return violation(
        checkpoint,
        'public window or receipt differs from the acquisition history',
        law,
        { actual, expected: owed },
      )
  }
  if (
    !trace.some(
      ({ checkpoint, value }) =>
        checkpoint === 'reach' && value === history.admission,
    )
  )
    return violation('acquisition premise', `missing ${history.admission}`, law)
  if (!trace.some(({ checkpoint }) => checkpoint === 'window-receipt'))
    return violation('window-receipt', 'the window never settled', law)
  if (!history.rejects && !published)
    return violation('callback', 'subscriber missed the completed window', law)
  return pass
}

/**
 * Preload already owns the held child acquisition when a same-bounds window
 * move starts. The move can wait for that receipt without delaying the first
 * complete publication past the readiness callback.
 */
export function registerPreloadWithHeldWindow({
  id,
  owns,
  db,
  provider,
}: {
  id: string
  owns: Array<string>
  db: Db
  provider: IncludePublicationProvider
}) {
  const held = 'same bounds while the first include is held'
  const law =
    'Both preload and a same-bounds move first expose the applied include rows.'
  oracleProperty({
    id,
    owns,
    law: {
      statement: law,
      authority:
        'Live-query ARCHITECTURE.md, Initial readiness and Atomic window publication.',
      limits:
        'An eager one-row root with computed ordering and one held lazy inline include.',
    },
    histories: {
      arbitrary: fc.record({
        parentId: fc.integer({ min: 1, max: 100 }),
        limit: fc.constantFrom(1, 2),
      }),
      runs: 8,
      fixedSeeds: [2326],
      states: [held],
      constructed: [
        {
          name: held,
          enters: [held],
          build: (history: { parentId: number; limit: number }) => ({
            ...history,
          }),
        },
      ],
    },
    resolve: (history) => history,
    model: ({ parentId }) => [{ id: parentId, children: [10 * parentId] }],
    async driver({ parentId, limit }, observe) {
      const response = createDeferred<void>()
      const root = db.createCollection({
        getKey: (row: { id: number }) => row.id,
        sync: {
          sync(operations) {
            operations.begin()
            operations.write({ type: 'insert', value: { id: parentId } })
            operations.commit()
            operations.markReady()
          },
        },
      })
      const child = { id: 10 * parentId, parentId, value: parentId }
      const requests: Array<{ keys: Array<number>; signal?: AbortSignal }> = []
      const children = provider(async (options) => {
        const rows = matching(options, [child])
        requests.push({
          keys: rows.map((row) => row.parentId),
          signal: options.signal,
        })
        await response.promise
        return rows
      })
      const live = db.createLiveQueryCollection((q) =>
        q
          .from({ parent: root })
          .orderBy(({ parent }) => db.add(parent.id, 0))
          .limit(limit)
          .select(({ parent }) => ({
            id: parent.id,
            children: db.toArray(
              q
                .from({ child: children.collection })
                .where(({ child }) => db.eq(child.parentId, parent.id))
                .select(({ child }) => ({ id: child.id })),
            ),
          })),
      )
      const read = () =>
        live.toArray.map(({ id: key, children: rows }) => ({
          id: key,
          children: rows.map(({ id: childId }) => childId),
        }))
      let ready: ReturnType<typeof read> | undefined
      let preload: ReturnType<typeof read> | 'rejected' | undefined
      let move: ReturnType<typeof read> | 'rejected' | undefined
      const stopReady = live.onFirstReady(() => (ready = read()))
      try {
        void live.preload().then(
          () => (preload = read()),
          () => (preload = 'rejected'),
        )
        await flush()
        const request = requests[0]
        void Promise.resolve(live.utils.setWindow({ limit })).then(
          () => (move = read()),
          () => (move = 'rejected'),
        )
        await flush()
        if (
          requests.length === 1 &&
          request?.keys.join() === String(parentId) &&
          request.signal?.aborted === false &&
          !children.collection.has(child.id) &&
          !live.isReady() &&
          ready === undefined &&
          preload === undefined &&
          move === undefined
        )
          observe('reach', held)
        response.resolve()
        await flush()
        observe('first ready', ready)
        observe('preload receipt', preload)
        observe('window receipt', move)
        observe('settled', read())
      } finally {
        response.resolve()
        stopReady()
        await live.cleanup()
        await children.cleanup()
        await root.cleanup()
      }
    },
    check(_history, trace, expected) {
      if (
        !trace.some(
          ({ checkpoint, value }) => checkpoint === 'reach' && value === held,
        )
      )
        return violation(
          'held acquisition',
          'The move must keep the original pending child acquisition.',
          law,
        )
      for (const checkpoint of [
        'first ready',
        'preload receipt',
        'window receipt',
        'settled',
      ]) {
        const actual = trace.find(
          (event) => event.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          return violation(
            checkpoint,
            'The include rows were incomplete.',
            law,
            { actual, expected },
          )
      }
      return pass
    },
    calibrations: [
      {
        name: 'rejects a missing held preload acquisition',
        law,
        history: { constructed: held },
        corrupt: (trace) =>
          trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
      },
    ],
  })
}

export function registerOrderedIncludeAdmission({
  id,
  owns,
  db,
  provider,
  canLoadSynchronously,
}: {
  id: string
  owns: ReadonlyArray<string>
  db: Db
  provider: IncludePublicationProvider
  canLoadSynchronously: boolean
}) {
  const states = canLoadSynchronously
    ? (['after-join', 'after-synchronous-load'] as const)
    : (['after-join'] as const)
  const dimensions = {
    direction: fc.constantFrom('asc' as const, 'desc' as const),
    width: fc.constantFrom(1 as const, 2 as const),
  }
  const arbitrary: fc.Arbitrary<History> = fc.oneof(
    ...states.map((admission) =>
      fc.record({
        ...dimensions,
        admission: fc.constant(admission),
        rejects: admission === 'after-join' ? fc.boolean() : fc.constant(false),
      }),
    ),
  )
  const fixed = states.map((admission) => ({
    name: admission,
    history: {
      admission,
      direction: 'asc',
      width: 1,
      rejects: false,
    } satisfies History,
  }))
  oracleProperty({
    id,
    owns,
    law: {
      statement:
        'Applied initial coverage settles preload. A move retains the prior graph until a later-admitted include applies, and can replace synchronous coverage with pending work.',
      authority:
        'Live-query ARCHITECTURE.md, Atomic window publication and laws 6–10.',
      limits:
        'One ordered root, one include and an optional positive LEFT JOIN filter. The joined provider is controlled. Actual Query receives the delayed include.',
    },
    histories: {
      arbitrary,
      runs: 24,
      fixedSeeds: [2326],
      fixed,
      states,
      constructed: states.map((admission) => ({
        name: admission,
        enters: [admission],
        build: (history: History) => ({
          ...history,
          admission,
          rejects: admission === 'after-join' && history.rejects,
        }),
      })),
    },
    resolve: (history) => history,
    model,
    driver: (history, observe) => drive(history, observe, db, provider),
    check,
    calibrations: states.map((admission) => ({
      name: `the ${admission} history misses its acquisition premise`,
      law: 'required include admission preserves the settled window',
      difference: `missing ${admission}`,
      history: { fixed: admission },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== 'reach'),
    })),
  })
}
