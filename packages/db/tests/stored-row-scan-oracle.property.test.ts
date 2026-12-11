import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createTransaction } from '../src/transactions.js'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import type {
  ConstructedHistory,
  Observation,
  ReadonlyHistory,
  Verdict,
} from './oracle-config.js'

/**
 * # Which rows does a stored-row scan visit, and which does it copy?
 *
 * This oracle owns the stored-row scan of a Collection's state, checked on
 * the calls that `collection._state.visitEntriesPassing(prefilter, visit)` makes
 * before it returns. It owns
 * `src/collection/state.ts#CollectionStateManager.visitEntriesPassing`.
 *
 * ```ts
 * collection._state.visitEntriesPassing(prefilter, visit)
 * // → visit(key, row) once for each visible row that passes `prefilter`,
 * //   in the order of collection.keys(), with the row's fields and `$key`
 * // → enrichWithVirtualProps runs for the visited rows and for no other row
 * ```
 *
 * A snapshot with a WHERE filter tests every row again after the scan, so a
 * scan that ignores `prefilter` returns the same snapshot. It only builds a
 * public copy of each row that the filter then drops. No snapshot shows that
 * difference: a Collection copies each row when sync writes it, so a stored
 * row cannot count its own reads. The scan's own calls show it.
 *
 * Three parts decide the calls. **The visible rows** are the synced rows
 * under one open optimistic transaction: an insert adds a row, an update
 * replaces one, and a delete hides one. **The prefilter** is a predicate on
 * a stored row. It judges the row that is visible now, so an optimistic
 * update can move a synced row to either side of it. **The copy** is the
 * row with its virtual properties, which the scan builds for `visit`.
 *
 * The law has two sentences. For every state and every prefilter, the scan
 * visits exactly the visible rows that pass, each one time, in the
 * Collection's iteration order, with its own fields and its key as `$key`
 * (law `visits`). The scan copies the rows that it visits and no other row
 * (law `copies`). The first is the doc comment of `visitEntriesPassing` and of
 * `StoredRowScan`. The second is its sentence "Rows that fail are never
 * enriched", which is the stored-row part of the issue #2491 slice 3 work
 * target, "bounded work with index modes none and manual".
 *
 * The model builds the visible rows from the plan and filters them by the
 * plan's accepted tags. It does not know the Collection's iteration order:
 * the driver observes `collection.keys()`, the model filters that sequence,
 * and the check requires the sequence to hold exactly the model's visible
 * keys. The driver counts copies at `enrichWithVirtualProps`, the one
 * method of the state that builds a row's public copy. It wraps the method
 * on the state of the history's own Collection for the length of the scan.
 *
 * Limits: one tag field as the prefilter's input, three tag values, at most
 * 24 synced rows and three optimistic changes in one open transaction. The
 * count sees only a copy that `enrichWithVirtualProps` builds: a scan that
 * copied a row by another route would pass `copies`. How many times the
 * scan calls `prefilter` is not judged. The public snapshot path and its
 * WHERE laws belong to `cursor.filtered-bounded-scan`.
 */
type Tag = `x` | `y` | undefined
type PlanRow = { key: number; tag: Tag }
type OptimisticChange =
  | { kind: `insert`; row: PlanRow }
  | { kind: `update`; target: number; tag: Tag }
  | { kind: `delete`; target: number }
type StoredScanCase = {
  // The tags that the prefilter passes; `untagged` is a row without the field.
  accepts: { x: boolean; y: boolean; untagged: boolean }
  rows: Array<PlanRow>
  changes: Array<OptimisticChange>
}

const accepted = (
  accepts: StoredScanCase[`accepts`],
  tag: string | undefined,
): boolean =>
  tag === undefined ? accepts.untagged : tag === `x` ? accepts.x : accepts.y

/** The visible rows: synced rows, then each optimistic change in order. */
function visibleRows(
  history: ReadonlyHistory<StoredScanCase>,
): Map<number, PlanRow> {
  const rows = new Map(history.rows.map((entry) => [entry.key, entry]))
  for (const change of history.changes) {
    // `resolve` already limited each target to a key that is visible here.
    if (change.kind === `insert`) rows.set(change.row.key, change.row)
    else if (change.kind === `delete`) rows.delete(change.target)
    else rows.set(change.target, { key: change.target, tag: change.tag })
  }
  return rows
}

const storedScanStates = {
  syncedOnly: `a synced row fails the prefilter and no optimistic state exists`,
  besideOptimistic: `an unchanged synced row fails the prefilter beside optimistic state`,
  insertFails: `an optimistic insert fails the prefilter`,
  insertPasses: `an optimistic insert passes the prefilter`,
  updateFails: `an optimistic update makes a passing synced row fail`,
  updatePasses: `an optimistic update makes a failing synced row pass`,
  deleteOnly: `an optimistic delete hides a passing synced row and no row is upserted`,
  allFail: `every visible row fails the prefilter`,
} as const

/**
 * The model's answer for one iteration order: the passing rows in that
 * order, and the states that this history enters. Every state is a
 * predicate over the plan alone.
 */
function expectedStoredScan(
  history: ReadonlyHistory<StoredScanCase>,
  iteration: ReadonlyArray<number>,
) {
  const visible = visibleRows(history)
  const { accepts, changes } = history
  const passes = (entry: PlanRow) => accepted(accepts, entry.tag)
  const synced = new Map(history.rows.map((entry) => [entry.key, entry]))
  const changed = new Set(
    changes.map((change) =>
      change.kind === `insert` ? change.row.key : change.target,
    ),
  )
  const updates = changes.flatMap((change) =>
    change.kind === `update`
      ? [
          {
            before: passes(synced.get(change.target)!),
            after: accepted(accepts, change.tag),
          },
        ]
      : [],
  )
  const inserts = changes.flatMap((change) =>
    change.kind === `insert` ? [passes(change.row)] : [],
  )
  const reached: Array<string> = []
  const failing = history.rows.filter(
    (entry) => !changed.has(entry.key) && !passes(entry),
  )
  if (failing.length > 0)
    reached.push(
      changes.length === 0
        ? storedScanStates.syncedOnly
        : storedScanStates.besideOptimistic,
    )
  if (inserts.includes(false)) reached.push(storedScanStates.insertFails)
  if (inserts.includes(true)) reached.push(storedScanStates.insertPasses)
  if (updates.some(({ before, after }) => before && !after))
    reached.push(storedScanStates.updateFails)
  if (updates.some(({ before, after }) => !before && after))
    reached.push(storedScanStates.updatePasses)
  if (
    changes.length > 0 &&
    changes.every((change) => change.kind === `delete`) &&
    changes.some((change) => passes(synced.get(change.target)!))
  )
    reached.push(storedScanStates.deleteOnly)
  if (
    visible.size > 0 &&
    [...visible.values()].every((entry) => !passes(entry))
  )
    reached.push(storedScanStates.allFail)
  const visited = iteration
    .flatMap((key) => visible.get(key) ?? [])
    .filter(passes)
  return {
    visibleKeys: [...visible.keys()].sort((left, right) => left - right),
    visited: visited.map(({ key, tag }) => ({
      key,
      rowKey: key,
      tag: tag ?? `untagged`,
      $key: key,
    })),
    copied: visited.map(({ key }) => key).sort((left, right) => left - right),
    reached,
  }
}

// Construction requirements are test-only provenance, as in the cursor
// oracle: the framework checks only seeded constructions, so each generated
// construction carries its own entry claim to the check.
const storedScanRequirements = new WeakMap<
  ReadonlyHistory<StoredScanCase>,
  ReadonlyArray<string>
>()
function requireStoredScanReach(
  constructions: ReadonlyArray<ConstructedHistory<StoredScanCase>>,
): ReadonlyArray<ConstructedHistory<StoredScanCase>> {
  return constructions.map((construction) => ({
    ...construction,
    build: (history: StoredScanCase) => {
      const built = { ...construction.build(history) }
      storedScanRequirements.set(built, [...construction.enters])
      return built
    },
  }))
}

type StoredScanObservation = {
  iteration: Array<number>
  // What `visit` received, in call order, or the text of what the scan threw.
  visited:
    | Array<{ key: number; rowKey: unknown; tag: unknown; $key: unknown }>
    | string
  // The keys that `enrichWithVirtualProps` was called for, sorted and unique.
  copied: Array<number>
}

type StoredRow = { key: number; tag?: string }
// An absent tag stays absent, so the stored row has no such own field.
const storedRow = ({ key, tag }: PlanRow): StoredRow =>
  tag === undefined ? { key } : { key, tag }

/**
 * The production path is the state of a public Collection: a sync
 * transaction supplies the synced rows, one open optimistic transaction
 * supplies the optimistic state, and the scan runs after preload fulfills.
 * No index exists. The cut is the scan's return. A scan that throws is an
 * observation for the check to reject. It is not a driver failure.
 */
async function driveStoredScan(
  history: ReadonlyHistory<StoredScanCase>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const collection = createCollection<StoredRow, number>({
    getKey: (value) => value.key,
    autoIndex: `off`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const entry of history.rows)
          write({ type: `insert`, value: storedRow(entry) })
        commit()
        markReady()
      },
    },
  })
  // The transaction never commits; rollback in cleanup drops its state.
  const transaction = createTransaction({
    autoCommit: false,
    mutationFn: async () => {},
  })
  await withHistoryCleanup(
    async () => {
      await collection.preload()
      transaction.mutate(() => {
        for (const change of history.changes) {
          if (change.kind === `insert`) collection.insert(storedRow(change.row))
          else if (change.kind === `delete`) collection.delete(change.target)
          else
            collection.update(change.target, (draft) => {
              if (change.tag === undefined) delete draft.tag
              else draft.tag = change.tag
            })
        }
      })
      const state = collection._state
      const copied = new Set<number>()
      const enrich = state.enrichWithVirtualProps
      state.enrichWithVirtualProps = function (row, key) {
        copied.add(key)
        return enrich.call(this, row, key)
      }
      const visits: Exclude<StoredScanObservation[`visited`], string> = []
      let visited: StoredScanObservation[`visited`] = visits
      try {
        state.visitEntriesPassing(
          (row) => accepted(history.accepts, (row as StoredRow).tag),
          (key, value) =>
            visits.push({
              key,
              rowKey: value.key,
              tag: value.tag ?? `untagged`,
              $key: value.$key,
            }),
        )
      } catch (error) {
        visited = `threw ${String(error)}`
      } finally {
        state.enrichWithVirtualProps = enrich
      }
      const iteration = Array.from(collection.keys())
      observe(`scan returned`, {
        iteration,
        visited,
        copied: [...copied].sort((left, right) => left - right),
      } satisfies StoredScanObservation)
      for (const reachedState of expectedStoredScan(history, iteration).reached)
        observe(`reach`, reachedState)
    },
    () => [() => transaction.rollback(), () => collection.cleanup()],
  )
}

function checkStoredScan(
  history: ReadonlyHistory<StoredScanCase>,
  trace: ReadonlyArray<Observation>,
): Verdict {
  const entry = trace.find(({ checkpoint }) => checkpoint === `scan returned`)
  if (!entry) return violation(`scan returned`, `no scan returned`, `visits`)
  const actual = entry.value as StoredScanObservation
  const expected = expectedStoredScan(history, actual.iteration)
  const result =
    differs(
      entry.checkpoint,
      `visits`,
      actual.iteration.slice().sort((left, right) => left - right),
      expected.visibleKeys,
      `the Collection iterates other keys than the visible rows`,
    ) ??
    differs(entry.checkpoint, `visits`, actual.visited, expected.visited) ??
    differs(
      entry.checkpoint,
      `copies`,
      actual.copied,
      expected.copied,
      `the scan copied other rows than those that pass the prefilter`,
    ) ??
    pass
  if (result.kind === `violation`) return result
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  const missing = (storedScanRequirements.get(history) ?? []).filter(
    (state) => !reached.has(state),
  )
  return missing.length === 0
    ? pass
    : violation(
        `constructed states`,
        `constructed history did not enter ${missing.join(`, `)}`,
        `constructed reach`,
      )
}

const tagArbitrary = fc.constantFrom(`x` as const, `y` as const, undefined)
// Synced keys are 0..29 and optimistic inserts use 100..102, so an insert
// never collides with a synced row. An update or delete names a key;
// `resolveStoredScan` keeps it only when that key is visible.
const storedScanCase: fc.Arbitrary<StoredScanCase> = fc.record({
  accepts: fc.record({
    x: fc.boolean(),
    y: fc.boolean(),
    untagged: fc.boolean(),
  }),
  rows: fc.uniqueArray(
    fc.record({ key: fc.integer({ min: 0, max: 29 }), tag: tagArbitrary }),
    { maxLength: 24, selector: ({ key }) => key },
  ),
  changes: fc.uniqueArray(
    fc.oneof(
      fc.record({
        kind: fc.constant(`insert` as const),
        row: fc.record({
          key: fc.integer({ min: 100, max: 102 }),
          tag: tagArbitrary,
        }),
      }),
      fc.record({
        kind: fc.constant(`update` as const),
        target: fc.integer({ min: 0, max: 29 }),
        tag: tagArbitrary,
      }),
      fc.record({
        kind: fc.constant(`delete` as const),
        target: fc.integer({ min: 0, max: 29 }),
      }),
    ),
    {
      maxLength: 3,
      // One change per key keeps every optimistic row's meaning plain.
      selector: (change) =>
        change.kind === `insert` ? change.row.key : change.target,
    },
  ),
})

/**
 * Drop a change that is not a change: one whose target is not a synced row,
 * and an update that writes the tag the row already has, which opens no
 * optimistic state.
 */
function resolveStoredScan(
  history: ReadonlyHistory<StoredScanCase>,
): StoredScanCase {
  const synced = new Map(history.rows.map((entry) => [entry.key, entry]))
  const changes = history.changes.filter(
    (change) =>
      change.kind === `insert` ||
      (synced.has(change.target) &&
        (change.kind === `delete` ||
          synced.get(change.target)!.tag !== change.tag)),
  )
  const plan = { ...history, rows: [...history.rows], changes }
  // A constructed history's entry claim follows it into its plan.
  const required = storedScanRequirements.get(history)
  if (required) storedScanRequirements.set(plan, required)
  return plan
}

// Each construction keeps the generated rows under keys 6..29 and the
// generated verdict on a row without a tag. It fixes `x` to pass and `y` to
// fail, and places its own rows under keys 0..5.
const constructed = (
  history: StoredScanCase,
  rows: Array<PlanRow>,
  changes: Array<OptimisticChange>,
): StoredScanCase => ({
  accepts: { ...history.accepts, x: true, y: false },
  rows: [...rows, ...history.rows.filter(({ key }) => key > 5)],
  changes,
})

const storedScanConstructions: ReadonlyArray<
  ConstructedHistory<StoredScanCase>
> = [
  {
    name: `a failing row between two passing rows`,
    enters: [storedScanStates.syncedOnly],
    build: (history): StoredScanCase =>
      constructed(
        history,
        [
          { key: 0, tag: `x` },
          { key: 1, tag: `y` },
          { key: 2, tag: `x` },
        ],
        [],
      ),
  },
  {
    name: `a failing insert beside a failing synced row`,
    enters: [storedScanStates.besideOptimistic, storedScanStates.insertFails],
    build: (history): StoredScanCase =>
      constructed(
        history,
        [
          { key: 0, tag: `x` },
          { key: 1, tag: `y` },
        ],
        [{ kind: `insert`, row: { key: 100, tag: `y` } }],
      ),
  },
  {
    name: `a passing insert beside a failing synced row`,
    enters: [storedScanStates.besideOptimistic, storedScanStates.insertPasses],
    build: (history): StoredScanCase =>
      constructed(
        history,
        [{ key: 1, tag: `y` }],
        [{ kind: `insert`, row: { key: 101, tag: `x` } }],
      ),
  },
  {
    name: `updates move two rows across the prefilter`,
    enters: [storedScanStates.updateFails, storedScanStates.updatePasses],
    build: (history): StoredScanCase =>
      constructed(
        history,
        [
          { key: 0, tag: `x` },
          { key: 1, tag: `y` },
          { key: 2, tag: `y` },
        ],
        [
          { kind: `update`, target: 0, tag: `y` },
          { kind: `update`, target: 1, tag: `x` },
        ],
      ),
  },
  {
    name: `a delete hides a passing row`,
    enters: [storedScanStates.deleteOnly],
    build: (history): StoredScanCase =>
      constructed(
        history,
        [
          { key: 0, tag: `x` },
          { key: 1, tag: `x` },
          { key: 2, tag: `y` },
        ],
        [{ kind: `delete`, target: 1 }],
      ),
  },
  {
    name: `no row carries a passing tag`,
    enters: [storedScanStates.allFail, storedScanStates.syncedOnly],
    build: (history): StoredScanCase => ({
      accepts: { x: true, y: false, untagged: false },
      // The generated rows keep their keys and lose their passing tags.
      rows: [
        { key: 0, tag: `y` },
        ...history.rows
          .filter(({ key }) => key > 5)
          .map(({ key, tag }): PlanRow => ({ key, tag: tag && `y` })),
      ],
      changes: [],
    }),
  },
]

const corruptScan =
  (change: (scan: StoredScanObservation) => StoredScanObservation) =>
  (trace: ReadonlyArray<Observation>): Array<Observation> =>
    trace.map((entry) =>
      entry.checkpoint === `scan returned`
        ? { ...entry, value: change(entry.value as StoredScanObservation) }
        : entry,
    )

oracleProperty({
  id: `stored-row-scan.passing-rows`,
  law: {
    statement: `A stored-row scan visits exactly the visible rows that pass its prefilter, each one time, in the Collection's iteration order, with the row's fields and its key as $key, and it copies the rows that it visits and no other row.`,
    authority: `The doc comment of CollectionStateManager.visitEntriesPassing ("Visits the visible entries whose stored row passes prefilter, enriched with virtual properties. Rows that fail are never enriched.") and of StoredRowScan; the iteration-order tie rule of cursor.filtered-bounded-scan; and the issue #2491 slice 3 work target (bounded work with index modes none and manual).`,
    limits: `A prefilter over one tag field with three values, at most 24 synced rows and three optimistic changes in one open transaction, no index. Copies are counted at enrichWithVirtualProps alone, and the number of prefilter calls is not judged. The public snapshot path belongs to cursor.filtered-bounded-scan.`,
  },
  // What this oracle owns: the stored-row scan alone. The snapshot function
  // that calls it has its own owners.
  owns: [`src/collection/state.ts#CollectionStateManager.visitEntriesPassing`],
  histories: {
    arbitrary: storedScanCase,
    runs: 100,
    fixedSeeds: [24910003],
    states: Object.values(storedScanStates),
    constructed: requireStoredScanReach(storedScanConstructions),
  },
  resolve: resolveStoredScan,
  model: (plan) => plan,
  driver: driveStoredScan,
  check: (plan, trace) => checkStoredScan(plan, trace),
  calibrations: [
    {
      name: `omits a constructed state's observation`,
      law: `constructed reach`,
      history: { constructed: `a delete hides a passing row` },
      corrupt: (trace) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    },
    {
      // The scan that ignores its prefilter: the failing row is visited.
      name: `visits the row that fails the prefilter`,
      law: `visits`,
      history: { constructed: `a failing row between two passing rows` },
      corrupt: corruptScan((scan) => ({
        ...scan,
        visited:
          typeof scan.visited === `string`
            ? scan.visited
            : scan.visited.flatMap((visit) =>
                visit.key === 0
                  ? [visit, { key: 1, rowKey: 1, tag: `y`, $key: 1 }]
                  : [visit],
              ),
      })),
    },
    {
      name: `visits the passing rows in reverse order`,
      law: `visits`,
      history: { constructed: `a failing row between two passing rows` },
      corrupt: corruptScan((scan) => ({
        ...scan,
        visited:
          typeof scan.visited === `string`
            ? scan.visited
            : scan.visited.slice().reverse(),
      })),
    },
    {
      name: `visits the synced row that an optimistic delete hides`,
      law: `visits`,
      history: { constructed: `a delete hides a passing row` },
      corrupt: corruptScan((scan) => ({
        ...scan,
        visited:
          typeof scan.visited === `string`
            ? scan.visited
            : [{ key: 1, rowKey: 1, tag: `x`, $key: 1 }, ...scan.visited],
      })),
    },
    {
      // The scan that copies a row before it tests it.
      name: `copies the row that fails the prefilter`,
      law: `copies`,
      history: { constructed: `a failing insert beside a failing synced row` },
      corrupt: corruptScan((scan) => ({
        ...scan,
        copied: [...scan.copied, 100].sort((left, right) => left - right),
      })),
    },
  ],
})
