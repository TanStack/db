/**
 * # Do draft Map and Set iterators preserve native live semantics?
 *
 * This oracle owns the promise that iterating a draft Map, Set or Array
 * behaves as on the native value, checked on the visits, the change set of
 * `withChangeTracking` and the row `collection.update` stores. It owns
 * `src/proxy.ts`.
 *
 * ```ts
 * withChangeTracking(row, (d) => { for (const v of d.map.values()) d.map.delete(other) }) // → visits what a native Map visits, each entry once
 * withChangeTracking(row, (d) => { for (const v of d.list) d.list.push(x) }) // → the open iterator visits the pushed element, as on a native array
 * withChangeTracking(row, (d) => { d.map.forEach(() => {}) })                // → {} (reads alone report no change)
 * withChangeTracking(row, (d) => { d.set.add(raw); raw.x = 2 })              // → raw stays shared in the callback, then the change set holds a detached copy with x = 2
 * collection.update(1, (d) => { for (const v of d.set) v.x = 2 })            // → the stored row has the native written values, before and after persist
 * ```
 *
 * Iterators and `forEach` see membership changes made before an entry is
 * consumed. They visit each entry once, use the draft collection as the
 * callback receiver, and report no change for reads alone. New caller-owned
 * members remain shared during the callback, then detach in the returned
 * change set.
 * Existing members reuse one draft identity across values, entries, iterator,
 * and `forEach` paths.
 *
 * Each operation also runs against a native Map or Set where possible. The
 * oracle compares membership, key order, callback arguments, nested writes,
 * aliases, cycles, rollback after throw, and the final detached result. Whole-
 * object detachment rules live in the companion contract, not this model.
 *
 * Array iterators follow the same live rule: an edit made while an iterator
 * is open (a push, a removal, an index write, a length cut) changes what it
 * visits next, as on a native array, and an object element is a draft.
 */
import { describe, expect, vi } from 'vitest'
import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createChangeProxy, withChangeTracking } from '../src/proxy.js'
import { asProductionError } from './oracle-error-observation'
import { registerReplacement } from './proxy-replacement-oracle'
import { expectMembers, protocols, visit } from './proxy-iteration-fixture.js'
import { differs, oracleCellId, oracleProperty, pass } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import type { Item, Protocol } from './proxy-iteration-fixture.js'

/**
 * The native Map, Set, or Array run is the model. A draft run must visit the
 * same members in the same order, and report the same detached changes.
 */
function expectNativeVisits(actual: unknown, expected: unknown): void {
  expect(actual).toEqual(expected)
}

/**
 * The native Map or Set after `visit` writes `x = 2` through every member.
 * A draft write under the same protocol must match these values before and
 * after the update persists. This is the native model of that write.
 */
function nativeWrittenValues<T extends Map<unknown, Item> | Set<Item>>(
  values: T,
  protocol: Protocol,
): T {
  visit(values, protocol, (value) => {
    value.x = 2
  })
  return values
}

const iterationAuthority = `src/proxy.ts draft Map, Set and Array iteration contract stated above; the native Map, Set or Array run is the model`

describe(`Array draft iteration`, () => {
  type Element = { x: number } | number
  const iterations: Array<
    [string, (array: Array<Element>) => Iterable<unknown>]
  > = [
    [`for...of`, (array) => array],
    [`values()`, (array) => array.values()],
    [`entries()`, (array) => array.entries()],
  ]
  // Each edit runs while the iterator holds its first element.
  const edits: Array<
    [string, (array: Array<Element>, first: unknown) => void]
  > = [
    [`push`, (array) => array.push({ x: 9 }, 8)],
    [`pop`, (array) => array.pop()],
    [`shift`, (array) => array.shift()],
    [`index write`, (array) => (array[1] = 7)],
    [`length cut`, (array) => (array.length = 1)],
    [
      `write through the element`,
      (_array, first) => {
        const element = (Array.isArray(first) ? first[1] : first) as {
          x: number
        }
        element.x = 10
      },
    ],
  ]
  const run = (
    array: Array<Element>,
    iterate: (array: Array<Element>) => Iterable<unknown>,
    edit: (array: Array<Element>, first: unknown) => void,
  ) => {
    const visited: Array<unknown> = []
    for (const value of iterate(array)) {
      if (visited.length === 0) edit(array, value)
      visited.push(JSON.parse(JSON.stringify(value)))
    }
    return visited
  }
  const make = (): { items: Array<Element> } => ({
    items: [{ x: 1 }, 2, { x: 3 }],
  })

  const runArrayEdit = (
    iterate: (array: Array<Element>) => Iterable<unknown>,
    edit: (array: Array<Element>, first: unknown) => void,
  ) => {
    const native = make()
    const expectedVisits = run(native.items, iterate, edit)
    let visits: Array<unknown> = []
    const changes = withChangeTracking(make(), (draft) => {
      visits = run(draft.items, iterate, edit)
    })
    expectNativeVisits(visits, expectedVisits)
    expectNativeVisits(changes, { items: native.items })
  }

  describe.each(iterations)(`%s`, (iteration, iterate) => {
    // What this oracle owns: the gap report judges the draft's Map, Set, and
    // Array iteration in proxy.ts by this file's tests.
    oracleProperty({
      // One law per iteration, each with its own cell id.
      id: oracleCellId(`proxy.iteration-array-edits`, iteration),
      law: {
        statement: `An edit made while a draft array iterator is open changes what it visits next as on a native array, and the detached changes equal the native result.`,
        authority: iterationAuthority,
        limits: `Three iteration forms over one three-element array, each with six edits made while the iterator holds its first element.`,
      },
      owns: [`src/proxy.ts`],
      histories: edits.map(([name]) => name),
      label: (edit) =>
        `matches native visits and detached changes after ${edit}`,
      resolve: (name) => ({
        edit: edits.find(([candidate]) => candidate === name)![1],
      }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `proxy.iteration-array-edits`,
          plan,
          observe,
          () => runArrayEdit(iterate, plan.edit),
        ),
      check: forwardAssertionJudgment,
    })
  })
})

describe.each([`Map`, `Set`] as const)(
  `%s caller-owned insertion values`,
  (kind) => {
    const runInsertionValues = (
      operation: `mutate` | `delete-readd` | `second-entry`,
    ) => {
      const run = (values: Map<string, Item> | Set<Item>) => {
        const item = { x: 1 }
        if (values instanceof Map) values.set(`a`, item)
        else values.add(item)
        if (operation === `delete-readd`) {
          if (values instanceof Map) values.delete(`a`)
          else values.delete(item)
        }
        item.x = 2
        if (operation !== `mutate`) {
          if (values instanceof Map)
            values.set(operation === `second-entry` ? `b` : `a`, item)
          else values.add(item)
        }
      }
      const make = () =>
        kind === `Map` ? new Map<string, Item>() : new Set<Item>()
      const expected = make()
      run(expected)
      const changes = withChangeTracking({ values: make() }, (draft) =>
        run(draft.values),
      )
      expectNativeVisits(
        [...(changes.values as ReturnType<typeof make>).values()],
        [...expected.values()],
      )
    }
    oracleProperty({
      // One law per collection kind, each with its own cell id.
      id: oracleCellId(`proxy.iteration-insertion-values`, kind),
      work: { ratio: 1 },
      law: {
        statement: `A caller-owned object inserted into a draft Map or Set stays shared while the callback runs, then detaches with the native final values.`,
        authority: iterationAuthority,
        limits: `Mutation after insertion, delete and re-add, and a second entry for one raw object.`,
      },
      owns: [`src/proxy.ts`],
      histories: [`mutate`, `delete-readd`, `second-entry`] as const,
      label: (operation) =>
        `matches native raw-object mutation after insertion: ${operation}`,
      resolve: (operation) => ({ operation }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `proxy.iteration-insertion-values`,
          plan,
          observe,
          () => runInsertionValues(plan.operation),
        ),
      check: forwardAssertionJudgment,
    })
  },
)

describe.each([`Map`, `Set`] as const)(`%s nested iteration laws`, (kind) => {
  const runNestedIteration = (protocol: Protocol) => {
    const run = (values: Map<unknown, Item> | Set<Item>) => {
      const seen: Array<number> = []
      visit(values, protocol, (value) => {
        if (seen.length > 5) throw new Error(`Iteration did not terminate`)
        seen.push(value.x)
        value.x += 10
        if (seen.length === 1) {
          if (values instanceof Map) {
            values.delete(2)
            values.set(3, { x: 3 })
          } else {
            values.delete([...values][1]!)
            values.add({ x: 3 })
          }
        }
      })
      return { seen, values: [...values.values()] }
    }
    const make = () =>
      kind === `Map`
        ? new Map([
            [1, { x: 1 }],
            [2, { x: 2 }],
          ])
        : new Set([{ x: 1 }, { x: 2 }])
    const expected = run(make())
    const changes = withChangeTracking({ values: make() }, (draft) => {
      expectNativeVisits(run(draft.values), expected)
    })
    expect([
      ...(changes.values as Map<unknown, Item> | Set<Item>).values(),
    ]).toEqual(expected.values)
  }
  oracleProperty({
    // One law per collection kind, each with its own cell id.
    id: oracleCellId(`proxy.iteration-nested-membership`, kind),
    law: {
      statement: `A draft Map or Set iteration protocol sees membership changes made before an entry is consumed, visits each entry once, and ends with the native values.`,
      authority: iterationAuthority,
      limits: `Two initial entries; the first visit deletes the second entry and adds a third, under each of the four iteration protocols.`,
    },
    owns: [`src/proxy.ts`],
    histories: protocols,
    label: (protocol) =>
      `${protocol} matches native membership changes during iteration`,
    resolve: (protocol) => ({ protocol }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `proxy.iteration-nested-membership`,
        plan,
        observe,
        () => runNestedIteration(plan.protocol),
      ),
    check: forwardAssertionJudgment,
  })
})

function runSetClearReadd(protocol: Protocol) {
  const run = (values: Set<Item>) => {
    const seen: Array<number> = []
    visit(values, protocol, (value) => {
      if (seen.length > 2) throw new Error(`Iteration did not terminate`)
      seen.push(value.x)
      if (seen.length === 1) {
        value.x = 3
        values.clear()
        values.add(value)
      }
    })
    return seen
  }
  const expected = run(new Set([{ x: 1 }, { x: 2 }]))
  const changes = withChangeTracking(
    { values: new Set([{ x: 1 }, { x: 2 }]) },
    (draft) => {
      expectNativeVisits(run(draft.values), expected)
    },
  )
  expect(changes.values).toEqual(new Set([{ x: 3 }]))
}

oracleProperty({
  id: `proxy.iteration-set-clear-readd`,
  law: {
    statement: `A draft Set iterator observes a clear and re-add made during its first visit just like a native iterator.`,
    authority: iterationAuthority,
    limits: `Two initial members; the first visit edits its member, clears the Set and re-adds that member, under each of the four iteration protocols.`,
  },
  owns: [`src/proxy.ts`],
  histories: protocols,
  label: (protocol) =>
    `Set ${protocol} observes clear and re-add after an edit just like a native iterator`,
  resolve: (protocol) => ({ protocol }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `proxy.iteration-set-clear-readd`,
      plan,
      observe,
      () => runSetClearReadd(plan.protocol),
    ),
  check: forwardAssertionJudgment,
})

type PersistedWriteHistory = { kind: `Map` | `Set`; protocol: Protocol }

async function runPersistedWrite({ kind, protocol }: PersistedWriteHistory) {
  const make = () =>
    kind === `Map` ? new Map([[`a`, { x: 1 }]]) : new Set([{ x: 1 }])
  const expected = nativeWrittenValues(make(), protocol)
  let confirm: (value: {
    id: number
    values: ReturnType<typeof make>
  }) => void = () => {}
  const collection = createCollection<{
    id: number
    values: ReturnType<typeof make>
  }>({
    getKey: (row) => row.id,
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        write({
          type: `insert`,
          value: { id: 1, values: make() },
        })
        commit()
        markReady()
        confirm = (value) => {
          begin()
          write({ type: `update`, value })
          commit()
        }
      },
    },
    // The handler confirms the update, so the stored row is its result.
    onUpdate: ({ transaction }) => {
      confirm(transaction.mutations[0].modified)
      return Promise.resolve()
    },
  })
  try {
    const tx = collection.update(1, (draft) => {
      visit(draft.values, protocol, (value) => {
        value.x = 2
      })
    })
    expectMembers(
      tx.mutations[0]!.changes.values as ReturnType<typeof make>,
      expected,
    )
    expectMembers(collection.get(1)!.values, expected)
    await tx.when(`settled`)
    expectMembers(collection.get(1)!.values, expected)
  } finally {
    await collection.cleanup()
  }
}

oracleProperty({
  id: `proxy.iteration-persisted-writes`,
  law: {
    statement: `A write through every member of a draft Map or Set under any iteration protocol matches the native written values in the change set, in the optimistic row, and after the handler persists it.`,
    authority: iterationAuthority,
    limits: `One-member Map and Set under each of the four iteration protocols; the handler confirms the modified row through sync.`,
  },
  owns: [`src/proxy.ts`],
  histories: ([`Map`, `Set`] as const).flatMap((kind) =>
    protocols.map((protocol): PersistedWriteHistory => ({ kind, protocol })),
  ),
  label: ({ kind, protocol }) =>
    `${kind} ${protocol} writes match native values before and after persistence`,
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `proxy.iteration-persisted-writes`,
      plan,
      observe,
      () => runPersistedWrite(plan.history),
    ),
  check: forwardAssertionJudgment,
})

registerReplacement({
  id: `proxy.replacement-iteration`,
  owns: [`src/proxy.ts`],
  edits: {
    map: (row) => {
      for (const item of row.map.values()) item.x++
    },
    set: (row) => row.set.forEach((item) => item.x++),
    reusedMap: (row, original) => {
      row.lookup = new Map([
        [1, original.item],
        [2, original.item],
      ])
      row.lookup.get(1)!.x++
    },
    deleteOriginal: (row, original) => {
      row.set.add(row.spare)
      row.set = new Set([...row.set].filter((item) => item === row.item))
      row.set.delete(original.item)
      row.item.x++
    },
    filteredSet: (row) => {
      row.set.add(row.spare)
      row.set = new Set([...row.set].filter((item) => item === row.item))
      const member = row.set.values().next().value!
      row.set.add(member)
      row.set.delete(member)
      row.item.x++
    },
    reusedSet: (row, original) => {
      row.set = new Set([original.item, original.spare])
      row.set.values().next().value!.x++
    },
    replacementMap: (row, original) => {
      row.lookup = new Map([[1, original.spare]])
      row.item.x++
    },
  },
})

// At a Map or Set root there is no containing property. A native edit must
// therefore report the whole value. Probe membership with the original and
// its draft handle. Map keys keep their native identity.
type RootMember = { x: number }
type NativeRoot = Map<RootMember, RootMember> | Set<RootMember>
// An empty collection must still reject a non-callable callback. Error
// site 109 keeps the full message in development and the code in a
// production build or an unbundled browser without a process global.
function invalidCallback(
  set: boolean,
  mode: 'development' | 'production' | 'browser',
) {
  const { proxy } = createChangeProxy(set ? new Set() : new Map())
  const run = proxy.forEach
  try {
    if (mode === 'browser') vi.stubGlobal('process', undefined)
    else vi.stubEnv('NODE_ENV', mode)
    Reflect.apply(run, proxy, [null])
    return 'accepted'
  } catch (error) {
    return error instanceof TypeError ? error.message : 'wrong error'
  } finally {
    if (mode === 'browser') vi.unstubAllGlobals()
    else vi.unstubAllEnvs()
  }
}
const rootOperations = [
  `read`,
  `delete`,
  `insert`,
  `clear`,
  `member`,
  `removeField`,
  `defineField`,
] as const
type RootOperation = (typeof rootOperations)[number]
type NativePlan = { x: number; op: RootOperation; set: boolean }

function members(root: NativeRoot) {
  return Array.from(root.entries(), ([key, value]) => [
    key.x,
    value.x,
    key === value,
    Object.hasOwn(value, `x`),
  ])
}
function makeRoot(set: boolean, item: RootMember): NativeRoot {
  return set ? new Set([item]) : new Map([[item, item]])
}
oracleProperty({
  id: `proxy.native-membership`,
  owns: [`src/proxy.ts`],
  work: { ratio: 1 },
  law: {
    statement: `For every Map or Set draft, reads preserve membership and the empty patch. A member edit, insertion, deletion or clear reports the native final contents and leaves the input intact.`,
    authority: `The draft iteration and isolated member contracts above and the native root change law in proxy-native-methods-oracle.property.test.ts.`,
    limits: `A one-member root, original Map keys and one operation. Invalid callbacks use empty roots and controlled build modes. No writes through Map keys.`,
  },
  histories: {
    arbitrary: fc.record({
      x: fc.integer(),
      op: fc.constantFrom(...rootOperations),
      set: fc.boolean(),
    }),
    states: [...rootOperations, `Map`, `Set`],
    constructed: rootOperations.flatMap((op) =>
      [true, false].map((set) => {
        const kind = set ? `Set` : `Map`
        return {
          name: `${kind} ${op}`,
          enters: [kind, op],
          build: (base: NativePlan) => ({ ...base, op, set }),
        }
      }),
    ),
    fixedSeeds: [2491],
    runs: 100,
  },
  // The original Map key is never edited. Its value is private, even when
  // the input used the key object for both roles.
  model: ({ op, set, x }) => {
    const original = { x }
    const value = { x }
    const root: NativeRoot = set
      ? new Set([value])
      : new Map([[original, value]])
    const fresh = { x: x + 2 }
    if (op === `insert`) {
      if (root instanceof Set) root.add(fresh)
      else root.set(fresh, value)
    }
    if (op === `delete`) root.delete(set ? value : original)
    if (op === `clear`) root.clear()
    if (op === `member`) value.x++
    if (op === `removeField`) Reflect.deleteProperty(value, `x`)
    if (op === `defineField`)
      Object.defineProperty(value, `x`, { value: x + 1 })
    const final = members(root)
    return {
      has: true,
      tag: root.toString(),
      firstKey: true,
      done: [false, false, true, true],
      errors:
        op === 'read'
          ? [
              'forEach callback must be a function',
              'TanStack DB error 109: https://tanstack.com/db/latest/docs/errors#error-109',
              'TanStack DB error 109: https://tanstack.com/db/latest/docs/errors#error-109',
            ]
          : [],
      visits: [[true, true]],
      same: true,
      missing: false,
      chained: true,
      linked: true,
      removed: op === `delete`,
      final,
      patchKind: op === `read` ? `Object` : set ? `Set` : `Map`,
      patch: op === `read` ? {} : final,
      stored: [[x, x, true, true]],
    }
  },
  driver: ({ op, set, x }, observe) => {
    try {
      const original = { x }
      const fresh = { x: x + 2 }
      const row = makeRoot(set, original)
      const { proxy, getChanges } = createChangeProxy(row)
      const values = proxy.values()
      const keys = proxy.keys()
      const first = values.next()
      const key = keys.next()
      const value = first.value!
      const done = [first.done, key.done, values.next().done, keys.next().done]
      const errors =
        op === 'read'
          ? [
              invalidCallback(set, 'development'),
              invalidCallback(set, 'production'),
              invalidCallback(set, 'browser'),
            ]
          : []
      const tag = proxy.toString()
      const firstKey = key.value === (set ? value : original)
      const visits: Array<Array<boolean>> = []
      proxy.forEach((member, _key, receiver) => {
        visits.push([member === value, receiver === proxy])
      })
      const has = proxy.has(original)
      const same =
        proxy instanceof Set ? proxy.has(value) : proxy.get(original) === value
      const missing = proxy.has(fresh)
      const chained =
        op !== `insert` ||
        (proxy instanceof Set ? proxy.add(fresh) : proxy.set(fresh, value)) ===
          proxy
      const linked =
        op !== `insert` ||
        (proxy instanceof Set ? proxy.has(fresh) : proxy.get(fresh) === value)
      const removed = op === `delete` && proxy.delete(set ? value : original)
      if (op === `clear`) proxy.clear()
      if (op === `member`) value.x++
      if (op === `removeField`) Reflect.deleteProperty(value, `x`)
      if (op === `defineField`)
        Object.defineProperty(value, `x`, { value: x + 1 })
      const patch = getChanges()
      observe(`reach`, proxy instanceof Set ? `Set` : `Map`)
      observe(`reach`, op)
      observe(`report`, {
        has,
        tag,
        firstKey,
        done,
        errors,
        visits,
        same,
        missing,
        chained,
        linked,
        removed,
        final: members(proxy),
        patchKind: patch.constructor.name,
        patch:
          patch instanceof Map || patch instanceof Set ? members(patch) : patch,
        stored: members(row),
      })
    } catch (error) {
      observe(`report`, asProductionError(error))
    }
  },
  check: (_, trace, expected) =>
    differs(`report`, `native membership`, trace.at(-1)?.value, expected) ??
    pass,
  calibrations: [
    {
      name: `retained a deleted member field as undefined`,
      law: `native membership`,
      history: { constructed: `Map removeField` },
      corrupt: (trace, { x }) =>
        trace.map((entry) =>
          entry.checkpoint === 'report'
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  patch: [[x, undefined, false, true]],
                },
              }
            : entry,
        ),
    },
    {
      name: `empty Set in place of cleared Map`,
      law: `native membership`,
      history: { constructed: `Map clear` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? {
                ...entry,
                value: { ...(entry.value as object), patchKind: `Set` },
              }
            : entry,
        ),
    },
    {
      name: `lost clear`,
      law: `native membership`,
      history: { constructed: `Map clear` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? { ...entry, value: { ...(entry.value as object), patch: {} } }
            : entry,
        ),
    },
  ],
})
