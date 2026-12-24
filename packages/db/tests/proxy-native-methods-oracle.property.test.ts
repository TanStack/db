/**
 * # Do built-in array and typed-array methods behave on a draft as natively?
 *
 * This oracle owns the promise that a built-in method called on a draft
 * array or typed array behaves as on the native value, checked on the call's
 * result and the change set that `withChangeTracking` returns. It owns
 * `src/proxy.ts`.
 *
 * ```ts
 * draft.list.slice(1)                                     // → the native result; an original object in it is a draft of that object
 * draft.list.sort()                                       // → the draft itself, where the native method returns the array
 * draft.list.at(99)                                       // → the native result, or the class of error the native call throws
 * withChangeTracking(row, (d) => { d.list.splice(0, 1) }) // → changes that reconstruct the native row's final list
 * withChangeTracking(row, (d) => { d.floats.reverse() })  // → the native order, with -0 and 0 in their native positions
 * ```
 *
 * Contract: a draft behaves like the native value it represents. Every
 * built-in method called on a draft array or typed array gives the native
 * result, returns the draft where the native method returns the array itself,
 * hands out drafts of the row's objects, and reports changes that reconstruct
 * the native row's final value.
 *
 * Model: the same call on a native row of equal data. The expected result
 * never reads a draft or production code.
 *
 * Grammar: a row value (an array of numbers, `undefined`, holes, objects, and
 * nested arrays of objects; or a `Float64Array` with `-0` and `NaN`), a method
 * from the built-in prototype, an index-shaped argument, and an optional write
 * through the result. The method list comes from `Array.prototype` and the
 * shared `TypedArray.prototype`, so a new built-in method fails the argument
 * check until it has arguments.
 *
 * Driver: `withChangeTracking` runs the same call on a draft of an equal row.
 *
 * Check, after the callback returns and its changes are detached: the call's
 * result or the class of the error it threw, whether it returned
 * the array itself, the row index of each original object in the result, and
 * the detached field value after the optional write.
 *
 * Authority: the draft contract in `src/proxy.ts` and the native-differential
 * laws in `tests/proxy-oracle.test.ts`.
 *
 * Limits:
 * - A mutator that changes nothing may report an equal value in its change
 *   set. Mutators mark a change without a revert check (see the revert oracle's
 *   limits).
 * - An object the callback inserts reads back as a draft, not as itself, so
 *   identity is checked only for objects of the original row.
 * - Callback arguments are fixed per method. The callbacks read only.
 */
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createChangeProxy, withChangeTracking } from '../src/proxy'
import { asProductionError } from './oracle-error-observation'
import { registerReplacement } from './proxy-replacement-oracle'
import { differs, oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'

// ---------------------------------------------------------------------------
// Campaigns. Each generated property has a fixed campaign and a random
// campaign over the same grammar and check. A path replay of one property
// runs its recorded history once and every other test stands aside. A seed
// alone reseeds the random campaigns.

import {
  ARRAY_METHODS,
  FIXED_SEED,
  MUTATORS,
  RUNS,
  TYPED_METHODS,
  TYPED_MUTATORS,
  arrayMethods,
  arraySpecArb,
  encodeArray,
  encodeTyped,
  expectArrayCall,
  expectTypedCall,
  observeArray,
  observeTyped,
  realizeArray,
  typedMethods,
  typedSpecArb,
} from './proxy-native-methods-fixture.js'
import type { ArrayRow, TypedRow } from './proxy-native-methods-fixture.js'
import type { Verdict } from './oracle-config.js'

// The model is native array and typed-array behavior. observeArray and
// observeTyped record a call on either side. expectArrayCall and
// expectTypedCall are the shared native-differential checks of the fixed rows.
// What this oracle owns: the gap report judges the built-in array and typed
// array method behavior of drafts in proxy.ts by this file's tests.

// Detached native containers use the fixture's existing encodings. Only the
// emptiness of the changes object is judged, so enumerable keys retain that
// observation without introducing class instances into the recorded data.
type NativeCallObservation = {
  result: unknown
  detached: string | Array<string> | undefined
  hasDetached: boolean
  changes: Record<string, true>
}

function assertionVerdict(checkpoint: string, compare: () => void): Verdict {
  try {
    compare()
    return pass
  } catch (error) {
    if (!(error instanceof Error) || error.name !== `AssertionError`)
      throw error
    return {
      kind: `violation`,
      checkpoint,
      difference: error.message,
      law: `native method refinement`,
      cause: error,
    }
  }
}

describe(`array methods behave like native arrays`, () => {
  // The row of the original fixed table, for every method.
  oracleProperty({
    id: `proxy.native-array-fixed-row`,
    law: {
      statement: `Each draft array method on the original fixed row returns the native result, preserves original-object identity relations, and detaches the native final field value.`,
      authority: `src/proxy.ts draft contract and tests/proxy-oracle.test.ts native differential laws`,
      limits: `Every Array.prototype method on one fixed row of objects, a number and a nested array, at indices 0, 1 and 3.`,
    },
    owns: [`src/proxy.ts`],
    histories: arrayMethods,
    label: (m) => `${m} on a fixed row gives the native result`,
    resolve: (m) => ({ m }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `proxy.native-array-fixed-row`,
        plan,
        observe,
        () => {
          for (const k of [0, 1, 3])
            expectArrayCall([{ x: 1 }, 2, [{ x: 3 }], { x: 0 }], plan.m, k)
        },
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: ARRAY_METHODS,
    law: {
      statement: `Draft array methods return the native result, preserve original-object identity relations, and detach the native final field value.`,
      authority: `src/proxy.ts draft contract and tests/proxy-oracle.test.ts native differential laws`,
      limits: `Bounded recipe arrays; fixed read-only callbacks; inserted objects have no original-row identity promise; no-op mutators may report equal changes.`,
    },
    owns: [`src/proxy.ts`],
    histories: {
      arbitrary: fc.tuple(
        arraySpecArb,
        fc.constantFrom(...arrayMethods),
        fc.nat(4),
      ),
      runs: RUNS,
      fixedSeeds: [FIXED_SEED],
    },
    model: ([spec, method, k]) => {
      const native = realizeArray(spec)
      const result = observeArray(native, method, k)
      return {
        result,
        items: encodeArray(native.items),
        changed:
          encodeArray(native.items) !== encodeArray(realizeArray(spec).items),
      }
    },
    driver: ([spec, method, k], observe) => {
      let result: unknown
      const changes = withChangeTracking(realizeArray(spec), (draft) => {
        result = observeArray(draft, method, k)
      })
      const detachedItems = (changes as Partial<ArrayRow>).items
      observe(`detached array call`, {
        result,
        detached: detachedItems && encodeArray(detachedItems),
        hasDetached: detachedItems !== undefined,
        changes: Object.fromEntries(
          Reflect.ownKeys(changes)
            .filter((key) =>
              Object.prototype.propertyIsEnumerable.call(changes, key),
            )
            .map((key) => [String(key), true]),
        ),
      })
    },
    check: ([spec, method, k], observations, expected) => {
      for (const { checkpoint, value } of observations) {
        const verdict = assertionVerdict(checkpoint, () => {
          const actual = value as NativeCallObservation
          const context = JSON.stringify({ spec, method, k })
          expect(actual.result, `result, ${context}`).toEqual(expected.result)
          if (expected.changed || actual.hasDetached)
            expect(actual.detached, `detached items, ${context}`).toBe(
              expected.items,
            )
          if (!expected.changed && !MUTATORS.has(method))
            expect(actual.changes, `no change, ${context}`).toEqual({})
        })
        if (verdict.kind === `violation`) return verdict
      }
      return observations.length === 1
        ? pass
        : violation(`complete history`, `the array call did not return`)
    },
  })
})
describe(`typed-array methods behave like native typed arrays`, () => {
  // The row of the original fixed table, for every method.
  oracleProperty({
    id: `proxy.native-typed-fixed-row`,
    law: {
      statement: `Each draft typed-array method on the original fixed row returns the native result and self relation, and detaches the native final field value with and without a write through the result.`,
      authority: `src/proxy.ts draft contract and tests/proxy-oracle.test.ts native differential laws`,
      limits: `Every TypedArray.prototype method on one fixed Float64Array row [3, 1, 2] at index 1.`,
    },
    owns: [`src/proxy.ts`],
    histories: typedMethods,
    label: (m) => `${m} on a fixed row gives the native result`,
    resolve: (m) => ({ m }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `proxy.native-typed-fixed-row`,
        plan,
        observe,
        () => {
          for (const write of [false, true])
            expectTypedCall([3, 1, 2], plan.m, 1, write)
        },
      ),
    check: forwardAssertionJudgment,
  })

  // Reversal swaps distinct signed-zero values. The native comparison checks
  // their final positions, including the detached change-set value.
  oracleProperty({
    id: `proxy.native-typed-signed-zero`,
    law: {
      statement: `Reversing a draft typed array of signed zeros preserves their native positions, including the detached change-set value.`,
      authority: `src/proxy.ts draft contract and tests/proxy-oracle.test.ts native differential laws`,
      limits: `One fixed Float64Array row [-0, 0] reversed without a write.`,
    },
    owns: [`src/proxy.ts`],
    histories: [`reversing signed zeros preserves their native positions`],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `proxy.native-typed-signed-zero`,
        plan,
        observe,
        () => {
          expectTypedCall([-0, 0], `reverse`, 0, false)
        },
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: TYPED_METHODS,
    law: {
      statement: `Draft typed-array methods return the native result and self relation, and detach the native final field value after a possible write through the result.`,
      authority: `src/proxy.ts draft contract and tests/proxy-oracle.test.ts native differential laws`,
      limits: `Float64Array recipes with fixed callbacks and bounded indices; no-op mutators may report equal changes.`,
    },
    owns: [`src/proxy.ts`],
    histories: {
      arbitrary: fc.tuple(
        typedSpecArb,
        fc.constantFrom(...typedMethods),
        fc.nat(4),
        fc.boolean(),
      ),
      runs: RUNS,
      fixedSeeds: [FIXED_SEED],
    },
    model: ([values, method, k, write]) => {
      const native: TypedRow = { t: Float64Array.from(values) }
      const result = observeTyped(native, method, k, write)
      return {
        result,
        values: encodeTyped(native.t),
        changed: native.t.some((v, i) => !Object.is(v, values[i])),
      }
    },
    driver: ([values, method, k, write], observe) => {
      let result: unknown
      const changes = withChangeTracking(
        { t: Float64Array.from(values) },
        (draft) => {
          result = observeTyped(draft, method, k, write)
        },
      )
      const detachedArray = (changes as Partial<TypedRow>).t
      observe(`detached typed-array call`, {
        result,
        detached: detachedArray && encodeTyped(detachedArray),
        hasDetached: detachedArray !== undefined,
        changes: Object.fromEntries(
          Reflect.ownKeys(changes)
            .filter((key) =>
              Object.prototype.propertyIsEnumerable.call(changes, key),
            )
            .map((key) => [String(key), true]),
        ),
      })
    },
    check: ([values, method, k, write], observations, expected) => {
      for (const { checkpoint, value } of observations) {
        const verdict = assertionVerdict(checkpoint, () => {
          const actual = value as NativeCallObservation
          const context = JSON.stringify({
            values: values.map(String),
            method,
            k,
            write,
          })
          expect(actual.result, `result, ${context}`).toEqual(expected.result)
          if (expected.changed || actual.hasDetached)
            expect(actual.detached, `detached typed array, ${context}`).toEqual(
              expected.values,
            )
          if (!expected.changed && !TYPED_MUTATORS.has(method))
            expect(actual.changes, `no change, ${context}`).toEqual({})
        })
        if (verdict.kind === `violation`) return verdict
      }
      return observations.length === 1
        ? pass
        : violation(`complete history`, `the typed-array call did not return`)
    },
  })
})

registerReplacement({
  id: `proxy.replacement-native`,
  owns: [`src/proxy.ts`],
  edits: {
    fill: (row, original) => {
      row.list.fill(original.item)
      row.list[0]!.x++
    },
    at: (row) => row.list.at(0)!.x++,
    reverse: (row) => row.list.reverse()[1]!.x++,
  },
})

// At a typed-array root there is no containing field. A native mutator
// reports the whole copy. A direct index write reports that index alone.
// Distinct adjacent values ensure that all three operations change the first byte.
const operations = [`reverse`, `index`, `subarray`, 'left', 'right'] as const
oracleProperty({
  id: `proxy.typed-root`,
  law: {
    statement: `For every byte draft, reversing the root or its full subarray and copying overlapping ranges report the native array. A single index write reports that index. The input bytes survive each edit.`,
    authority: `The native method law above and createChangeProxy's whole-copy report for a native mutation with no assigned property.`,
    limits: `A Uint8Array root with two consecutive bytes and one edit. An overlapping copy adds a third byte equal to the first.`,
  },
  owns: [`src/proxy.ts`],
  histories: {
    arbitrary: fc.record({
      op: fc.constantFrom(...operations),
      x: fc.nat(254),
    }),
    states: operations,
    constructed: operations.map((op) => ({
      name: op,
      enters: [op],
      build: (base: { op: (typeof operations)[number]; x: number }) => ({
        ...base,
        op,
      }),
    })),
    fixed: [{ name: 'right overlap', history: { op: 'right' as const, x: 1 } }],
    runs: 100,
    fixedSeeds: [2491],
  },
  // Native set takes its source before the first write, in either direction.
  model: ({ op, x }) =>
    op === 'left' || op === 'right'
      ? {
          stored: [x, x + 1, x],
          kind: 'Uint8Array',
          entries: Object.entries(
            op === 'left' ? [x + 1, x, x] : [x, x, x + 1],
          ),
        }
      : {
          stored: [x, x + 1],
          kind: op === `index` ? `record` : `Uint8Array`,
          entries:
            op !== `index`
              ? [
                  [`0`, x + 1],
                  [`1`, x],
                ]
              : [[`0`, x + 1]],
        },
  driver: ({ op, x }, observe) => {
    try {
      const stored =
        op === 'left' || op === 'right'
          ? Uint8Array.of(x, x + 1, x)
          : Uint8Array.of(x, x + 1)
      const { proxy, getChanges } = createChangeProxy(stored)
      if (op === 'left') proxy.set(proxy.subarray(1), 0)
      else if (op === 'right') proxy.set(proxy.subarray(0, 2), 1)
      else if (op === `reverse`) proxy.reverse()
      else if (op === `subarray`) proxy.subarray(0).reverse()
      else proxy[0] = x + 1
      const patch = getChanges()
      observe(`reach`, op)
      observe(`report`, {
        stored: [...stored],
        kind:
          Object.getPrototypeOf(patch) === Object.prototype
            ? `record`
            : patch.constructor.name,
        entries: Object.entries(patch),
      })
    } catch (error) {
      observe(`report`, asProductionError(error))
    }
  },
  check: (_, trace, expected) =>
    differs(`report`, `typed root`, trace.at(-1)?.value, expected) ?? pass,
  calibrations: [
    {
      name: `index write moved to another byte`,
      law: `typed root`,
      history: { constructed: `index` },
      corrupt: (trace, { x }) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? {
                ...entry,
                value: { ...(entry.value as object), entries: [[`1`, x + 1]] },
              }
            : entry,
        ),
    },
    {
      name: `typed array in place of index record`,
      law: `typed root`,
      history: { constructed: `index` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? {
                ...entry,
                value: { ...(entry.value as object), kind: `Uint16Array` },
              }
            : entry,
        ),
    },
    {
      name: `mutator loses array type`,
      law: `typed root`,
      history: { constructed: `reverse` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? {
                ...entry,
                value: { ...(entry.value as object), kind: `record` },
              }
            : entry,
        ),
    },
  ],
})
