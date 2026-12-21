/**
 * Framework materialization borrows Collection rows; it cannot edit them.
 * Authority: mutations.md's immutable updates and PendingMutation.original,
 * ChangeMessage.previousValue's previous row, and contract.ts's result law;
 * and the maintainer decisions of Kyle Mathews, 2026-12-18, that object
 * identity and sharing inside a borrowed value are user values a hook must not
 * change, and that a row already handed to the framework stays unchanged after
 * later source writes. Current and retained source rows, admitted change
 * values (a deleted row's too), mutation originals and previous values keep
 * their complete user values: own fields, Date times, class-instance
 * prototypes and fields, and container prototypes. Each also keeps holding the
 * same container objects at the same paths, so it neither splits nor merges
 * shared objects. Current results and keyed state rows follow the current
 * source rows. A row or keyed state row that an earlier cut published keeps
 * the value it had; a data row of a binding that publishes live rows (Solid's
 * stable store rows) instead keeps following the current source row of its
 * key.
 *
 * Source facts are captured before framework admission. Aliases and accessors
 * describe production inputs. The hook output has no identity promise: it may
 * be a live proxy or a detached copy that drops sharing. The virtual keys
 * ($key, $origin, $synced, $collectionId, $hasPendingWrites) are not user
 * values; the hook adds them to its output, so no comparison reads them.
 * The optimistic-history owner covers other settlement schedules. Limits here:
 * one or two keys, three updates per key (a fourth and fifth after inserts and
 * deletes), the value grammar below, and settled or held-handler cuts. Core's
 * normalization policy, arbitrary cycles, hidden symbols and callback
 * atomicity are not judged.
 */
import { expect } from 'vitest'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter'
import { oracleProperty } from '../oracle-property'
import { ScenarioLifetime } from './scenario-lifetime'
import { selectedRow, selectedRowKeys } from './result-laws'
import type {
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
  SourceHandle,
} from './contract'

type Shape =
  | `object`
  | `hidden-data`
  | `shadowed`
  | `array`
  | `introduced`
  | `null-prototype`
  | `aliases`
  | `accessor`
  | `array-subclass`
  | `user-values`
  | `store-proxy`
export type SnapshotInput = `callback` | `config` | `collection` | `find-one`
export type SnapshotWrites = `sync` | `optimistic`
type Payload = {
  value: number
  added?: { value: number }
  optional?: undefined
}
type SnapshotRow = {
  id: string
  value: number
  config: unknown
  format: () => string
  extra?: Payload
}
const format = () => `row`
const userField = Symbol(`selected user field`)

class SnapshotValues extends Array<number> {
  total(): number {
    return this.reduce((sum, value) => sum + value, 0)
  }
}

// A user class instance. Its prototype and own fields are user values.
class UserBox {
  tag = `box`
  n: number
  constructor(n: number) {
    this.n = n
  }
  label(): string {
    return `box ${this.n}`
  }
}

// Scalar versions construct source inputs, including alias splits and merges.
// The preservation model below records what the source admitted separately.
function snapshot(shape: Shape, value: number): SnapshotRow {
  const payload: Payload = { value }
  if (value === 1 || value === 2) {
    payload.added = { value }
    payload.optional = undefined
  }
  let config: unknown = payload
  if (shape === `hidden-data` && value < 3)
    Object.defineProperty(payload, `hidden`, {
      value: value === 2 ? undefined : value,
      enumerable: false,
      writable: true,
      configurable: true,
    })
  if (shape === `shadowed` && value > 0 && value < 3)
    for (const [key, supplied] of [
      [`toString`, Object.prototype.toString],
      [`constructor`, Object],
      [`__proto__`, `ordinary user data ${value}`],
      [userField, `user symbol ${value}`],
    ] as const)
      Object.defineProperty(payload, key, {
        value: value === 2 ? undefined : supplied,
        enumerable: true,
        writable: true,
        configurable: true,
      })
  if (shape === `array`)
    config = Array.from({ length: value % 3 }, (_, index) => ({
      value: value + index,
    }))
  if (shape === `introduced` && value === 0) config = null
  if (shape === `null-prototype`)
    config = Object.assign(Object.create(null) as Payload, payload)
  if (shape === `aliases`) {
    const shared = { value }
    config =
      value % 2 === 0
        ? { left: shared, right: shared }
        : { left: { value }, right: { value: value - 1 } }
  }
  if (shape === `accessor`) config = { nested: payload }
  if (shape === `array-subclass`) {
    const values = new SnapshotValues()
    values.push(value, value + 1)
    config = values
  }
  // Date and class-instance values are user values with no plain-container
  // form: the Date keeps its time and the instance its prototype and fields.
  if (shape === `user-values`)
    config = {
      when: new Date(1000 * (value + 1)),
      box: new UserBox(value),
      payload,
    }
  const row: SnapshotRow = {
    id: `a`,
    value,
    config,
    format,
    ...(value === 1 || value === 2
      ? { extra: { value, optional: undefined } }
      : {}),
  }
  // The same names cross root admission and nested admission. A root-only or
  // nested-only ownership fix must not satisfy the full selected-value law.
  if (shape === `shadowed`)
    for (const key of [`toString`, `constructor`, `__proto__`, userField]) {
      const descriptor = Object.getOwnPropertyDescriptor(payload, key)
      if (descriptor) Object.defineProperty(row, key, descriptor)
    }
  return row
}

// Bounded exhaustive grammar. Four families of cells, each cell one
// enumerated history:
//   base      every shape crosses the three mounted input forms, both write
//             paths and one or two keys. Three versions split, merge and
//             split aliases, introduce nested objects, and remove root
//             fields.
//   find-one  every shape and both write paths, one or two keys, read through
//             a `findOne` query of key `a`.
//   shared    two keys whose later writes carry containers that the source
//             already admitted: one key's container reaches the other key in
//             the same version, a key keeps its previous container, and a key
//             adopts a container another key admitted in an earlier version.
//             Immutable updates may share unchanged subtrees, so these are
//             legal source histories.
//   members   two keys, then an insert of a new key and a delete of an
//             existing key, then another update of every live key.
// Absent-key writes are illegal and excluded. Only a driver with a real store
// supplies the store-proxy premise. The shared and members families cross the
// callback and supplied-Collection inputs only: the config input form changes
// how the hook receives its query, not how it borrows rows.
export type SnapshotHistory = {
  input: SnapshotInput
  writes: SnapshotWrites
  shape: Shape
  peers: boolean
  later: `fresh` | `shared`
  membership: boolean
}
function snapshotHistories(
  driver: LiveQueryDriver,
  writes: ReadonlyArray<SnapshotWrites>,
): Array<SnapshotHistory> {
  const shapes: Array<Shape> = [
    `object`,
    `hidden-data`,
    `shadowed`,
    `array`,
    `introduced`,
    `null-prototype`,
    `aliases`,
    `accessor`,
    `array-subclass`,
    `user-values`,
  ]
  if (driver.wrapSnapshotValue) shapes.push(`store-proxy`)
  const cells = (
    inputs: ReadonlyArray<SnapshotInput>,
    peers: ReadonlyArray<boolean>,
    extra: Pick<SnapshotHistory, `later` | `membership`>,
  ) =>
    inputs.flatMap((input) =>
      writes.flatMap((write) =>
        shapes.flatMap((shape) =>
          peers.map((peer) => ({
            input,
            writes: write,
            shape,
            peers: peer,
            ...extra,
          })),
        ),
      ),
    )
  const fresh = { later: `fresh`, membership: false } as const
  const twoKeys = [`callback`, `collection`] as const
  return [
    ...cells([`callback`, `config`, `collection`], [false, true], fresh),
    ...cells([`find-one`], [false, true], fresh),
    ...cells(twoKeys, [true], { later: `shared`, membership: false }),
    ...cells(twoKeys, [true], { later: `fresh`, membership: true }),
  ]
}

// The checkpoints a history must enter, from the history alone. Every history
// reads its current rows and keyed state rows, its retained initial rows,
// change values and previous values, the rows it published earlier, the
// objects its borrowed values hold, and its later, root-delete and
// nested-undefined versions. The others need their premise: a write that
// returns originals, two keys that share a container, later writes that share
// containers, inserted and deleted keys, the controlled source's symbol
// admission and reference reuse.
// A binding publishes rows of one of two kinds, and both are judged
// (maintainer decision, Kyle Mathews, 2026-12-18). A snapshot row keeps the
// value it had when it was published. A live row (`publishesLiveRows`:
// Solid's stable store data rows, accepted design S2 of 2026-10-30) keeps
// following the current source row of its key. A live row whose key left the
// source has no promised value. Keyed state rows are snapshot rows for every
// binding: Solid publishes a new state row for each change and leaves the
// earlier one as it was.
function requiredStates(
  driver: LiveQueryDriver,
  history: SnapshotHistory,
): Array<string> {
  const draft = driver.snapshotSourceUsesDraft === true
  return [
    history.input,
    history.writes,
    history.shape,
    ...(history.peers && history.shape !== `introduced`
      ? [`cross-row-alias`]
      : []),
    `current-source-row`,
    `keyed-state-row`,
    `published-row`,
    `borrowed-identity`,
    `retained-initial-row`,
    `retained-change-value`,
    `retained-previousValue`,
    ...(history.writes === `optimistic` || draft ? [`retained-original`] : []),
    `later-object-admission`,
    `root-delete-representation`,
    `nested-own-undefined`,
    ...(!draft && history.shape === `shadowed`
      ? [`enumerable-user-symbol`]
      : []),
    ...(!draft && history.writes === `sync` && history.shape === `aliases`
      ? [`source-reference-reuse`]
      : []),
    ...(history.later === `shared` && !draft
      ? [
          `later-cross-row-alias`,
          `later-same-row-reuse`,
          `later-cross-row-other-version`,
        ]
      : []),
    ...(history.membership
      ? [
          `row-insert-admission`,
          `row-delete-admission`,
          `retained-deleted-value`,
        ]
      : []),
  ]
}

function sourceRow(
  driver: LiveQueryDriver,
  shape: Shape,
  value: number,
): SnapshotRow {
  const row = snapshot(shape, value)
  if (shape === `accessor`) {
    const nested = (row.config as { nested: Payload }).nested
    row.config = {
      get nested() {
        return nested
      },
    }
  }
  // Local-only replacements pass through Core draft detachment. That boundary
  // owns assigning host proxies; this receiving witness starts with a native
  // store and then supplies ordinary replacement data. The controlled sync
  // witness admits native stores on every update as well.
  if (
    shape === `store-proxy` &&
    (!driver.snapshotSourceUsesDraft || value === 0)
  )
    row.config = driver.wrapSnapshotValue!(row.config as Payload)
  return row
}

/**
 * The adapter borrows the values the source actually admitted, regardless of
 * which representation Core's draft boundary produces. Capture those facts
 * before mounting, and in a source subscriber installed before the hook. This
 * is a relational model of adapter preservation, not a second Core draft model.
 * A future change to Core's own-key or prototype policy changes the premise;
 * it must not require changing this adapter law to match Core's implementation.
 *
 * Facts are immutable trees of keys and scalar leaves, separate from
 * production containers. A Date is its time. A container is its prototype and
 * its own fields: an ordinary or null-prototype object, a class instance, or
 * an array, whose prototype keeps the existing method premise. Any other
 * non-plain object (a Map, a function, a RegExp) is an opaque leaf held by
 * reference. Hidden host symbols are outside the selected-value boundary at
 * every level.
 */
type Fact =
  | { kind: `leaf`; value: unknown }
  | { kind: `date`; time: unknown }
  | {
      kind: `container`
      array: boolean
      prototype: unknown
      arrayTotal: unknown
      fields: Map<PropertyKey, Fact>
    }

// Own fields below the root: every own string key and enumerable symbol.
function fieldKeys(value: object): Array<PropertyKey> {
  return Reflect.ownKeys(value).filter(
    (key) =>
      typeof key !== `symbol` ||
      Object.prototype.propertyIsEnumerable.call(value, key),
  )
}

function facts(value: unknown): Fact {
  if (value === null || typeof value !== `object`)
    return { kind: `leaf`, value }
  const tag = Object.prototype.toString.call(value)
  if (tag === `[object Date]`)
    return {
      kind: `date`,
      time: Reflect.apply(Date.prototype.getTime, value, []),
    }
  const array = Array.isArray(value)
  if (!array && tag !== `[object Object]`) return { kind: `leaf`, value }
  return {
    kind: `container`,
    array,
    prototype: Object.getPrototypeOf(value),
    // The grammar's subclass supplies a zero-argument total method. Preserve
    // that observable capability while permitting private wrapper prototypes.
    arrayTotal:
      array && typeof Reflect.get(value, `total`) === `function`
        ? Reflect.apply(Reflect.get(value, `total`) as () => unknown, value, [])
        : undefined,
    fields: new Map(
      fieldKeys(value).map((key) => [key, facts(Reflect.get(value, key))]),
    ),
  }
}

function rowFacts(value: unknown): Fact {
  return facts(selectedRow(value))
}

/**
 * The container objects a borrowed value holds, by path from its root: the
 * identity and sharing that a hook must not change. A path that reaches one
 * object twice records it twice, so sharing inside a value and across values
 * is preserved when every recorded path still reaches its recorded object.
 * Only source values carry this promise; hook output has none.
 */
type Held = ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; object: object }>

function held(row: unknown): Held {
  const found: Array<{ path: Array<PropertyKey>; object: object }> = []
  const walk = (
    node: object,
    path: Array<PropertyKey>,
    keys: Array<PropertyKey>,
    above: ReadonlySet<object>,
  ) => {
    for (const key of keys) {
      const child: unknown = Reflect.get(node, key)
      if (typeof child !== `object` || child === null || above.has(child))
        continue
      const at = [...path, key]
      found.push({ path: at, object: child })
      walk(child, at, fieldKeys(child), new Set([...above, child]))
    }
  }
  if (typeof row === `object` && row !== null)
    walk(row, [], selectedRowKeys(row), new Set([row]))
  return found
}

function expectHeld(actual: unknown, wanted: Held, label: string): void {
  for (const { path, object } of wanted) {
    let at: unknown = actual
    for (const key of path)
      at =
        typeof at === `object` && at !== null ? Reflect.get(at, key) : undefined
    expect(
      at === object,
      `${label}: borrowed object at ${path.map(String).join(`.`)}`,
    ).toBe(true)
  }
}

// A value the source handed out, the facts it had when admitted, and the
// objects it held then.
type Retained = {
  label: string
  actual: unknown
  expected: Fact
  held: Held
}
const retain = (label: string, actual: unknown, expected: Fact): Retained => ({
  label,
  actual,
  expected,
  held: held(actual),
})

// Preserve methods supplied by a source subclass. A plain source array does
// not promise that a framework removes every additional inherited method. A
// non-array container keeps its own prototype: a null-prototype object stays
// one, and a class instance keeps its class.
function expectFact(actual: Fact, expected: Fact, label: string): void {
  expect(actual.kind, label).toBe(expected.kind)
  if (actual.kind !== `container` || expected.kind !== `container`) {
    expect(actual, label).toEqual(expected)
    return
  }
  expect(actual.array, label).toBe(expected.array)
  if (!expected.array)
    expect(actual.prototype === expected.prototype, `${label}: prototype`).toBe(
      true,
    )
  else if (expected.prototype && expected.prototype !== Array.prototype) {
    expect(
      actual.prototype === expected.prototype ||
        (actual.prototype !== null &&
          typeof actual.prototype === `object` &&
          Object.prototype.isPrototypeOf.call(
            expected.prototype,
            actual.prototype,
          )),
      `${label}: source-supplied array methods`,
    ).toBe(true)
    expect(actual.arrayTotal, `${label}: source-supplied array total`).toBe(
      expected.arrayTotal,
    )
  }
  expect(new Set(actual.fields.keys()), label).toEqual(
    new Set(expected.fields.keys()),
  )
  for (const [key, wanted] of expected.fields)
    expectFact(actual.fields.get(key)!, wanted, label)
}

export function expectRowSnapshot(
  actual: unknown,
  expected: unknown,
  label: string,
): void {
  expectFact(rowFacts(actual), rowFacts(expected), label)
}

type Cut = {
  handle: LiveQueryHandle
  source: SourceHandle<SnapshotRow>
  // What the source admitted for each current key, and the objects it holds.
  expected: ReadonlyMap<string, Fact>
  currentHeld: ReadonlyMap<string, Held>
  retained: ReadonlyArray<Retained>
  // Rows and keyed state rows that earlier cuts published, with their keys
  // and whether each is a live row.
  published: Array<Retained & { id: string; live: boolean }>
  // The binding's data rows are live rows. Its keyed state rows are always
  // snapshot rows: Solid publishes a new state row for each change.
  liveRows: boolean
  // A `findOne` query of key `a` shows only that key.
  findOne: boolean
}

// Compares every observation of one cut and returns the checkpoints it
// reached. The current data rows, the keyed `state` rows, the current source
// rows, each retained value and each earlier published row all hold what the
// source admitted. An earlier published row holds what it showed when
// published, or, for a live row, what the source now holds for its key.
function expectSnapshots(cut: Cut): ReadonlyArray<string> {
  const { handle, source, expected, currentHeld, retained, published } = cut
  const reached: Array<string> = []
  const result = handle.current()
  const shown = new Map(
    [...expected].filter(([id]) => !cut.findOne || id === `a`),
  )
  const data: unknown = result.data
  const rows = (
    cut.findOne ? (data === undefined ? [] : [data]) : data
  ) as Array<SnapshotRow>
  expect(rows, `complete current result`).toHaveLength(shown.size)
  expect(new Set(rows.map((row) => row.id)), `complete current keys`).toEqual(
    new Set(shown.keys()),
  )
  for (const row of rows)
    expectFact(
      rowFacts(row),
      shown.get(row.id)!,
      `current framework row ${row.id}`,
    )
  // The keyed map is another public path to the same rows.
  const state = result.state
  expect(state, `keyed state`).toBeDefined()
  expect(
    new Set([...state!.keys()].map(String)),
    `complete keyed state keys`,
  ).toEqual(new Set(shown.keys()))
  for (const [key, row] of state!)
    expectFact(
      rowFacts(row),
      shown.get(String(key))!,
      `keyed state row ${String(key)}`,
    )
  reached.push(`keyed-state-row`)
  // A correct detached framework result cannot excuse damage to the value it
  // borrowed. Check the current source at this cut. A retained value can also
  // reveal such damage when it is the object the source holds; this check
  // alone reaches a source whose `get` returns another object.
  for (const [id, wanted] of expected) {
    const current = source.collection.get(id)
    expectFact(rowFacts(current), wanted, `current source row ${id}`)
    expectHeld(current, currentHeld.get(id)!, `current source row ${id}`)
  }
  for (const saved of retained) {
    expectFact(rowFacts(saved.actual), saved.expected, saved.label)
    expectHeld(saved.actual, saved.held, saved.label)
    if (saved.held.length > 0) reached.push(`borrowed-identity`)
  }
  // A row the framework already handed out stays unchanged, or, when the
  // binding publishes live rows, follows the current source row of its key.
  for (const earlier of published) {
    if (!earlier.live)
      expectFact(rowFacts(earlier.actual), earlier.expected, earlier.label)
    else if (shown.has(earlier.id))
      expectFact(
        rowFacts(earlier.actual),
        shown.get(earlier.id)!,
        `${earlier.label} follows the current source row`,
      )
    else continue
    reached.push(`published-row`)
  }
  const known = new Set(published.map((earlier) => earlier.actual))
  for (const [id, shownRow, live] of [
    ...rows.map((row) => [row.id, row, cut.liveRows] as const),
    ...[...state!].map(([key, row]) => [String(key), row, false] as const),
  ])
    if (!known.has(shownRow)) {
      known.add(shownRow)
      published.push({
        id,
        live,
        label: `earlier published ${live ? `live row` : `row`} ${id}`,
        actual: shownRow,
        expected: rowFacts(shownRow),
        held: [],
      })
    }
  return reached
}

// Runs one history and returns the checkpoints it entered.
export async function runRowSnapshotHistory(
  driver: LiveQueryDriver,
  history: SnapshotHistory,
): Promise<ReadonlyArray<string>> {
  const declared = requiredStates(driver, history)
  const entered = new Set<string>()
  const enter = (state: string) => {
    if (!declared.includes(state))
      throw new Error(`Undeclared row-snapshot checkpoint: ${state}`)
    entered.add(state)
  }
  const resources = new ScenarioLifetime()
  const draft = driver.snapshotSourceUsesDraft === true
  // A failed comparison in the body is a violation of the row snapshot
  // law; a production or cleanup error stays a driver error.
  await resources.run(() =>
    oracleAssertion(LAW, async () => {
      const expected = new Map<string, Fact>()
      const currentHeld = new Map<string, Held>()
      const retained: Array<Retained> = []
      const published: Array<Retained & { id: string; live: boolean }> = []
      const check = () => {
        for (const state of expectSnapshots({
          handle: handle!,
          source,
          expected,
          currentHeld,
          retained,
          published,
          liveRows: driver.publishesLiveRows === true,
          findOne: history.input === `find-one`,
        }))
          enter(state)
        enter(`current-source-row`)
      }
      const initial = sourceRow(driver, history.shape, 0)
      const rows = history.peers
        ? [initial, { ...initial, id: `b` }]
        : [initial]
      const source = driver.makeSource(rows, undefined, {
        rowUpdateMode: `full`,
      })
      let handle: LiveQueryHandle | undefined
      try {
        for (const { id } of rows) {
          const actual = source.collection.get(id)
          const wanted = rowFacts(actual)
          expected.set(id, wanted)
          currentHeld.set(id, held(actual))
          retained.push(retain(`initial Collection.get ${id}`, actual, wanted))
          enter(`retained-initial-row`)
        }
        // Register before the hook so the source facts are recorded before
        // framework materialization can mutate any borrowed container.
        const subscription = source.collection.subscribeChanges(
          (changes) => {
            for (const change of changes) {
              const id = String(change.key)
              if (change.previousValue) {
                retained.push(
                  retain(
                    `previousValue ${id}`,
                    change.previousValue,
                    expected.get(id)!,
                  ),
                )
                enter(`retained-previousValue`)
              }
              if (change.type === `delete`) {
                // The deleted row's last value stays intact after it leaves
                // the Collection.
                retained.push(
                  retain(
                    `deleted change.value ${id}`,
                    change.value,
                    expected.get(id)!,
                  ),
                )
                enter(`retained-deleted-value`)
                expected.delete(id)
                currentHeld.delete(id)
              } else {
                const wanted = rowFacts(change.value)
                expected.set(id, wanted)
                currentHeld.set(id, held(change.value))
                // Record facts and the actual borrowed value before the hook
                // sees this admission. Keep checking it even if get() later
                // returns another object or the framework output is correct.
                retained.push(
                  retain(`change.value ${id}`, change.value, wanted),
                )
                enter(`retained-change-value`)
              }
            }
          },
          { includeInitialState: false },
        )
        resources.defer(() => subscription.unsubscribe())
        if (history.input === `collection`)
          handle = driver.mountCollection(source.collection)
        else {
          const build: QueryBuild = (q) => {
            const from = q.from({ row: source.collection })
            return history.input === `find-one`
              ? from
                  .where(({ row }: { row: SnapshotRow }) =>
                    driver.ops.eq(row.id, `a`),
                  )
                  .select(({ row }: { row: SnapshotRow }) => ({ ...row }))
                  .findOne()
              : from.select(({ row }: { row: SnapshotRow }) => ({ ...row }))
          }
          handle =
            history.input === `config`
              ? driver.mountConfig(build)
              : driver.mount(build)
        }
        resources.defer(() => handle?.unmount())
        await handle.flush()
        enter(history.input)
        enter(history.shape)
        check()
        if (history.peers && history.shape !== `introduced`) {
          const first = source.collection.get(`a`).config
          const second = source.collection.get(`b`).config
          expect(first, `admitted shared container`).not.toBeNull()
          expect(typeof first, `admitted shared container`).toBe(`object`)
          expect(second, `admitted shared container identity`).toBe(first)
          enter(`cross-row-alias`)
        }
        // Later sharing is credited from the source's own rows, never from the
        // intent of the write: which key admitted each container, and when.
        const admittedBy = new Map<object, { id: string; value: number }>()
        const relate = (id: string, value: number) => {
          if (history.later !== `shared` || draft) return
          const config: unknown = source.collection.get(id).config
          if (typeof config !== `object` || config === null) return
          const earlier = admittedBy.get(config)
          if (!earlier) admittedBy.set(config, { id, value })
          else if (value > 0 && earlier.id === id && earlier.value < value)
            enter(`later-same-row-reuse`)
          else if (value > 0 && earlier.id !== id && earlier.value === value)
            enter(`later-cross-row-alias`)
          else if (value > 0 && earlier.id !== id)
            enter(`later-cross-row-other-version`)
        }
        for (const { id } of rows) relate(id, 0)
        // The container each write carries, by key and version.
        const carried = new Map<string, unknown>()
        // Shared schedule over keys `a` then `b` per version: `b` takes the
        // container `a` just admitted (same version); `a` keeps the container
        // it held (same key, earlier version); `b` takes the container `a`
        // admitted two versions back (other key, earlier version).
        const adoption = (id: string, value: number): string | undefined => {
          if (history.later !== `shared`) return undefined
          if (value === 1 && id === `b`) return `a@1`
          if (value === 2 && id === `a`) return `a@1`
          if (value === 3 && id === `b`) return `a@2`
          return undefined
        }
        // Holds an optimistic transaction open: the mutation function waits
        // for `settle`, which resolves once the transaction has settled.
        const hold = (
          onMutate: () => void,
          confirm: () => void,
        ): {
          mutations: ReadonlyArray<{ original: unknown }>
          settle: () => Promise<void>
        } => {
          let release!: () => void
          const gate = new Promise<void>((resolve) => {
            release = resolve
          })
          resources.defer(release)
          const edit = driver.ops.createOptimisticAction({
            onMutate,
            mutationFn: async () => {
              await gate
              confirm()
            },
          })
          const tx = edit()
          void tx.when(`settled`).catch(() => undefined)
          resources.defer(() => tx.when(`settled`))
          return {
            mutations: tx.mutations,
            settle: async () => {
              release()
              await tx.when(`settled`)
            },
          }
        }
        const update = async (id: string, value: number) => {
          retained.push(
            retain(
              `Collection.get before ${value}`,
              source.collection.get(id),
              expected.get(id)!,
            ),
          )
          const before = expected.get(id)!
          const next = { ...sourceRow(driver, history.shape, value), id }
          // Odd versions split a shared node while retaining the previous
          // right input itself. Fresh-but-equal right objects cannot expose
          // a materializer that mutates a copy still needed by that path.
          const previousConfig = source.collection.get(id).config as {
            right: unknown
          }
          const adopted = adoption(id, value)
          const reusesRight =
            history.shape === `aliases` && value % 2 === 1 && !adopted
          if (adopted) next.config = carried.get(adopted)
          else if (reusesRight)
            (next.config as { right: unknown }).right = previousConfig.right
          carried.set(`${id}@${value}`, next.config)
          if (history.writes === `optimistic`) {
            // The held edit assigns every field, so its optimistic row carries
            // the shape too: null-prototype and array-subclass containers
            // pass through Core's draft copier. A native store does not:
            // Core's draft copier owns the representation of an assigned host
            // proxy and copies the store's own symbols, so the copy's
            // `solid-proxy` member points back at the copy and the held row
            // is cyclic (https://github.com/TanStack/db/issues/2625). That is
            // a Core draft limitation outside this receiving law. The held edit of a store-proxy history
            // assigns only the scalar, and the confirming source write
            // admits the store itself, as the settled cut shows.
            const edit = hold(
              () =>
                source.collection.update(id, (draftRow: SnapshotRow) => {
                  draftRow.value = next.value
                  if (history.shape !== `store-proxy`) {
                    draftRow.config = next.config
                    if (next.extra) draftRow.extra = next.extra
                    else delete draftRow.extra
                  }
                }),
              () => source.update(next),
            )
            retained.push(
              retain(
                `mutation.original before ${value}`,
                edit.mutations[0]!.original,
                before,
              ),
            )
            enter(`retained-original`)
            await handle!.flush()
            check()
            await edit.settle()
          } else {
            await handle!.apply(() => {
              const mutation = source.update(next)
              if (driver.snapshotSourceUsesDraft)
                expect(
                  mutation?.mutations.length,
                  `actual local originals`,
                ).toBeGreaterThan(0)
              if (mutation && mutation.mutations.length > 0) {
                for (const item of mutation.mutations)
                  retained.push(
                    retain(
                      `local mutation.original ${id}`,
                      item.original,
                      before,
                    ),
                  )
                enter(`retained-original`)
              }
            })
          }
          await handle!.flush()
          if (reusesRight && !draft && history.writes === `sync`) {
            expect(
              (source.collection.get(id).config as { right: unknown }).right,
            ).toBe(previousConfig.right)
            enter(`source-reference-reuse`)
          }
          relate(id, value)
          enter(history.writes)
          if (value >= 2) enter(`later-object-admission`)
          if (value === 3) enter(`root-delete-representation`)
          if (value === 1) enter(`nested-own-undefined`)
          // Only the controlled sync source promises this admission. The
          // local-only draft boundary owns its normalization policy; every
          // path still compares all user fields that it actually admits.
          if (history.shape === `shadowed` && value === 1 && !draft) {
            expect(
              Object.getOwnPropertyDescriptor(
                source.collection.get(id),
                userField,
              )?.enumerable,
              `source admitted enumerable user symbol`,
            ).toBe(true)
            enter(`enumerable-user-symbol`)
          }
          check()
        }
        for (let value = 1; value <= 3; value++)
          for (const { id } of rows) await update(id, value)
        if (history.membership) {
          // A new key enters, an existing key leaves, and every live key is
          // updated once more. The deleted row's last values stay intact.
          const inserted = { ...sourceRow(driver, history.shape, 4), id: `c` }
          if (history.writes === `optimistic`) {
            const edit = hold(
              () => source.collection.insert(inserted),
              () => source.insert(inserted),
            )
            await handle.flush()
            check()
            await edit.settle()
          } else await handle.apply(() => source.insert(inserted))
          await handle.flush()
          enter(`row-insert-admission`)
          check()
          const last = source.collection.get(`a`)
          // The delete drops the key from the expected rows as it is admitted.
          const lastFacts = expected.get(`a`)!
          retained.push(retain(`last Collection.get a`, last, lastFacts))
          if (history.writes === `optimistic`) {
            const edit = hold(
              () => source.collection.delete(`a`),
              () => source.remove(last),
            )
            retained.push(
              retain(
                `mutation.original before delete a`,
                edit.mutations[0]!.original,
                lastFacts,
              ),
            )
            enter(`retained-original`)
            await handle.flush()
            check()
            await edit.settle()
          } else await handle.apply(() => source.remove(last))
          await handle.flush()
          enter(`row-delete-admission`)
          check()
          for (const id of [`b`, `c`]) await update(id, 5)
        }
      } finally {
        resources.defer(() => handle?.collection()?.cleanup())
        resources.defer(() => source.collection.cleanup())
      }
    }),
  )
  // Every history enters exactly the checkpoints its premise declares.
  expect([...entered].sort()).toEqual([...declared].sort())
  return declared
}

const LAW = `row snapshot isolation`

/** A mutant binding for calibrations: every result row is replaced. */
export function withResultRows(
  handle: LiveQueryHandle,
  replace: (row: object) => object,
): LiveQueryHandle {
  return {
    ...handle,
    current: () => {
      const result = handle.current()
      return {
        ...result,
        data: (result.data as ReadonlyArray<object>).map(replace),
      }
    },
  }
}

// A mutant binding whose keyed state rows alone are replaced.
function withResultState(
  handle: LiveQueryHandle,
  replace: (row: object) => object,
): LiveQueryHandle {
  return {
    ...handle,
    current: () => {
      const result = handle.current()
      return {
        ...result,
        state: new Map(
          [...result.state!].map(([key, row]) => [key, replace(row)]),
        ),
      }
    },
  }
}

const cell = (overrides: Partial<SnapshotHistory>): SnapshotHistory => ({
  input: `callback`,
  writes: `sync`,
  shape: `object`,
  peers: false,
  later: `fresh`,
  membership: false,
  ...overrides,
})

const historyName = (history: SnapshotHistory) =>
  `${history.input}/${history.writes}/${history.shape}/${history.peers ? `two keys` : `one key`}` +
  (history.later === `shared` ? `/later sharing` : ``) +
  (history.membership ? `/insert and delete` : ``)

// Wrong answers for the calibrations, each through the real production path.
// A binding replaces each current row; a source changes what it admits or
// returns. Each one leaves every other observation correct.
function replacingRows(
  driver: LiveQueryDriver,
  replace: (row: Record<string, unknown>) => object,
): LiveQueryDriver {
  const each = (handle: LiveQueryHandle) =>
    withResultRows(handle, (row) => replace(row as Record<string, unknown>))
  return {
    ...driver,
    mount: (build) => each(driver.mount(build)),
  }
}
function changingSource(
  driver: LiveQueryDriver,
  change: <T extends { id: string }>(
    source: SourceHandle<T>,
    next: T,
  ) => ReturnType<SourceHandle[`update`]>,
  overrides: Partial<LiveQueryDriver> = {},
): LiveQueryDriver {
  return {
    ...driver,
    ...overrides,
    makeSource: (rows, collectionId, options) => {
      const source = driver.makeSource(rows, collectionId, options)
      return {
        ...source,
        update: (next) => change(source, next),
      }
    },
  }
}
// A binding that writes into the source rows it borrowed once it settles.
function writingIntoSource(
  driver: LiveQueryDriver,
  damage: (row: Record<PropertyKey, unknown>) => void,
): LiveQueryDriver {
  let source: Pick<SourceHandle, `collection`> | undefined
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const made = driver.makeSource(rows, collectionId, options)
      source = made
      return made
    },
    mount: (build) => {
      const handle = driver.mount(build)
      return {
        ...handle,
        flush: async () => {
          await handle.flush()
          for (const row of source!.collection.values())
            damage(row as Record<PropertyKey, unknown>)
        },
      }
    },
  }
}
// A source that damages the previous row each change message hands out, once
// the binding has settled: the oracle has recorded the objects that the
// previous row held by then.
function damagingPreviousValues(
  driver: LiveQueryDriver,
  damage: (previous: Record<string, unknown>) => void,
): LiveQueryDriver {
  const pending: Array<Record<string, unknown>> = []
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const source = driver.makeSource(rows, collectionId, options)
      source.collection.subscribeChanges(
        (changes) => {
          for (const change of changes)
            if (change.previousValue)
              pending.push(change.previousValue as Record<string, unknown>)
        },
        { includeInitialState: false },
      )
      return source
    },
    mount: (build) => {
      const handle = driver.mount(build)
      return {
        ...handle,
        flush: async () => {
          await handle.flush()
          for (const previous of pending.splice(0)) damage(previous)
        },
      }
    },
  }
}
// A source whose `get` returns a damaged copy once the last version is
// admitted. Every object that the source handed out earlier stays intact, so
// only the comparison of the current source row can reject it.
function returningDamagedCurrentRow(
  driver: LiveQueryDriver,
  damage: (row: Record<string, unknown>) => object,
): LiveQueryDriver {
  let source: Pick<SourceHandle, `collection`> | undefined
  let installed = false
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const made = driver.makeSource(rows, collectionId, options)
      source = made
      return made
    },
    mount: (build) => {
      const handle = driver.mount(build)
      return {
        ...handle,
        flush: async () => {
          await handle.flush()
          const collection = source!.collection
          if (
            !installed &&
            [...collection.values()].some((row) => row.value === 3)
          ) {
            installed = true
            const get: (key: unknown) => unknown =
              collection.get.bind(collection)
            Reflect.defineProperty(collection, `get`, {
              configurable: true,
              value: (key: unknown) => {
                const row = get(key) as Record<string, unknown> | undefined
                return row?.value === 3 ? damage(row) : row
              },
            })
          }
        },
      }
    },
  }
}

// A binding that keeps one copy per container object of the source row it
// borrowed, so two rows or two versions that hold the same container share a
// copy of the wrong row. Keyed by the source's container, it also acts on a
// hook that detaches its own output containers.
function cachingCopies(
  driver: LiveQueryDriver,
  byKey: boolean,
): LiveQueryDriver {
  let source: Pick<SourceHandle, `collection`> | undefined
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const made = driver.makeSource(rows, collectionId, options)
      source = made
      return made
    },
    mount: (build) => {
      const cache = new Map<unknown, { config: object; copy: object }>()
      return withResultRows(driver.mount(build), (row) => {
        const { id } = row as { id: string }
        const config: unknown = Reflect.get(
          source!.collection.get(id),
          `config`,
        )
        if (typeof config !== `object` || config === null) return row
        const key = byKey ? id : config
        const hit = cache.get(key)
        if (hit && hit.config === config) return hit.copy
        const copy = { ...row }
        cache.set(key, { config, copy })
        return copy
      })
    },
  }
}
// A binding that publishes a correct row, then damages the rows it published
// at earlier cuts.
function mutatingEarlierRows(driver: LiveQueryDriver): LiveQueryDriver {
  return {
    ...driver,
    mount: (build) => {
      const handle = driver.mount(build)
      const earlier = new Set<object>()
      return {
        ...handle,
        current: () => {
          const result = handle.current()
          const rows = result.data as Array<object>
          for (const row of earlier)
            if (!rows.includes(row)) Reflect.set(row, `value`, -1)
          for (const row of rows) earlier.add(row)
          return result
        },
      }
    },
  }
}
// A binding that keeps showing a row after its key left the source.
function keepingDeletedRows(driver: LiveQueryDriver): LiveQueryDriver {
  return {
    ...driver,
    mount: (build) => {
      const handle = driver.mount(build)
      const seen = new Map<string, object>()
      return {
        ...handle,
        current: () => {
          const result = handle.current()
          const rows = result.data as Array<{ id: string }>
          for (const row of rows) seen.set(row.id, row)
          const live = new Set(rows.map((row) => row.id))
          return {
            ...result,
            data: [
              ...rows,
              ...[...seen]
                .filter(([id]) => !live.has(id))
                .map(([, row]) => row),
            ],
          }
        },
      }
    },
  }
}
// A source that damages the value of each delete change message it hands out.
function damagingDeletedRows(driver: LiveQueryDriver): LiveQueryDriver {
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const source = driver.makeSource(rows, collectionId, options)
      source.collection.subscribeChanges(
        (changes) => {
          for (const change of changes)
            if (change.type === `delete`)
              Reflect.set(change.value as object, `damaged`, true)
        },
        { includeInitialState: false },
      )
      return source
    },
  }
}

// An equal container: same prototype, same own fields, another object.
function equalClone(container: unknown): unknown {
  if (typeof container !== `object` || container === null) return container
  return Array.isArray(container)
    ? [...container]
    : Object.assign(Object.create(Object.getPrototypeOf(container)), container)
}

/** The wrong answers that the check must reject, each with its history. */
export function rowSnapshotMutants(
  driver: LiveQueryDriver,
): Array<{ name: string; history: SnapshotHistory; mutant: LiveQueryDriver }> {
  const object = cell({})
  const last = (value: unknown) => Reflect.get(Object(value), `value`) === 3
  return [
    {
      name: `a binding shows a stale value`,
      history: object,
      mutant: replacingRows(driver, (row) => ({ ...row, value: -1 })),
    },
    {
      name: `a binding adds an undefined field`,
      history: object,
      mutant: replacingRows(driver, (row) => ({
        ...row,
        unexpected: undefined,
      })),
    },
    {
      name: `a binding drops an explicitly undefined nested field`,
      history: object,
      mutant: replacingRows(driver, (row) => {
        const extra = row.extra as Payload | undefined
        return extra ? { ...row, extra: { value: extra.value } } : row
      }),
    },
    {
      name: `a binding loses the source array subclass's methods`,
      history: cell({ shape: `array-subclass` }),
      mutant: replacingRows(driver, (row) => ({
        ...row,
        config: [...(row.config as Array<number>)],
      })),
    },
    {
      name: `a binding writes into a borrowed source row`,
      history: object,
      mutant: writingIntoSource(driver, (row) => {
        row.written = true
      }),
    },
    // The damaged row is the object that the last change message carried, so
    // the retained change value rejects it as well as the current-source
    // comparison. Only the calibration that returns a damaged copy of the
    // current row isolates the current-source comparison.
    {
      name: `a source damages its last admitted row`,
      history: object,
      mutant: changingSource(driver, (source, next) => {
        const result = source.update(next)
        if (last(next))
          Reflect.set(source.collection.get(next.id) as object, `damaged`, true)
        return result
      }),
    },
    // A local source returns its transaction's originals. These two keep
    // the current rows and previous values correct, so only the originals
    // themselves can reveal them.
    {
      name: `a local source returns a damaged original`,
      history: object,
      mutant: changingSource(
        driver,
        (source, next) => {
          const original = {
            ...(source.collection.get(next.id) as object),
            config: `damaged original`,
          }
          source.update(next)
          return { mutations: [{ original }] }
        },
        { snapshotSourceUsesDraft: true },
      ),
    },
    {
      name: `a local source returns no original`,
      history: object,
      mutant: changingSource(
        driver,
        (source, next) => {
          source.update(next)
          return { mutations: [] }
        },
        { snapshotSourceUsesDraft: true },
      ),
    },
    // Each of the next mutants damages one kind of retained value or one
    // observation, and leaves every other one correct.
    {
      name: `a source damages only a previous value`,
      history: object,
      mutant: damagingPreviousValues(driver, (previous) => {
        previous.damaged = true
      }),
    },
    // An equal clone leaves every value as it was, so only the objects that
    // a retained or current source value holds can reject these two.
    {
      name: `a source swaps a container of a previous value for an equal clone`,
      history: object,
      mutant: damagingPreviousValues(driver, (previous) => {
        previous.config = equalClone(previous.config)
      }),
    },
    {
      name: `a source returns a current row that holds an equal clone`,
      history: object,
      mutant: returningDamagedCurrentRow(driver, (row) => ({
        ...row,
        config: equalClone(row.config),
      })),
    },
    {
      name: `a source damages a nested object of its last admitted row`,
      history: object,
      mutant: changingSource(driver, (source, next) => {
        const result = source.update(next)
        if (last(next))
          Reflect.set(
            Reflect.get(source.collection.get(next.id), `config`) as object,
            `damaged`,
            true,
          )
        return result
      }),
    },
    {
      name: `a source returns a damaged copy of its current row`,
      history: object,
      mutant: returningDamagedCurrentRow(driver, (row) => ({
        ...row,
        damaged: true,
      })),
    },
    {
      name: `a binding damages a Date that the source admitted`,
      history: cell({ shape: `user-values` }),
      mutant: writingIntoSource(driver, (row) => {
        const when: unknown = Reflect.get(Object(row.config), `when`)
        if (when instanceof Date) when.setTime(0)
      }),
    },
    {
      name: `a binding swaps a borrowed container for an equal clone`,
      history: object,
      mutant: writingIntoSource(driver, (row) => {
        row.config = equalClone(row.config)
      }),
    },
    {
      name: `a binding splits a shared nested object into equal copies`,
      history: cell({ shape: `aliases` }),
      mutant: writingIntoSource(driver, (row) => {
        const config = row.config as { left: unknown; right: unknown }
        if (config.left === config.right)
          config.right = equalClone(config.right)
      }),
    },
    {
      name: `a binding caches a copy by container object across rows`,
      history: cell({ peers: true }),
      mutant: cachingCopies(driver, false),
    },
    {
      name: `a binding caches a copy by container object across versions`,
      history: cell({ peers: true, later: `shared` }),
      mutant: cachingCopies(driver, true),
    },
    {
      name: `a binding turns a null-prototype container into an ordinary one`,
      history: cell({ shape: `null-prototype` }),
      mutant: replacingRows(driver, (row) => ({
        ...row,
        config: { ...(row.config as object) },
      })),
    },
    {
      name: `a binding turns a class instance into a plain object`,
      history: cell({ shape: `user-values` }),
      mutant: replacingRows(driver, (row) => {
        const config = row.config as { box: object }
        return { ...row, config: { ...config, box: { ...config.box } } }
      }),
    },
    // A snapshot row must keep its value; a live row must keep following
    // the source, so a detached copy is wrong only for a live binding.
    driver.publishesLiveRows === true
      ? {
          name: `a live-row binding hands out rows that stop following the source`,
          history: object,
          mutant: replacingRows(driver, (row) => ({ ...row })),
        }
      : {
          name: `a binding damages a row it published at an earlier cut`,
          history: object,
          mutant: mutatingEarlierRows(driver),
        },
    {
      name: `a binding shows a stale keyed state row`,
      history: object,
      mutant: {
        ...driver,
        mount: (build) =>
          withResultState(driver.mount(build), (row) => ({
            ...row,
            value: -1,
          })),
      },
    },
    {
      name: `a binding keeps a deleted row in its result`,
      history: cell({ peers: true, membership: true }),
      mutant: keepingDeletedRows(driver),
    },
    {
      name: `a source damages the value of a delete change`,
      history: cell({ peers: true, membership: true }),
      mutant: damagingDeletedRows(driver),
    },
  ]
}

/**
 * Each cell of the grammar is one enumerated history: an input form, a write
 * path, a shape, one or two keys, and whether later writes share containers
 * or insert and delete keys. `writes` narrows the write paths for a source
 * that has only one, such as Solid's local-only receiving path.
 */
export function registerRowSnapshotOracle(
  driver: LiveQueryDriver,
  // The framework hook this driver mounts.
  {
    owns,
    writes = [`sync`, `optimistic`],
  }: {
    owns: ReadonlyArray<string>
    writes?: ReadonlyArray<SnapshotWrites>
  },
): void {
  const histories = snapshotHistories(driver, writes)
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  oracleProperty({
    id: `framework.${id}.row-snapshot`,
    owns,
    law: {
      statement: `For every value shape in the grammar, one or two keys, each input form (callback, config, supplied Collection, findOne), each write path (settled sync or held optimistic), later writes that share containers across keys and versions, and inserted and deleted keys, framework materialization leaves borrowed Collection values intact: current and retained source rows, admitted change values (a deleted row's too), previous values and mutation originals keep their complete user values (own fields, Date times, class-instance and container prototypes) and keep holding the same container objects at the same paths with the same sharing; rows and keyed state rows that the binding published earlier keep their values, except that the data rows of a binding that publishes live rows follow the current source row of their key; and the binding's current rows and keyed state rows follow the current source rows.`,
      authority: `docs/guides/mutations.md immutable updates and PendingMutation.original; ChangeMessage.previousValue's previous row; packages/db/tests/conformance/contract.ts result law; maintainer decision, Kyle Mathews, 2026-12-18: object identity and sharing in borrowed values are user values a hook must not change (the virtual keys are not user values, and hook output identity stays free); maintainer decision, Kyle Mathews, 2026-12-18: a row already handed to the framework stays unchanged after later source writes, and a live row of a binding that publishes live rows (Solid's stable store rows, accepted design S2 in docs/contributing/oracle-reviews/2026-10-30-solid-native-store-review.md) follows the current source row instead.`,
      limits: `One or two keys, three updates per key (a further update after inserts and deletes) and the value grammar of this module, at settled or held-handler cuts. Hook output identity and sharing are free. Core's normalization policy, arbitrary cycles, hidden symbols and callback atomicity are not judged; other settlement schedules belong to the optimistic-history owner.`,
    },
    histories: {
      enumerated: histories,
      states: [
        ...new Set(
          histories.flatMap((history) => requiredStates(driver, history)),
        ),
      ],
    },
    label: historyName,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(LAW, plan, observe, async () => {
        for (const state of await runRowSnapshotHistory(driver, plan.history))
          observe(`reach`, state)
      }),
    check: forwardAssertionJudgment,
    calibrations: rowSnapshotMutants(driver).map(
      ({ name, history, mutant }) => ({
        name,
        law: LAW,
        history: { enumerated: historyName(history) },
        driver: (
          plan: { history: SnapshotHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(LAW, plan, observe, async () => {
            await runRowSnapshotHistory(mutant, plan.history)
          }),
      }),
    ),
  })
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
