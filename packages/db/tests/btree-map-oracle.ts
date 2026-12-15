// For numeric keys, the BTree public API refines a Map with numeric traversal:
// point results retain payload identity/value, ranges and neighbors follow key
// order, and missing reads return the caller's fallback. The product grammar
// bounds keys, payloads and node sizes; comparator validation belongs to the
// index-update oracle. Product campaigns and ordinary shrink/replay controls
// use this same independent judgment.
import { expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { BTree } from '../src/utils/btree.js'
import {
  oracleAssertion,
  rethrowOracleFailure,
} from './oracle-assertion-adapter.js'

export type Payload = { v: number }
export type Stored = Readonly<{ reference: Payload; v: number }>
export type ReferenceModel = Map<number, Stored>
export type Action =
  | { type: `put`; key: number; v: number; overwrite?: boolean }
  | { type: `delete` | `read` | `clear`; key: number }
export type ActionResult = boolean | undefined

export const arbitraryAction: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    type: fc.constant(`put` as const),
    key: fc.integer({ min: 0, max: 199 }),
    v: fc.integer(),
    overwrite: fc.boolean(),
  }),
  fc.record({
    type: fc.constantFrom(`delete` as const, `read` as const, `clear` as const),
    key: fc.integer({ min: 0, max: 199 }),
  }),
)

// A fixed campaign and a random campaign run the same history grammar. A path
// replay of this property runs only its random campaign from the recorded seed
// and shrink path. Copy complete printed Replay: coordinates, including
// TANSTACK_DB_ORACLE_UNIT, TANSTACK_DB_ORACLE_SEED, TANSTACK_DB_ORACLE_PATH, and
// TANSTACK_DB_ORACLE_PROPERTY=btree-map.history, and its
// `pnpm exec oracle-replay packages/db/tests/btree-map-oracle.test.ts` command.

export function runMapHistory(
  nodeSize: number,
  actions: Array<Action>,
  onOverwriteBlocked?: () => void,
  onAboveMaximumNeighbor?: () => void,
): void {
  const tree = new BTree<number, Payload>((a, b) => a - b, nodeSize)
  const model: ReferenceModel = new Map()
  // Every operation in this grammar is legal. A thrown production error is
  // an outcome to reject, not a crash outside the Map comparison. Preserve
  // existing comparison and framework failures at their original checkpoint.
  try {
    expectRefinement(tree, model, 0)
    for (const action of actions) {
      if (
        action.type === `put` &&
        action.overwrite === false &&
        model.has(action.key)
      ) {
        onOverwriteBlocked?.()
      }
      applyAction(tree, model, action)
      if (
        onAboveMaximumNeighbor &&
        model.size > nodeSize &&
        [...model.keys()].every((key) => key < action.key)
      )
        onAboveMaximumNeighbor()
      expectRefinement(tree, model, action.key)
    }
  } catch (error) {
    rethrowOracleFailure(error)
    if (error instanceof Error && error.name === `AssertionError`) throw error
    oracleAssertion(`legal BTree history returns`, () =>
      expect({ threw: true, error }).toEqual({ threw: false }),
    )
  }
}

export const mapHistoryProperty = fc.property(
  fc.integer({ min: 4, max: 8 }),
  fc.array(arbitraryAction, { minLength: 1, maxLength: 64 }),
  (nodeSize, actions) => runMapHistory(nodeSize, actions),
)

// The model uses only Map operations and the declared numeric order. It does
// not use the tree's nodes, search helpers, or traversal code.
export function stepModel(
  model: ReferenceModel,
  action: Action,
  value: Payload | undefined,
): ActionResult {
  if (action.type === `put`) {
    const inserted = !model.has(action.key)
    if (inserted || action.overwrite !== false) {
      model.set(action.key, Object.freeze({ reference: value!, v: action.v }))
    }
    return inserted
  }
  if (action.type === `delete`) return model.delete(action.key)
  if (action.type === `clear`) model.clear()
  return undefined
}

// The driver invokes the public BTree API. It shares only the generated input
// payload with the model.
export function stepTree(
  tree: BTree<number, Payload>,
  action: Action,
  value: Payload | undefined,
): ActionResult {
  if (action.type === `put`)
    return tree.set(action.key, value!, action.overwrite)
  if (action.type === `delete`) return tree.delete(action.key)
  if (action.type === `clear`) tree.clear()
  return undefined
}

export function applyAction(
  tree: BTree<number, Payload>,
  model: ReferenceModel,
  action: Action,
): void {
  const value = action.type === `put` ? { v: action.v } : undefined
  const expectedResult = stepModel(model, action, value)
  const actualResult = stepTree(tree, action, value)
  oracleAssertion('applyAction', () =>
    expect(actualResult).toBe(expectedResult),
  )

  // Mutation return values alone cannot expose stale deletes/overwrites.
  expectValue(tree.get(action.key), model.get(action.key))
  oracleAssertion('applyAction', () =>
    expect(tree.has(action.key)).toBe(model.has(action.key)),
  )
  oracleAssertion('applyAction', () => expect(tree.size).toBe(model.size))
}

export function expectValue(
  actual: Payload | undefined,
  expected: Stored | undefined,
): void {
  oracleAssertion('expectValue', () => expect(actual).toBe(expected?.reference))
  oracleAssertion('expectValue', () => expect(actual?.v).toBe(expected?.v))
}

export function expectPair(
  actual: [number, Payload] | undefined,
  key: number | undefined,
  model: ReferenceModel,
): void {
  oracleAssertion('expectPair', () =>
    expect(actual).toEqual(
      key === undefined ? undefined : [key, model.get(key)!.reference],
    ),
  )
  if (key !== undefined) expectValue(actual?.[1], model.get(key))
}

// Law 2 for one range. The expected keys come from the sorted model keys, not
// from the tree's search or traversal code.
export function expectRange(
  tree: BTree<number, Payload>,
  model: ReferenceModel,
  sorted: ReadonlyArray<number>,
  low: number,
  high: number,
  includeHigh: boolean,
): void {
  const expected = sorted.filter(
    (key) => key >= low && (includeHigh ? key <= high : key < high),
  )
  const seen: Array<number> = []
  tree.forRange(low, high, includeHigh, (key, value) => {
    seen.push(key)
    expectValue(value, model.get(key))
  })
  oracleAssertion(`forRange(${low}, ${high}, ${includeHigh})`, () =>
    expect(seen, `forRange(${low}, ${high}, ${includeHigh})`).toEqual(expected),
  )
}

// This is the refinement check. It compares all public observations used by
// the index code with the independent Map model at the current history cut.
export function expectRefinement(
  tree: BTree<number, Payload>,
  model: ReferenceModel,
  probe: number,
): void {
  const sorted = [...model.keys()].sort((a, b) => a - b)
  // A missing key must return the caller's fallback on either side of the
  // tree, including when growth splits the root or deletion collapses it.
  const fallback = { v: probe }
  for (const key of [probe, (sorted[0] ?? 0) - 1, (sorted.at(-1) ?? 0) + 1]) {
    oracleAssertion('expectRefinement', () =>
      expect(tree.get(key, fallback)).toBe(
        model.has(key) ? model.get(key)!.reference : fallback,
      ),
    )
  }
  oracleAssertion('expectRefinement', () => expect(tree.size).toBe(model.size))
  oracleAssertion('expectRefinement', () =>
    expect(tree.minKey()).toBe(sorted[0]),
  )
  oracleAssertion('expectRefinement', () =>
    expect(tree.maxKey()).toBe(sorted[sorted.length - 1]),
  )
  const seen: Array<number> = []
  // Always invoke the scanner, including at initial/cleared/final empty cuts.
  tree.forRange(
    sorted[0] ?? -Infinity,
    sorted[sorted.length - 1] ?? Infinity,
    true,
    (key, value) => {
      seen.push(key)
      expectValue(value, model.get(key))
    },
  )
  oracleAssertion('expectRefinement', () => expect(seen).toEqual(sorted))
  // Bounds on existing keys test the inclusive and exclusive edges. Bounds
  // around the probe test ranges that start or end between keys, and the
  // reversed pair tests an empty range.
  const rangeBounds: Array<[number, number]> = [
    [probe - 23, probe + 37],
    [probe, probe],
    [probe + 5, probe - 5],
    [sorted[1] ?? probe, sorted.at(-2) ?? probe],
    [sorted[0] ?? probe, sorted[0] ?? probe],
  ]
  for (const [low, high] of rangeBounds) {
    for (const includeHigh of [true, false]) {
      expectRange(tree, model, sorted, low, high, includeHigh)
    }
  }
  expectPair(
    tree.nextHigherPair(probe),
    sorted.find((key) => key > probe),
    model,
  )
  expectPair(
    tree.nextLowerPair(probe),
    [...sorted].reverse().find((key) => key < probe),
    model,
  )
  expectPair(tree.nextHigherPair(undefined), sorted[0], model)
  expectPair(tree.nextLowerPair(undefined), sorted[sorted.length - 1], model)
}

// A caller can give NaN a position in a total numeric order. JavaScript's
// strict equality is not that comparator's equality. These tags keep the
// independent Map and recorded observations free of numeric serialization
// ambiguity; signed zero shares key zero, as the supplied comparator requires.
type TotalNumberKey = number | `NaN` | `negative infinity` | `positive infinity`
type TotalNumberInputKey = TotalNumberKey | `negative zero`
type TotalNumberAction = {
  type: `put` | `delete` | `read` | `clear`
  key: TotalNumberInputKey
  value: number
  overwrite: boolean
}
export type TotalNumberHistory = {
  nodeSize: number
  direction: `asc` | `desc`
  nanPosition: `first` | `middle` | `last`
  finiteCount: number
  initialNaN: boolean
  valueSeed: number
  tail: Array<TotalNumberAction>
}
export type TotalNumberPlan = {
  history: TotalNumberHistory
  order: Array<TotalNumberKey>
  actions: Array<TotalNumberAction>
  deletionIndex: number
}
type TotalNumberCut = {
  result: number | boolean | null | undefined
  size: number
  entries: Array<[TotalNumberKey, number | null]>
  minimum: TotalNumberKey | null
  maximum: TotalNumberKey | null
  lookup: number | null | undefined
  nanValue: number | null | undefined
  hasKey: boolean
  hasNaN: boolean
}
export type TotalNumberObservation = {
  cuts: Array<TotalNumberCut>
  error: string | null
}

const totalNumberInputKey: fc.Arbitrary<TotalNumberInputKey> = fc.oneof(
  fc.integer({ min: -8, max: 31 }),
  fc.constantFrom(
    `NaN` as const,
    `negative infinity` as const,
    `positive infinity` as const,
    `negative zero` as const,
  ),
)
export const totalNumberHistory: fc.Arbitrary<TotalNumberHistory> = fc.record({
  nodeSize: fc.integer({ min: 4, max: 8 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  nanPosition: fc.constantFrom(
    `first` as const,
    `middle` as const,
    `last` as const,
  ),
  finiteCount: fc.integer({ min: 0, max: 20 }),
  initialNaN: fc.boolean(),
  valueSeed: fc.integer({ min: -1000, max: 1000 }),
  tail: fc.array(
    fc.record({
      type: fc.constantFrom(
        `put` as const,
        `delete` as const,
        `read` as const,
        `clear` as const,
      ),
      key: totalNumberInputKey,
      value: fc.integer({ min: -1000, max: 1000 }),
      overwrite: fc.boolean(),
    }),
    { maxLength: 24 },
  ),
})

export function resolveTotalNumberHistory(
  history: TotalNumberHistory,
): TotalNumberPlan {
  const order: Array<TotalNumberKey> = [
    `negative infinity`,
    ...Array.from({ length: 40 }, (_, index) => index - 8),
    `positive infinity`,
  ]
  if (history.direction === `desc`) order.reverse()
  const nanIndex =
    history.nanPosition === `first`
      ? 0
      : history.nanPosition === `last`
        ? order.length
        : 10
  order.splice(nanIndex, 0, `NaN`)
  const actions: Array<TotalNumberAction> = Array.from(
    { length: history.finiteCount },
    (_, key) => ({
      type: `put`,
      key,
      value: history.valueSeed + key,
      overwrite: true,
    }),
  )
  if (history.initialNaN)
    actions.push({
      type: `put`,
      key: `NaN`,
      value: history.valueSeed,
      overwrite: true,
    })
  const deletionIndex = actions.length
  actions.push(
    { type: `delete`, key: `NaN`, value: 0, overwrite: true },
    { type: `delete`, key: `NaN`, value: 0, overwrite: true },
    ...history.tail,
  )
  return { history, order, actions, deletionIndex }
}

const canonicalNumberKey = (key: TotalNumberInputKey): TotalNumberKey =>
  key === `negative zero` ? 0 : key

// The model is the same abstract keyed Map as the finite-number owner above.
// Its caller-declared order is a flat list: filtering it by membership gives
// every expected scan and endpoint, independently of BTree search or shape.
export function modelTotalNumberHistory(
  plan: TotalNumberPlan,
): TotalNumberObservation {
  const rows = new Map<TotalNumberKey, number>()
  const cut = (
    result: TotalNumberCut[`result`],
    key?: TotalNumberKey,
  ): TotalNumberCut => {
    const keys = plan.order.filter((candidate) => rows.has(candidate))
    return {
      result,
      size: rows.size,
      entries: keys.map((candidate) => [candidate, rows.get(candidate)!]),
      minimum: keys[0] ?? null,
      maximum: keys.at(-1) ?? null,
      lookup: key === undefined ? null : (rows.get(key) ?? null),
      nanValue: rows.get(`NaN`) ?? null,
      hasKey: key === undefined ? false : rows.has(key),
      hasNaN: rows.has(`NaN`),
    }
  }
  const cuts = [cut(null)]
  for (const action of plan.actions) {
    const key = canonicalNumberKey(action.key)
    let result: TotalNumberCut[`result`] = null
    switch (action.type) {
      case `put`:
        result = !rows.has(key)
        if (result || action.overwrite) rows.set(key, action.value)
        break
      case `delete`:
        result = rows.delete(key)
        break
      case `read`:
        result = rows.get(key) ?? null
        break
      case `clear`:
        rows.clear()
    }
    cuts.push(cut(result, key))
  }
  return { cuts, error: null }
}

function numberFromKey(key: TotalNumberInputKey): number {
  switch (key) {
    case `NaN`:
      return Number.NaN
    case `negative infinity`:
      return Number.NEGATIVE_INFINITY
    case `positive infinity`:
      return Number.POSITIVE_INFINITY
    case `negative zero`:
      return -0
    default:
      return key
  }
}
function keyFromNumber(key: number | undefined): TotalNumberKey | null {
  if (key === undefined) return null
  if (Number.isNaN(key)) return `NaN`
  if (key === Number.NEGATIVE_INFINITY) return `negative infinity`
  if (key === Number.POSITIVE_INFINITY) return `positive infinity`
  return key === 0 ? 0 : key
}

export function totalNumberReachState(
  history: Pick<TotalNumberHistory, `direction` | `nanPosition`>,
  regime: `empty` | `leaf` | `multi-level` | `present`,
): string {
  return `${regime} ${history.direction} NaN ${history.nanPosition}`
}

// The rank Map is the caller's supplied comparator, not an expected BTree
// result. Public snapshots record all entries and both queried-key reads after
// every operation. A production throw is data; framework failures still escape.
export function observeTotalNumberHistory(
  plan: TotalNumberPlan,
  enter: (state: string) => void,
): TotalNumberObservation {
  const ranks = new Map(
    plan.order.map((key, index) => [numberFromKey(key), index]),
  )
  const tree = new BTree<number, number | null>(
    (left, right) => ranks.get(left)! - ranks.get(right)!,
    plan.history.nodeSize,
  )
  const cut = (
    result: TotalNumberCut[`result`],
    key?: number,
  ): TotalNumberCut => {
    const minimum = tree.minKey()
    const maximum = tree.maxKey()
    const entries: TotalNumberCut[`entries`] = []
    if (minimum !== undefined && maximum !== undefined)
      tree.forRange(minimum, maximum, true, (current, value) => {
        entries.push([keyFromNumber(current)!, value])
      })
    return {
      result,
      size: tree.size,
      entries,
      minimum: keyFromNumber(minimum),
      maximum: keyFromNumber(maximum),
      lookup: key === undefined ? null : tree.get(key, null),
      nanValue: tree.get(Number.NaN, null),
      hasKey: key === undefined ? false : tree.has(key),
      hasNaN: tree.has(Number.NaN),
    }
  }
  const cuts: Array<TotalNumberCut> = []
  let error: string | null = null
  try {
    cuts.push(cut(null))
  } catch (failure) {
    rethrowOracleFailure(failure)
    error = failure instanceof Error ? failure.message : String(failure)
  }
  for (const [index, action] of plan.actions.entries()) {
    if (error !== null) break
    if (index === plan.deletionIndex) {
      const before = cuts.at(-1)!
      const regime = before.hasNaN
        ? `present`
        : before.size === 0
          ? `empty`
          : before.size <= plan.history.nodeSize
            ? `leaf`
            : `multi-level`
      // Reach records already captured public facts, outside product catches.
      enter(totalNumberReachState(plan.history, regime))
    }
    try {
      const key = numberFromKey(action.key)
      let result: TotalNumberCut[`result`] = null
      switch (action.type) {
        case `put`:
          result = tree.set(key, action.value, action.overwrite)
          break
        case `delete`:
          result = tree.delete(key)
          break
        case `read`:
          result = tree.get(key, null)
          break
        case `clear`:
          tree.clear()
      }
      cuts.push(cut(result, key))
    } catch (failure) {
      rethrowOracleFailure(failure)
      error = failure instanceof Error ? failure.message : String(failure)
    }
  }
  return { cuts, error }
}
