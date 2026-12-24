/**
 * This oracle owns a binding's promise that it borrows Collection rows
 * without editing them, and that its rows follow the source while published
 * rows keep their values, read at settled or held-handler cuts. Each
 * framework's conformance oracle file registers it and owns the hook that
 * driver mounts.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ items }))
 *   source.get(key), change.value, change.previousValue, mutation.original
 *                       // → complete user values: own fields, Dates, class and container prototypes, same shared containers
 *   .data, .state       // → follow the current source rows
 * source.update(key, draft)
 *   earlier .data rows  // → keep the values they were published with (a live-row binding's data rows follow the current row)
 *   earlier .state rows // → keep the values they were published with, for every binding
 * ```
 *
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
 * describe production inputs. The hook output has no identity promise: a hook
 * may copy or detach the containers of its output, and the output's sharing is
 * free. Its published rows keep the value rule above and nothing more: only a
 * driver with `publishesLiveRows` may hand out data rows that follow the
 * source; every other published row, and every keyed state row, keeps its
 * value. The four virtual keys ($key, $origin, $collectionId,
 * $hasPendingWrites) are not user values (maintainer decision of 2026-12-18,
 * D4); the hook adds them to its output, and every comparison of a source row
 * leaves them out at the root. A hook that writes a virtual key onto a
 * borrowed source row is therefore not observed. The optimistic-history owner
 * covers other settlement schedules. Limits here: one or two keys, three
 * updates per key (a fourth and fifth after inserts and deletes), the value
 * grammar below, and settled or held-handler cuts. Core's normalization
 * policy, arbitrary cycles, hidden symbols and callback atomicity are not
 * judged.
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
  ConformanceResult,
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
  // An array is a user value with more than its elements. Beside `value % 3`
  // objects it holds an `undefined` element (an own index), a hole (no own
  // index, so an `undefined` stand-in is wrong), another element after the
  // hole, and an own property that is not an index. The source admits every
  // one of them as given at the initial row and at a settled sync write.
  if (shape === `array`) {
    const items: Array<unknown> = Array.from(
      { length: value % 3 },
      (_, index) => ({ value: value + index }),
    )
    items.push(undefined)
    items.length += 1
    items.push({ value })
    config = Object.assign(items, { label: `array ${value}` })
  }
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
  // Date, class-instance and primitive values are user values with no
  // plain-container form: the Date keeps its time, the instance its prototype
  // and fields, and the numbers and BigInt keep exactly the value they had
  // (negative zero and NaN are not their lookalikes `0` and `null`).
  if (shape === `user-values`)
    config = {
      when: new Date(1000 * (value + 1)),
      box: new UserBox(value),
      numbers: [-0, NaN, value],
      big: BigInt(value),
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

// Bounded exhaustive grammar. Three families of cells, each cell one
// enumerated history, and every family crosses all four input forms (callback,
// config object, supplied Collection, `findOne`; maintainer decision, Kyle
// Mathews, 2026-12-18, D1: the oracle explores the whole input space):
//   base      every shape crosses the input forms, both write paths and one or
//             two keys. Three versions split, merge and split aliases,
//             introduce nested objects, and remove root fields. A `findOne`
//             query of key `a` shows only that key: the other key's rows and
//             writes stay in the source and out of the result, and its result
//             is `undefined` once `a` leaves.
//   shared    two keys whose later writes carry containers that the source
//             already admitted: one key's container reaches the other key in
//             the same version, a key keeps its previous container, and a key
//             adopts a container another key admitted in an earlier version.
//             Immutable updates may share unchanged subtrees, so these are
//             legal source histories.
//   members   two keys, then an insert of a new key and a delete of an
//             existing key, then another update of every live key. Under
//             `findOne` the insert changes nothing that the result shows, and
//             the delete of `a` empties it, so every history is legal for every
//             input form.
// Absent-key writes are illegal and excluded. Only a driver with a real store
// supplies the store-proxy premise.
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
  const inputs = [`callback`, `config`, `collection`, `find-one`] as const
  return [
    ...cells(inputs, [false, true], fresh),
    ...cells(inputs, [true], { later: `shared`, membership: false }),
    ...cells(inputs, [true], { later: `fresh`, membership: true }),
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
// The user values that a shape's initial row holds beyond plain fields.
// `admittedStates` credits each one from the rows the source actually holds.
const userValueStates: Partial<Record<Shape, ReadonlyArray<string>>> = {
  array: [`array-hole`, `array-undefined-element`, `array-own-property`],
  'user-values': [`negative-zero`, `nan`, `bigint-field`],
}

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
    // The source admits these user values at its initial row, as given.
    ...(userValueStates[history.shape] ?? []),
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
 * an array, whose prototype keeps the existing method premise. An array's own
 * fields are its `length`, an own key for each element that exists (a hole has
 * none, an `undefined` element has one) and every own property that is not an
 * index. A leaf is compared by `Object.is`-style equality, so negative zero
 * is not zero and NaN is NaN; a BigInt is its value. Any other non-plain
 * object (a Map, a function, a RegExp) is an opaque leaf held by reference.
 * Hidden host symbols are outside the selected-value boundary at every level.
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

/**
 * The user values that a source row actually holds, found by looking at the
 * row and not at the write that carried it: a hole, an `undefined` element, an
 * own property of an array that is not an index, negative zero, NaN and a
 * BigInt. The reach of these states is what the source admitted.
 */
function admittedStates(row: unknown): ReadonlySet<string> {
  const found = new Set<string>()
  const walk = (
    node: unknown,
    above: ReadonlySet<object>,
    keys?: Array<PropertyKey>,
  ) => {
    if (typeof node === `bigint`) found.add(`bigint-field`)
    else if (typeof node === `number`) {
      if (Object.is(node, -0)) found.add(`negative-zero`)
      if (Number.isNaN(node)) found.add(`nan`)
    } else if (typeof node === `object` && node !== null && !above.has(node)) {
      const next = new Set([...above, node])
      const own = keys ?? fieldKeys(node)
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length; index++)
          if (!Object.hasOwn(node, index)) found.add(`array-hole`)
          else if (node[index] === undefined)
            found.add(`array-undefined-element`)
        if (own.some((key) => !/^(?:0|[1-9]\d*|length)$/.test(String(key))))
          found.add(`array-own-property`)
      }
      for (const key of own) walk(Reflect.get(node, key), next)
    }
  }
  walk(
    row,
    new Set(),
    typeof row === `object` && row !== null ? selectedRowKeys(row) : [],
  )
  return found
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
  if (actual.kind === `leaf` && expected.kind === `leaf`) {
    // A primitive is exactly its value (`Object.is`: negative zero is not zero,
    // NaN is NaN). An opaque object leaf compares as before.
    if (typeof expected.value === `object` && expected.value !== null)
      expect(actual, label).toEqual(expected)
    else expect(actual.value, label).toBe(expected.value)
    return
  }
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
  // What the binding shows at this cut. The caller reads it, so that a fault in
  // reading the result surface is a driver error and not a snapshot violation.
  result: ConformanceResult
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

// Compares every observation of one cut, in this order, and returns the
// checkpoints it reached. The current source rows, the current data rows, the
// keyed `state` rows, each retained value and each earlier published row all
// hold what the source admitted. An earlier published row holds what it showed
// when published, or, for a live row, what the source now holds for its key.
// The first comparison that fails is the violation's difference.
function expectSnapshots(cut: Cut): ReadonlyArray<string> {
  const { result, source, expected, currentHeld, retained, published } = cut
  const reached: Array<string> = []
  // The source's own rows come first. A framework result that borrows a
  // nested object of a source row shows damage to it too, so a comparison of
  // the result alone would name the framework for a fault of the source or of
  // a write through the borrowed value. A correct detached framework result
  // cannot excuse damage to the value it borrowed either. Check the current
  // source at this cut. A retained value can also reveal such damage when it
  // is the object the source holds; this check alone reaches a source whose
  // `get` returns another object.
  for (const [id, wanted] of expected) {
    const current = source.collection.get(id)
    expectFact(rowFacts(current), wanted, `current source row ${id}`)
    expectHeld(current, currentHeld.get(id)!, `current source row ${id}`)
    reached.push(...admittedStates(current))
  }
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
  // Each object is recorded once per rule, under the first path that showed
  // it. A keyed state row is a snapshot row for every binding, so it has its
  // own name: a comparison that fails for it names the keyed state path. A
  // live-row binding that shows one object as a data row and as a keyed state
  // row owes both rules for it, so live and snapshot records stay apart.
  const known = {
    live: new Set(
      published.filter((e) => e.live).map((earlier) => earlier.actual),
    ),
    snapshot: new Set(
      published.filter((e) => !e.live).map((earlier) => earlier.actual),
    ),
  }
  for (const [id, shownRow, kind] of [
    ...rows.map(
      (row) => [row.id, row, cut.liveRows ? `live row` : `row`] as const,
    ),
    ...[...state!].map(
      ([key, row]) => [String(key), row, `keyed state row`] as const,
    ),
  ]) {
    const live = kind === `live row`
    const seen = live ? known.live : known.snapshot
    if (!seen.has(shownRow)) {
      seen.add(shownRow)
      published.push({
        id,
        live,
        label: `earlier published ${kind} ${id}`,
        actual: shownRow,
        expected: rowFacts(shownRow),
        held: [],
      })
    }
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
  // Only the comparisons of `check` are the row snapshot law's: a failed one
  // is a violation of it. Everything else stays a driver error: a production
  // or cleanup error, a premise that the source or the grammar owes (a shared
  // container admitted, an original returned, a symbol admitted, a reference
  // reused) and a fault in reading the binding's result surface.
  await resources.run(() =>
    (async () => {
      const expected = new Map<string, Fact>()
      const currentHeld = new Map<string, Held>()
      const retained: Array<Retained> = []
      const published: Array<Retained & { id: string; live: boolean }> = []
      const check = () => {
        const result = handle!.current()
        const cut: Cut = {
          result,
          source,
          expected,
          currentHeld,
          retained,
          published,
          liveRows: driver.publishesLiveRows === true,
          findOne: history.input === `find-one`,
        }
        for (const state of oracleAssertion(LAW, () => expectSnapshots(cut)))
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
    })(),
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

// A source whose `get` hands out an equal copy of each initial row before the
// binding mounts, and damages those copies once the binding has settled. The
// oracle retains that copy as the initial row. The source's own rows, its
// change messages, its originals and the binding's rows stay intact, so only
// the comparison of the retained initial row can reject it.
function damagingInitialCopies(driver: LiveQueryDriver): LiveQueryDriver {
  const copies: Array<Record<string, unknown>> = []
  let mounted = false
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const source = driver.makeSource(rows, collectionId, options)
      const get: (key: unknown) => unknown = source.collection.get.bind(
        source.collection,
      )
      Reflect.defineProperty(source.collection, `get`, {
        configurable: true,
        value: (key: unknown) => {
          const row = get(key) as Record<string, unknown> | undefined
          if (mounted || !row) return row
          const copy = { ...row }
          copies.push(copy)
          return copy
        },
      })
      return source
    },
    mount: (build) => {
      mounted = true
      const handle = driver.mount(build)
      return {
        ...handle,
        flush: async () => {
          await handle.flush()
          for (const copy of copies.splice(0)) copy.damaged = true
        },
      }
    },
  }
}
// A source whose first change subscriber, the oracle's, receives an equal copy
// of each change value in place of the object that the Collection stores, and
// whose copies are damaged once the binding has settled. The binding and every
// other reader see the real rows, so only the comparison of the retained
// change value can reject it.
function damagingChangeValueCopies(driver: LiveQueryDriver): LiveQueryDriver {
  const copies: Array<Record<string, unknown>> = []
  return {
    ...driver,
    makeSource: (rows, collectionId, options) => {
      const source = driver.makeSource(rows, collectionId, options)
      const subscribe = source.collection.subscribeChanges.bind(
        source.collection,
      )
      let first = true
      Reflect.defineProperty(source.collection, `subscribeChanges`, {
        configurable: true,
        value: (callback: (changes: Array<any>) => void, config?: object) => {
          if (!first) return subscribe(callback, config)
          first = false
          return subscribe(
            (changes: Array<any>) =>
              callback(
                changes.map((change) => {
                  if (change.type === `delete`) return change
                  const copy = { ...change.value } as Record<string, unknown>
                  copies.push(copy)
                  return { ...change, value: copy }
                }),
              ),
            config,
          )
        },
      })
      return source
    },
    mount: (build) => {
      const handle = driver.mount(build)
      return {
        ...handle,
        flush: async () => {
          await handle.flush()
          for (const copy of copies.splice(0)) copy.damaged = true
        },
      }
    },
  }
}
// A binding that publishes a new keyed state row at every read and damages the
// state rows it published at earlier reads. Its data rows and its current
// state rows are correct, and a state row is no data row, so only the
// comparison of an earlier published keyed state row can reject it. It runs on
// a binding that publishes live data rows too: a keyed state row is a snapshot
// row for every binding.
function mutatingEarlierStateRows(driver: LiveQueryDriver): LiveQueryDriver {
  return {
    ...driver,
    mount: (build) => {
      const handle = driver.mount(build)
      const earlier = new Set<object>()
      return {
        ...handle,
        current: () => {
          const result = handle.current()
          const state = new Map(
            [...result.state!].map(([key, row]) => [key, { ...row }]),
          )
          for (const row of earlier) Reflect.set(row, `value`, -1)
          for (const row of state.values()) earlier.add(row)
          return { ...result, state }
        },
      }
    },
  }
}
// An optimistic action whose transaction returns a damaged copy of each held
// mutation's original. The Collection's rows and the binding stay intact, so
// only the comparison of the held original can reject it.
function damagingHeldOriginals(driver: LiveQueryDriver): LiveQueryDriver {
  return {
    ...driver,
    ops: {
      ...driver.ops,
      createOptimisticAction: (config) => {
        const action = driver.ops.createOptimisticAction(config)
        return (variables) => {
          const transaction = action(variables)
          return {
            when: (state) => transaction.when(state),
            mutations: transaction.mutations.map((mutation) => ({
              ...mutation,
              original: {
                ...(mutation.original as object),
                config: `damaged original`,
              },
            })),
          }
        }
      },
    },
  }
}

// An equal container: same prototype, same own fields, another object. An
// array keeps its length, its holes and its own properties.
function equalClone(container: unknown): unknown {
  if (typeof container !== `object` || container === null) return container
  if (!Array.isArray(container))
    return Object.assign(
      Object.create(Object.getPrototypeOf(container)),
      container,
    )
  const clone = new Array<unknown>(container.length)
  for (const key of Object.keys(container))
    Reflect.set(clone, key, Reflect.get(container, key))
  return clone
}

type RowSnapshotMutant = {
  name: string
  history: SnapshotHistory
  // The comparison of the check that rejects this mutant, as the label that
  // its failure message carries. It is the first comparison that fails, so a
  // mutant that two comparisons could reject names the earlier one.
  difference: string | RegExp
  // Builds the mutant afresh, so that no run starts with the state of another.
  mutant: () => LiveQueryDriver
}

/** The wrong answers that the check must reject, each with its history. */
export function rowSnapshotMutants(
  driver: LiveQueryDriver,
  writes: ReadonlyArray<SnapshotWrites>,
): Array<RowSnapshotMutant> {
  const object = cell({})
  const last = (value: unknown) => Reflect.get(Object(value), `value`) === 3
  return [
    {
      name: `a binding shows a stale value`,
      history: object,
      difference: `current framework row`,
      mutant: () => replacingRows(driver, (row) => ({ ...row, value: -1 })),
    },
    {
      name: `a binding adds an undefined field`,
      history: object,
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => ({
          ...row,
          unexpected: undefined,
        })),
    },
    {
      name: `a binding drops an explicitly undefined nested field`,
      history: object,
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
          const extra = row.extra as Payload | undefined
          return extra ? { ...row, extra: { value: extra.value } } : row
        }),
    },
    {
      name: `a binding loses the source array subclass's methods`,
      history: cell({ shape: `array-subclass` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => ({
          ...row,
          config: [...(row.config as Array<number>)],
        })),
    },
    // An array is a user value with more than its elements. A copy that reads
    // it back as a dense list of elements turns each hole into an `undefined`
    // element, and a copy that rebuilds the elements alone loses the property.
    {
      name: `a binding densifies the holes of a borrowed array`,
      history: cell({ shape: `array` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => ({
          ...row,
          config: Array.from(row.config as Array<unknown>),
        })),
    },
    {
      name: `a binding drops the own property of a borrowed array`,
      history: cell({ shape: `array` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
          const items = row.config as Array<unknown>
          const copy = new Array<unknown>(items.length)
          for (const key of Object.keys(items))
            if (/^(?:0|[1-9]\d*)$/.test(key))
              copy[Number(key)] = items[Number(key)]
          return { ...row, config: copy }
        }),
    },
    // A number leaf is exactly its value and a BigInt is not a Number.
    {
      name: `a binding turns negative zero into zero`,
      history: cell({ shape: `user-values` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
          const config = row.config as { numbers: Array<number> }
          return {
            ...row,
            config: {
              ...config,
              numbers: config.numbers.map((n) => (n === 0 ? 0 : n)),
            },
          }
        }),
    },
    {
      name: `a binding turns NaN into null`,
      history: cell({ shape: `user-values` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
          const config = row.config as { numbers: Array<number> }
          return {
            ...row,
            config: {
              ...config,
              numbers: config.numbers.map((n) => (Number.isNaN(n) ? null : n)),
            },
          }
        }),
    },
    {
      name: `a binding turns a BigInt into a Number`,
      history: cell({ shape: `user-values` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
          const config = row.config as { big: bigint }
          return { ...row, config: { ...config, big: Number(config.big) } }
        }),
    },
    {
      name: `a binding writes into a borrowed source row`,
      history: object,
      difference: `current source row`,
      mutant: () =>
        writingIntoSource(driver, (row) => {
          row.written = true
        }),
    },
    // The damaged row is the object that the last change message carried, so
    // the retained change value rejects it as well as the current-source
    // comparison. The current source row is compared first. Only the
    // calibration that returns a damaged copy of the current row isolates the
    // current-source comparison.
    {
      name: `a source damages its last admitted row`,
      history: object,
      difference: `current source row`,
      mutant: () =>
        changingSource(driver, (source, next) => {
          const result = source.update(next)
          if (last(next))
            Reflect.set(
              source.collection.get(next.id) as object,
              `damaged`,
              true,
            )
          return result
        }),
    },
    // A local source returns its transaction's originals. This one keeps the
    // current rows and previous values correct, so only the originals
    // themselves can reveal it. A source that returns no original breaks the
    // premise that a local source owes (`retained-original` is entered), and a
    // premise is no violation of this law.
    {
      name: `a local source returns a damaged original`,
      history: object,
      difference: `local mutation.original`,
      mutant: () =>
        changingSource(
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
    // Each of the next mutants damages one kind of retained value or one
    // observation, and leaves every other one correct.
    {
      name: `a source damages only a previous value`,
      history: object,
      difference: `previousValue`,
      mutant: () =>
        damagingPreviousValues(driver, (previous) => {
          previous.damaged = true
        }),
    },
    // An equal clone leaves every value as it was, so only the objects that
    // a retained or current source value holds can reject these two.
    {
      name: `a source swaps a container of a previous value for an equal clone`,
      history: object,
      difference: `previousValue`,
      mutant: () =>
        damagingPreviousValues(driver, (previous) => {
          previous.config = equalClone(previous.config)
        }),
    },
    {
      name: `a source returns a current row that holds an equal clone`,
      history: object,
      difference: `current source row`,
      mutant: () =>
        returningDamagedCurrentRow(driver, (row) => ({
          ...row,
          config: equalClone(row.config),
        })),
    },
    {
      name: `a source damages a nested object of its last admitted row`,
      history: object,
      difference: `current source row`,
      mutant: () =>
        changingSource(driver, (source, next) => {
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
      difference: `current source row`,
      mutant: () =>
        returningDamagedCurrentRow(driver, (row) => ({
          ...row,
          damaged: true,
        })),
    },
    // Each of these damages one retained value that no other reader holds.
    {
      name: `a source damages only the copy of its initial row that it returned`,
      history: object,
      difference: `initial Collection.get`,
      mutant: () => damagingInitialCopies(driver),
    },
    {
      name: `a source damages only the copy of a change value that it delivered`,
      history: object,
      difference: `change.value`,
      mutant: () => damagingChangeValueCopies(driver),
    },
    {
      name: `a binding damages a Date that the source admitted`,
      history: cell({ shape: `user-values` }),
      difference: `current source row`,
      mutant: () =>
        writingIntoSource(driver, (row) => {
          const when: unknown = Reflect.get(Object(row.config), `when`)
          if (when instanceof Date) when.setTime(0)
        }),
    },
    {
      name: `a binding swaps a borrowed container for an equal clone`,
      history: object,
      difference: `current source row`,
      mutant: () =>
        writingIntoSource(driver, (row) => {
          row.config = equalClone(row.config)
        }),
    },
    {
      name: `a binding splits a shared nested object into equal copies`,
      history: cell({ shape: `aliases` }),
      difference: `current source row`,
      mutant: () =>
        writingIntoSource(driver, (row) => {
          const config = row.config as { left: unknown; right: unknown }
          if (config.left === config.right)
            config.right = equalClone(config.right)
        }),
    },
    {
      name: `a binding caches a copy by container object across rows`,
      history: cell({ peers: true }),
      difference: `complete current keys`,
      mutant: () => cachingCopies(driver, false),
    },
    {
      // A binding that publishes live rows is already wrong at the first
      // detached copy, so its earlier live row fails before the current rows.
      name: `a binding caches a copy by container object across versions`,
      history: cell({ peers: true, later: `shared` }),
      difference: /^(?:current framework row|earlier published live row)/,
      mutant: () => cachingCopies(driver, true),
    },
    {
      name: `a binding turns a null-prototype container into an ordinary one`,
      history: cell({ shape: `null-prototype` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => ({
          ...row,
          config: { ...(row.config as object) },
        })),
    },
    {
      name: `a binding turns a class instance into a plain object`,
      history: cell({ shape: `user-values` }),
      difference: `current framework row`,
      mutant: () =>
        replacingRows(driver, (row) => {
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
          difference: `earlier published live row`,
          mutant: () => replacingRows(driver, (row) => ({ ...row })),
        }
      : {
          name: `a binding damages a row it published at an earlier cut`,
          history: object,
          difference: `earlier published row`,
          mutant: () => mutatingEarlierRows(driver),
        },
    // A live-row binding that shows its live data rows as its keyed state
    // rows: the data rows follow the source as they may, but an earlier
    // keyed state row then changes too, which only the snapshot comparison of
    // an earlier published keyed state row rejects.
    ...(driver.publishesLiveRows === true
      ? [
          {
            name: `a live-row binding shows its live data rows as its keyed state rows`,
            history: object,
            difference: `earlier published keyed state row`,
            mutant: () => ({
              ...driver,
              mount: (build: Parameters<LiveQueryDriver[`mount`]>[0]) => {
                const handle = driver.mount(build)
                return {
                  ...handle,
                  current: () => {
                    const result = handle.current()
                    const rows = result.data as ReadonlyArray<{ id: unknown }>
                    return {
                      ...result,
                      state: new Map(
                        [...result.state!].map(([key, row]) => [
                          key,
                          rows.find(
                            (data) => String(data.id) === String(key),
                          ) ?? row,
                        ]),
                      ),
                    }
                  },
                }
              },
            }),
          },
        ]
      : []),
    {
      name: `a binding damages a keyed state row it published at an earlier cut`,
      history: object,
      difference: `earlier published keyed state row`,
      mutant: () => mutatingEarlierStateRows(driver),
    },
    {
      name: `a binding shows a stale keyed state row`,
      history: object,
      difference: `keyed state row`,
      mutant: () => ({
        ...driver,
        mount: (build) =>
          withResultState(driver.mount(build), (row) => ({
            ...row,
            value: -1,
          })),
      }),
    },
    {
      name: `a binding keeps a deleted row in its result`,
      history: cell({ peers: true, membership: true }),
      difference: `complete current result`,
      mutant: () => keepingDeletedRows(driver),
    },
    {
      name: `a source damages the value of a delete change`,
      history: cell({ peers: true, membership: true }),
      difference: `deleted change.value`,
      mutant: () => damagingDeletedRows(driver),
    },
    // A held optimistic edit has its own original. A source with no held path
    // (a local-only source writes settled) has no such history.
    ...(writes.includes(`optimistic`)
      ? [
          {
            name: `an optimistic action returns a damaged original`,
            history: cell({ writes: `optimistic` }),
            difference: `mutation.original before`,
            mutant: () => damagingHeldOriginals(driver),
          },
        ]
      : []),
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
  // The statement names the write paths that this registration runs.
  const paths = writes
    .map((path) => (path === `sync` ? `settled sync` : `held optimistic`))
    .join(` or `)
  oracleProperty({
    id: `framework.${id}.row-snapshot`,
    owns,
    law: {
      statement: `For every value shape in the grammar (own fields, Date times, class instances, container prototypes, arrays with holes, undefined elements and own properties, negative zero, NaN, BigInt), one or two keys, each input form (callback, config, supplied Collection, findOne), each write path (${paths}), later writes that share containers across keys and versions, and inserted and deleted keys, framework materialization leaves borrowed Collection values intact: current and retained source rows, admitted change values (a deleted row's too), previous values and mutation originals keep their complete user values (own fields, Date times, class-instance and container prototypes) and keep holding the same container objects at the same paths with the same sharing; rows and keyed state rows that the binding published earlier keep their values, except that the data rows of a binding that publishes live rows follow the current source row of their key; and the binding's current rows and keyed state rows follow the current source rows.`,
      authority: `docs/guides/mutations.md immutable updates and PendingMutation.original; ChangeMessage.previousValue's previous row; packages/db/tests/conformance/contract.ts result law; maintainer decision, Kyle Mathews, 2026-12-18: object identity and sharing in borrowed values are user values a hook must not change (the virtual keys are not user values, and hook output identity stays free); maintainer decision, Kyle Mathews, 2026-12-18: a row already handed to the framework stays unchanged after later source writes, and a live row of a binding that publishes live rows (Solid's stable store rows, accepted design S2 in docs/contributing/oracle-reviews/2026-10-30-solid-native-store-review.md) follows the current source row instead.`,
      limits: `One or two keys, three updates per key (a further update after inserts and deletes) and the value grammar of this module, at settled or held-handler cuts. Hook output identity and sharing are free. Core's normalization policy, arbitrary cycles, hidden symbols and callback atomicity are not judged; other settlement schedules belong to the optimistic-history owner. A live row whose key has left the source has no promised value, so the check skips it. The virtual keys are filtered at the root of every source row: a hook that writes one onto a borrowed source row is not observed (the virtual keys are not user values). Premises that the source owes (a returned original, an admitted symbol, a shared container, a reused reference) are checked outside the law; a source that breaks one is a driver error.`,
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
    calibrations: rowSnapshotMutants(driver, writes).map(
      ({ name, history, difference, mutant }) => ({
        name,
        law: LAW,
        difference,
        history: { enumerated: historyName(history) },
        driver: (
          plan: { history: SnapshotHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(LAW, plan, observe, async () => {
            await runRowSnapshotHistory(mutant(), plan.history)
          }),
      }),
    ),
  })
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
