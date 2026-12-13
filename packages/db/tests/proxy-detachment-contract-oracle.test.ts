/**
 * # What crosses the draft-to-stored-row boundary by value?
 *
 * Plain objects, arrays, Maps, Sets, URLs, Dates, regular expressions, typed arrays,
 * and their cycles become detached snapshots. Later caller mutation must not
 * rewrite the stored row. Arbitrary class instances are the explicit exception:
 * they retain reference identity because their hidden state cannot be cloned
 * faithfully. Dangerous data keys remain own data properties and may not alter
 * prototypes.
 *
 * The model uses native construction, `structuredClone` where its domain
 * applies, explicit cycle-shape checks, and fresh Collection reads. Generated
 * sparse arrays and adversarial keys cover shapes that JSON equality erases.
 * Alias and back-reference tests observe both identity and stored values, so a
 * flattened or accidentally shared result cannot pass.
 * Native Set and Map iteration order is part of the detached snapshot: a
 * reorder with identical members or entries is still a draft change.
 */
import { describe, expect, vi } from 'vitest'
import fc from 'fast-check'
import { createChangeProxy, withChangeTracking } from '../src/proxy.js'
import { asProductionError } from './oracle-error-observation'
import { registerReplacement } from './proxy-replacement-oracle'
import { differs, oracleProperty, pass } from './oracle-config.js'
import {
  cycleContainer,
  cycleKinds,
  expectCycleSnapshot,
  expectDetachedBinaryClone,
  expectDetachedPayloadJson,
  expectOwnDataProperty,
  storedDataRow,
  storedRow,
} from './proxy-detachment-fixture.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import type { CycleKind, CycleRow } from './proxy-detachment-fixture.js'

function runOrdinaryFieldCopies(count: number): void {
  const row = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`field${i}`, i]),
  )
  const define = vi.spyOn(Object, `defineProperty`)
  let changes: Record<string | symbol, unknown>
  let writes: number
  try {
    changes = withChangeTracking(row, (draft) => {
      draft.field0 = 42
    })
    writes = define.mock.calls.filter(([, key]) =>
      String(key).startsWith(`field`),
    ).length
  } finally {
    define.mockRestore()
  }
  oracleAssertion('runOrdinaryFieldCopies', () =>
    expect(changes).toEqual({ field0: 42 }),
  )
  oracleAssertion('runOrdinaryFieldCopies', () => expect(row.field0).toBe(0))
  oracleAssertion('runOrdinaryFieldCopies', () => expect(writes).toBe(0))
}

type JsonDataKeyHistory = [
  `__proto__` | `constructor` | `toString` | `ordinary`,
  number,
  boolean,
]
function runJsonDataKeyHistory([key, value, nested]: JsonDataKeyHistory): void {
  const object = Object.fromEntries([[key, { value }]])
  const payload = nested ? { nested: [object] } : object
  const expected = structuredClone(payload)
  const original = { payload: { before: true } as object }
  const changes = withChangeTracking(original, (draft) => {
    draft.payload = payload
  })
  // JSON data can own a non-function "constructor" field. Do not
  // let the assertion library mistake that field for a class tag.
  oracleAssertion(`detached JSON payload`, () =>
    expectDetachedPayloadJson(changes.payload, expected),
  )
  const saved = nested
    ? (changes.payload as { nested: Array<object> }).nested[0]!
    : changes.payload!
  oracleAssertion('runJsonDataKeyHistory', () =>
    expect(Object.hasOwn(saved, key)).toBe(true),
  )
  oracleAssertion('runJsonDataKeyHistory', () =>
    expect(Object.getPrototypeOf(saved)).toBe(Object.prototype),
  )
  object[key]!.value++
  oracleAssertion(`detached JSON payload`, () =>
    expectDetachedPayloadJson(changes.payload, expected),
  )
  oracleAssertion('runJsonDataKeyHistory', () =>
    expect(original).toEqual({ payload: { before: true } }),
  )
}

type OwnPropertyHistory = { key: string; identitySchema: boolean }
const ownPropertyHistories: Array<OwnPropertyHistory> = [
  `value`,
  `__proto__`,
  `constructor`,
  `toString`,
].flatMap((key) =>
  [false, true].map((identitySchema) => ({ key, identitySchema })),
)

async function runOwnPropertyHistory({
  key,
  identitySchema,
}: OwnPropertyHistory): Promise<void> {
  // Assignment to an existing data property must not invoke an inherited
  // setter, even when extraction also includes an unrelated object edit.
  for (const sibling of [false, true]) {
    const make = () =>
      ({
        id: 1,
        sibling: { value: 0 },
        ...Object.fromEntries([[key, { value: 1 }]]),
      }) as Record<string, unknown> & { id: number }
    const run = (row: ReturnType<typeof make>) => {
      row[key] = { value: 2 }
      if (sibling) row.sibling = { value: 1 }
    }
    const changes = withChangeTracking(make(), run)
    expectOwnDataProperty(changes, key, { value: 2 })
    const collection = storedDataRow(make(), identitySchema)
    try {
      const tx = collection.update(1, run)
      await tx.when(`settled`)
      expectOwnDataProperty(collection.get(1)!, key, { value: 2 })
    } finally {
      await collection.cleanup()
    }
  }
  const actions = [`null`, `undefined`, `delete`, `readd`] as const
  for (const present of [false, true]) {
    for (const action of actions) {
      for (const sibling of [false, true]) {
        const make = () =>
          ({
            id: 1,
            read: ``,
            sibling: { value: 0 },
            ...Object.fromEntries(present ? [[key, `before`]] : []),
          }) as Record<string, unknown> & { id: number }
        const run = (row: ReturnType<typeof make>) => {
          if (action === `delete` || action === `readd`)
            Reflect.deleteProperty(row, key)
          if (action !== `delete`)
            Object.defineProperty(row, key, {
              value:
                action === `null`
                  ? null
                  : action === `readd`
                    ? `after`
                    : undefined,
              configurable: true,
              enumerable: true,
              writable: true,
            })
          row.read = Object.hasOwn(row, key) ? String(row[key]) : `absent`
          if (sibling) row.sibling = { value: 1 }
        }
        const expected = make()
        run(expected)
        const original = make()
        const changes = withChangeTracking(original, run)
        const expectedOwnKey = present || action !== `delete`
        expect(Object.hasOwn(changes, key)).toBe(expectedOwnKey)
        expect(Object.getPrototypeOf(changes)).toBe(Object.prototype)
        // Native deletion exposes inherited properties. The update API
        // instead represents that operation as an own undefined field.
        const patchValue = action === `delete` ? undefined : expected[key]
        if (expectedOwnKey) expectOwnDataProperty(changes, key, patchValue)
        expect(changes.read).toBe(expected.read)
        expect(original).toStrictEqual(make())
        const collection = storedDataRow(make(), identitySchema)
        try {
          const tx = collection.update(1, run)
          await tx.when(`settled`)
          const saved = collection.get(1)!
          expect(saved.read).toBe(expected.read)
          // Collection patches represent deletion with an own undefined.
          if (expectedOwnKey) expectOwnDataProperty(saved, key, patchValue)
          expect(Object.getPrototypeOf(saved)).toBe(Object.prototype)
        } finally {
          await collection.cleanup()
        }
      }
    }
  }
}

type CycleBackedgeHistory = { kind: CycleKind; edit: `before` | `after` }
const cycleBackedgeHistories: Array<CycleBackedgeHistory> = cycleKinds.flatMap(
  (kind) => ([`before`, `after`] as const).map((edit) => ({ kind, edit })),
)

async function runCycleBackedge({
  kind,
  edit,
}: CycleBackedgeHistory): Promise<void> {
  const original: CycleRow = { id: 1, count: 0 }
  const collection = storedRow(original)
  let settled: Promise<unknown> | undefined
  try {
    const tx = collection.update(1, (draft) => {
      if (edit === `before`) draft.count = 1
      draft.link = cycleContainer(kind, draft)
      if (edit === `after`) draft.count = 1
    })
    settled = Promise.allSettled([tx.when(`settled`)])
    expectCycleSnapshot(collection.get(1)!, kind)
    expect(original).toEqual({ id: 1, count: 0 })
    await tx.when(`settled`)
    await settled
    expectCycleSnapshot(collection.get(1)!, kind)
    expect(original).toEqual({ id: 1, count: 0 })
  } finally {
    await settled
    await collection.cleanup()
  }
}

describe(`Mutation result detachment`, () => {
  // For any number of ordinary fields, one write changes only that field and
  // defines no property descriptors: a generated law over the field count.
  oracleProperty({
    id: `proxy.ordinary-field-copies`,
    law: {
      statement: `Changing one ordinary field copies that field without changing the original row or defining descriptors for its ordinary fields.`,
      authority: `src/proxy.ts draft-to-detached-row contract stated above`,
      limits: `The existing generated count of 1 through 40 ordinary numeric fields and one field0 assignment.`,
    },
    // What this oracle owns: the gap report judges the draft-to-stored-row copy in
    // proxy.ts by this file's tests. The fixture helpers declare the checks.
    owns: [`src/proxy.ts`],
    histories: {
      arbitrary: fc.integer({ min: 1, max: 40 }),
      runs: 40,
      fixedSeeds: [20260914],
    },
    resolve: (count) => ({ count }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`ordinary field copies`, plan, observe, () =>
        runOrdinaryFieldCopies(plan.count),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `proxy.own-property-histories`,
    law: {
      statement: `Assigning, nulling, deleting or re-adding a dangerous or ordinary data key keeps it an own data property in the change record and the stored row, with the native result and an unchanged original.`,
      authority: `src/proxy.ts draft-to-stored-row value boundary contract stated above`,
      limits: `Four keys by identity or non-identity schema; each history runs the fixed native assignment and presence/action/sibling matrix through withChangeTracking and Collection.update.`,
    },
    owns: [`src/proxy.ts`],
    histories: ownPropertyHistories,
    label: ({ key, identitySchema }) =>
      `preserves native own-property histories for ${key} with schema=${identitySchema}`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `proxy.own-property-histories`,
        plan,
        observe,
        () => runOwnPropertyHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // Contract: a native container's insertion order survives the draft patch
  // and the stored-row publication, even when its members are unchanged.
  // Model: run the same reorder on a fresh native Set or Map.
  // Grammar: Set/Map × replacement/clear-and-readd of two entries.
  // Driver and checkpoint: compare the change patch after the callback and
  // the public Collection row after update() publishes and persists it.

  oracleProperty({
    id: `proxy.json-data-keys`,
    law: {
      statement: `Assigned JSON data retains its authored own keys and prototype and detaches later caller changes.`,
      authority: `src/proxy.ts draft-to-stored-row value boundary contract stated above`,
      limits: `The existing four-key, integer-value and nested-or-direct JSON grammar; native cycles and binary containers remain fixed shared-check histories.`,
    },
    owns: [`src/proxy.ts`],
    histories: {
      arbitrary: fc.tuple(
        fc.constantFrom(`__proto__`, `constructor`, `toString`, `ordinary`),
        fc.integer(),
        fc.boolean(),
      ),
      runs: 100,
      fixedSeeds: [20260914],
      fixed: [
        {
          name: `own __proto__ assignment`,
          history: [`__proto__`, 1, false] satisfies JsonDataKeyHistory,
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`JSON data key detachment`, plan, observe, () =>
        runJsonDataKeyHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  oracleProperty({
    id: `proxy.cycle-backedges`,
    law: {
      statement: `A draft backedge assigned inside Collection.update is stored as a detached cyclic snapshot before and after settlement, and the caller's original row is unchanged.`,
      authority: `src/proxy.ts draft-to-stored-row value boundary contract stated above`,
      limits: `Map, Set, array and object backedges with the scalar edit before or after the assignment; the shared cycle-shape check judges the stored row.`,
    },
    owns: [`src/proxy.ts`],
    histories: cycleBackedgeHistories,
    label: ({ kind, edit }) =>
      `detaches a ${kind} draft backedge with the scalar edit ${edit} assignment`,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`proxy.cycle-backedges`, plan, observe, () =>
        runCycleBackedge(plan.history),
      ),
    check: forwardAssertionJudgment,
  })

  // Current behavior, not a promise: a draft copies a row's own enumerable
  // string keys and every own symbol key, enumerable or not. Non-enumerable
  // string keys are not copied. The change record keeps only the written key.
})

const binaryKinds = [`buffer`, `view`, `u8`, `i64`] as const
type BinaryKind = (typeof binaryKinds)[number]

// Native binary snapshots preserve the entire backing buffer and view range,
// while detaching caller ownership. Native structuredClone is a second,
// independent formulation for this bounded standard-native value domain.
// Custom typed-array subclasses retain their separately tested construction
// semantics; shared, resizable and detached buffers are outside this matrix.
function runBinaryDetachment(kind: BinaryKind): void {
  const bytes = Uint8Array.from({ length: 24 }, (_, index) => index)
  const value =
    kind === `buffer`
      ? bytes.buffer
      : kind === `view`
        ? new DataView(bytes.buffer, 3, 7)
        : kind === `u8`
          ? new Uint8Array(bytes.buffer, 3, 7)
          : new BigInt64Array(bytes.buffer, 8, 1)
  const expected = structuredClone(value)
  const changes = withChangeTracking({ value: null as unknown }, (draft) => {
    draft.value = value
  })
  bytes.fill(99)
  const actual = changes.value as typeof value
  expect(actual).not.toBe(value)
  expectDetachedBinaryClone(actual, expected)
}

oracleProperty({
  id: `proxy.binary-detachment`,
  law: {
    statement: `An assigned ArrayBuffer, DataView or typed array is detached from caller ownership with its entire backing buffer and view range preserved.`,
    authority: `src/proxy.ts draft-to-stored-row value boundary contract stated above; native structuredClone is the independent formulation`,
    limits: `ArrayBuffer, DataView, Uint8Array and BigInt64Array over one 24-byte local buffer; subclasses and shared, resizable or detached buffers are outside this matrix.`,
  },
  owns: [`src/proxy.ts`],
  histories: binaryKinds,
  label: (kind) =>
    `detaches assigned ${kind} without losing buffer bytes or view range`,
  resolve: (kind) => ({ kind }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`proxy.binary-detachment`, plan, observe, () =>
      runBinaryDetachment(plan.kind),
    ),
  check: forwardAssertionJudgment,
})

// Construction compatibility has two independent axes: built-in versus
// length-sensitive subclass, and local versus foreign/shared backing storage.
// Each was accepted before native range preservation. A scalar edit must still
// work, and a newly assigned view must detach without changing its elements.

// Buffer and view are two references to one authored backing store. Copying
// must preserve that graph regardless of property traversal order or realm.
// Shared-memory concurrency is excluded: the caller mutates only after capture.

// Slice 5 of #2491 targets writing a whole field without walking the old
// payload. Different lengths settle draft equality before any element.
// Count enumerations of each discarded block and of an untouched sibling.
// A draft read here is scalar. Reading a nested value can require a snapshot.
oracleProperty({
  id: `proxy.replacement-work`,
  work: { ratio: 1 },
  law: {
    statement: `For every nonempty block array replaced by an empty one, a scalar edit and the replacement leave the input intact and enumerate no old blocks.`,
    authority: `TanStack/db#2491 slice 5 and the draft detachment contract above.`,
    limits: `Plain data roots with 1–64 blocks, a sibling, and no nested reads. This measures traversal, not time.`,
  },
  owns: [`src/proxy.ts`],
  histories: {
    arbitrary: fc.record({
      length: fc.integer({ min: 1, max: 64 }),
      tick: fc.integer(),
    }),
    runs: 100,
    fixedSeeds: [2491],
    states: [`replace without reading`],
    constructed: [
      {
        name: `one discarded block`,
        enters: [`replace without reading`],
        build: (base) => ({ ...base, length: 1 }),
      },
    ],
    fixed: [{ name: `discard one block`, history: { length: 1, tick: 0 } }],
  },
  model: ({ length, tick }) => ({
    optional: null,
    scans: 0,
    length,
    tick,
    patch: { blocks: [], tick: tick + 1 },
  }),
  driver: ({ length, tick }, observe) => {
    let scans = 0
    // Reading the length can settle equality. Index access, enumeration
    // and reading a block's payload all visit the discarded data.
    function watch<T extends object>(value: T) {
      return new Proxy(value, {
        get(target, key, receiver) {
          if (
            key === `tick` ||
            (Array.isArray(target) &&
              typeof key === `string` &&
              /^\d+$/.test(key))
          )
            scans++
          return Reflect.get(target, key, receiver)
        },
        ownKeys(target) {
          scans++
          return Reflect.ownKeys(target)
        },
      })
    }
    const row = {
      blocks: watch(Array.from({ length }, () => watch({ tick }))),
      sibling: watch({ tick }),
      optional: null,
      tick,
    }
    let optional: unknown
    const patch = withChangeTracking(row, (draft) => {
      draft.blocks = []
      optional = draft.optional
      draft.tick++
      observe(`reach`, `replace without reading`)
    })
    observe(`detached`, {
      optional,
      scans,
      length: row.blocks.length,
      tick: row.tick,
      patch,
    })
  },
  check: (_, trace, expected) =>
    differs(`detached`, `replacement work`, trace.at(-1)?.value, expected) ??
    pass,
  calibrations: [
    {
      name: `walk discarded blocks`,
      law: `replacement work`,
      history: { constructed: `one discarded block` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `detached`
            ? { ...entry, value: { ...(entry.value as object), scans: 1 } }
            : entry,
        ),
    },
  ],
})

registerReplacement({
  id: `proxy.replacement-detachment`,
  owns: [`src/proxy.ts`],
  edits: {
    alias: (row) => row.alias.x++,
    descriptor: (row) => {
      Object.getOwnPropertyDescriptor(row, `item`)!.value.x++
    },
    // A configurable, read-only field can return a draft. Reading it must
    // not attempt to assign the field, even when its child is then edited.
    readOnly: (row) => {
      Object.defineProperty(row, `item`, { writable: false })
      row.item.x++
    },
    fixed: (row) => {
      Object.defineProperty(row, `item`, {
        configurable: false,
        writable: false,
      })
      row.item.x++
    },
    accessor: (row) => {
      Object.defineProperty(row, `alias`, {
        get() {
          return this.item
        },
      })
      row.alias.x++
    },
    // The assignment must call the setter and return success to strict
    // callers. Its write goes through the same member as the getter.
    setter: (row) => {
      Object.defineProperty(row, `alias`, {
        get() {
          return this.item
        },
        set(value: { x: number }) {
          this.item.x = value.x
        },
      })
      row.alias = { x: row.tick + 1 }
    },
    inherited: (row) => {
      const raw = row.valueOf() as typeof row
      raw.item.x++
    },
    cycle: (row) => row.self.item.x++,
  },
})

// A replacement built with array spread still contains stored objects.
// Editing a reused block must change the patch without writing through to
// the input. A hidden symbol forces the full key-copy contract. At an array
// root getChanges returns the whole array even for a single index write.
const roots = [`plain`, `symbol`, `array`] as const
oracleProperty({
  id: `proxy.reused-block`,
  work: { ratio: 1 },
  law: {
    statement: `For every array replacement retaining an old block, editing the block through the draft changes the draft and patch alone.`,
    authority: `The input isolation, alias and array-root change laws of createChangeProxy and proxy-oracle.test.ts.`,
    limits: `An indexed replacement at a plain, hidden-symbol or array root. One reused block and one fresh block.`,
  },
  owns: [`src/proxy.ts`],
  histories: {
    arbitrary: fc.record({ root: fc.constantFrom(...roots), x: fc.integer() }),
    states: roots,
    constructed: roots.map((root) => ({
      name: root,
      enters: [root],
      build: (base: { root: (typeof roots)[number]; x: number }) => ({
        ...base,
        root,
      }),
    })),
    fixed: [
      {
        name: `spread stored block`,
        history: { root: `plain` as const, x: 0 },
      },
    ],
    fixedSeeds: [2491],
    runs: 100,
  },
  // Replacing [x] by [x, x+2] and incrementing its first element yields
  // [x+1, x+2]. The sibling survives in the report only for an array root.
  // Writing the original field back must clear the patch on every root.
  model: ({ root, x }) => ({
    stored: x,
    same: true,
    draft: x + 1,
    patch: x + 1,
    added: x + 2,
    whole: root === `array`,
    sibling: root === `array` ? x : undefined,
    hidden: root === `symbol` ? x : undefined,
    reverted: [],
  }),
  driver: ({ root, x }, observe) => {
    try {
      const blocks = [{ x }]
      const row =
        root === `array` ? [blocks, [{ x }]] : { 0: blocks, 1: [{ x }] }
      const hidden = Symbol()
      if (root === `symbol`) Object.defineProperty(row, hidden, { value: x })
      const { proxy, getChanges } = createChangeProxy(row)
      proxy[0] = [...blocks, { x: x + 2 }]
      const retained = proxy[0][0]!
      retained.x++
      const changes = getChanges()
      observe(`reach`, root)
      const edited = {
        stored: blocks[0]!.x,
        same: retained === proxy[0][0],
        draft: proxy[0][0]!.x,
        patch: changes[0][0].x,
        added: changes[0][1].x,
        whole: Array.isArray(changes),
        sibling: changes[1]?.[0].x,
        hidden: Reflect.get(proxy, hidden),
      }
      proxy[0] = blocks
      observe(`report`, { ...edited, reverted: Object.keys(getChanges()) })
    } catch (error) {
      observe(`report`, asProductionError(error))
    }
  },
  check: (_, trace, expected) =>
    differs(`report`, `reused block`, trace.at(-1)?.value, expected) ?? pass,
  calibrations: [
    {
      name: `edit reaches stored block`,
      law: `reused block`,
      history: { constructed: `plain` },
      corrupt: (trace, { x }) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? { ...entry, value: { ...(entry.value as object), stored: x + 1 } }
            : entry,
        ),
    },
  ],
})

// Reading a buffer gives the draft a private copy. The different identity
// alone must not put that field in a scalar patch. A failed deletion of a
// sealed key and a successful deletion of an absent key both leave it alone.
const deletions = [`sealed`, `absent`] as const
oracleProperty({
  id: `proxy.scalar-after-read`,
  law: {
    statement: `For every scalar replacement after a buffer read, only the scalar changes. Deleting a sealed or absent key has the native result.`,
    authority: `The input isolation and own-field laws above and the revert owner's prohibition on reporting unwritten fields.`,
    limits: `A scalar, a one-byte ArrayBuffer and a sealed or absent deletion target on a plain row.`,
  },
  owns: [`src/proxy.ts`],
  histories: {
    arbitrary: fc.record({
      key: fc.constantFrom(...deletions),
      x: fc.integer(),
    }),
    states: deletions,
    constructed: deletions.map((key) => ({
      name: key,
      enters: [key],
      build: (base: { key: (typeof deletions)[number]; x: number }) => ({
        ...base,
        key,
      }),
    })),
    runs: 100,
    fixedSeeds: [2491],
  },
  // Reading and deleting leave every stored value intact. Only x advances.
  model: ({ key, x }) => ({
    deleted: key === `absent`,
    bytes: 1,
    stored: x,
    keys: [`x`],
    value: x + 1,
  }),
  driver: ({ key, x }, observe) => {
    try {
      const row = { x, buffer: new ArrayBuffer(1), sealed: x }
      const { proxy, getChanges } = createChangeProxy(row)
      const bytes = proxy.buffer.byteLength
      Object.seal(proxy)
      const deleted = Reflect.deleteProperty(proxy, key)
      proxy.x++
      const patch = getChanges()
      observe(`reach`, key)
      observe(`report`, {
        deleted,
        bytes,
        stored: row.x,
        keys: Object.keys(patch),
        value: patch.x,
      })
    } catch (error) {
      observe(`report`, asProductionError(error))
    }
  },
  check: (_, trace, expected) =>
    differs(`report`, `scalar patch`, trace.at(-1)?.value, expected) ?? pass,
  calibrations: [
    {
      name: `copy reported as a write`,
      law: `scalar patch`,
      history: { constructed: `sealed` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? {
                ...entry,
                value: { ...(entry.value as object), keys: [`x`, `buffer`] },
              }
            : entry,
        ),
    },
  ],
})

// An assigned container can mix stored references with caller-owned data.
// Reusing a member means editing the private graph through another path.
// A read must leave the caller's slots alone, even when the callback aborts.
const memberKey = Symbol(`member`)
type Member = { x: number }
type LinkedMember = { item: Member; loop?: { back: LinkedMember } }
class MemberBox {
  constructor(readonly item: Member) {}
}
type MemberRow = {
  entries: Map<number, { member: Member }>
  members: Set<{ member: Member }>
  wrapper?: { label: string; member: Member }
  box?: MemberBox
  group?: { item: Member; fresh: { child: Member } }
  item: Member
  list: Array<Member>
  holder?: Record<PropertyKey, Member>
  linked?: LinkedMember
  urls: Array<URL>
  dates: Array<Date>
  patterns: Array<RegExp>
}

// The second argument identifies the source of the reused reference. Native
// actions use the member of a private row. The draft receives the stored one.
// Moving two equal objects must move their identities. An edit after the
// move distinguishes a real swap from two skipped equal assignments.
function moveEqual(row: MemberRow, method: 'reverse' | 'shift' | 'copyWithin') {
  row.list.push({ x: row.item.x })
  const saved = row.list[1]
  if (method === 'copyWithin') row.list.copyWithin(0, 1)
  else row.list[method]()
  row.list[0]!.x++
  return [row.list[0] === saved, row.item.x]
}

// A membership query cannot freeze the contents of a future insertion.
function queryBeforeAdd(
  row: MemberRow,
  source: MemberRow,
  method: 'has' | 'delete',
) {
  const holder = { member: source.item }
  const found = row.members[method](holder)
  holder.member = { x: source.item.x + 1 }
  row.members.add(holder)
  return [found, row.members.values().next().value!.member.x]
}

const memberEdits = {
  reverseEqual: (row) => moveEqual(row, 'reverse'),
  shiftEqual: (row) => moveEqual(row, 'shift'),
  copyEqual: (row) => moveEqual(row, 'copyWithin'),
  hasBeforeAdd: (row, source) => queryBeforeAdd(row, source, 'has'),
  deleteBeforeAdd: (row, source) => queryBeforeAdd(row, source, 'delete'),
  move(row, source) {
    const saved = row.list[0]
    row.list.unshift(source.item)
    row.list[1]!.x++
    return saved === row.list[1]
  },
  push(row, source) {
    row.list.push(source.item)
    row.list[1]!.x++
  },
  splice(row, source) {
    row.list.splice(0, 1, source.item)
    row.list[0]!.x++
  },
  map(row, source) {
    row.entries.set(1, { member: source.item })
    row.entries.get(1)!.member.x++
  },
  set(row, source) {
    const member = { member: source.item }
    row.members.add(member)
    row.members.values().next().value!.member.x++
    return row.members.has(member)
  },
  caller(row, source) {
    const wrapper = { label: 'a', member: source.item }
    row.wrapper = wrapper
    void row.wrapper.member
    wrapper.label = 'b'
    const observed = row.wrapper.label
    row.wrapper.label = 'c'
    return [observed, wrapper.label]
  },
  loop(row, source) {
    const linked: LinkedMember = { item: source.item }
    linked.loop = { back: linked }
    row.linked = linked
    row.linked.loop!.back.item.x++
  },
  defined(row, source) {
    Object.defineProperty(row, `holder`, {
      value: { entry: source.item },
      enumerable: true,
      configurable: true,
    })
    row.holder!.entry!.x++
  },
  getter(row, source) {
    let reads = 0
    row.holder = {
      get entry() {
        reads++
        return source.item
      },
    }
    row.holder.entry!.x++
    return reads
  },
  box(row, source) {
    const box = new MemberBox(source.item)
    row.box = box
    return row.box instanceof MemberBox
  },
  subtree(row, source) {
    const fresh = { child: { x: 1 } }
    row.group = { item: source.item, fresh }
    row.group.fresh.child = { x: 2 }
    return fresh.child.x
  },
  mixed(row, source) {
    const item = { x: 3 }
    row.list = [source.item, item]
    row.list[1]!.x++
    return item.x
  },
  duplicate(row, source) {
    const list = [source.item, source.item]
    row.list = list
    row.list[0]!.x++
    return [list[0] === source.item, list[1] === source.item]
  },
  readBoth(row, source) {
    const list = [source.item, source.item]
    row.list = list
    row.list[0]!.x++
    void row.list[1]
    return [list[0] === source.item, list[1] === source.item]
  },
  descriptor(row, source) {
    row.list = [...source.list, { x: 2 }]
    Object.getOwnPropertyDescriptor(row.list, 0)!.value.x++
  },
  freeze(row, source) {
    row.list = [...source.list, { x: 2 }]
    Object.freeze(row.list)
    row.list[0]!.x++
  },
  readOnly(row, source) {
    row.list = [...source.list, { x: 2 }]
    Object.defineProperty(row.list, 0, { writable: false })
    row.list[0]!.x++
  },
  shift(row, source) {
    row.list = [...source.list, { x: 2 }]
    row.list.shift()!.x++
  },
  symbol(row, source) {
    row.holder = { [memberKey]: source.item }
    row.holder[memberKey]!.x++
  },
  collision(row, source) {
    row.holder = { [memberKey]: source.item, [String(memberKey)]: { x: -2 } }
    row.holder[memberKey]!.x++
  },
  field(row, source) {
    row.holder = Object.defineProperty({}, `entry`, {
      value: source.item,
      enumerable: true,
      configurable: true,
      writable: false,
    })
    return row.holder.entry!.x
  },
  read(row, source) {
    const array = [...source.list, { x: 2 }]
    row.list = array
    return [row.list[0]!.x, array[0] === source.item]
  },
  locked(row, source) {
    const array = [...source.list, { x: 2 }]
    Object.defineProperty(array, 0, { writable: false })
    row.list = array
    return [row.list[0]!.x, array[0] === source.item]
  },
  fresh(row) {
    const item = { x: 1 }
    row.list = [item, { x: 2 }]
    row.list[0]!.x++
    return item.x
  },
  url(row, source) {
    const url = source.urls[0]!
    row.urls = [url, url, new URL(`https://example.com/new`)]
  },
  date(row, source) {
    row.dates = [...source.dates, new Date(10)]
    row.dates[0]!.setTime(source.dates[0]!.getTime() + 42)
  },
  regexp(row, source) {
    row.patterns = [...source.patterns, /b/g]
    row.patterns[0]!.lastIndex++
  },
} satisfies Record<string, (row: MemberRow, source: MemberRow) => unknown>

function memberRow(x: number): MemberRow {
  const item = { x }
  return {
    item,
    list: [item],
    entries: new Map(),
    members: new Set(),
    urls: [new URL(`https://example.com/${x}`)],
    dates: [new Date(x)],
    patterns: [/a/g],
  }
}

// Values alone cannot tell whether two repeated members stayed aliases.
// Record both the key kind and spelling, since String(symbol) can be a key.
function memberValues(row: MemberRow) {
  const holder = row.holder
  return {
    item: row.item.x,
    wrapper: row.wrapper && [row.wrapper.label, row.wrapper.member.x],
    entries: Array.from(row.entries.values(), (v) => v.member.x),
    members: Array.from(row.members, (v) => v.member.x),
    box: row.box && [row.box instanceof MemberBox, row.box.item.x],
    group: row.group?.fresh.child.x,
    linked: row.linked && [
      row.linked.item.x,
      row.linked.loop!.back === row.linked,
    ],
    list: row.list.map((v) => [v.x, v === row.list[0]]),
    holder:
      holder &&
      Reflect.ownKeys(holder).map((key) => [
        typeof key,
        String(key),
        holder[key]!.x,
        holder[key] === holder[memberKey],
      ]),
    urls: row.urls.map((url: URL | undefined) => [
      url?.href,
      url === row.urls[0],
    ]),
    dates: row.dates.map(Number),
    patterns: row.patterns.map((v) => [v.source, v.lastIndex]),
  }
}
type MemberEdit = keyof typeof memberEdits
const memberPaths = Object.keys(memberEdits) as Array<MemberEdit>
type MemberPlan = { x: number; path: MemberEdit; abort: boolean; warm: boolean }

oracleProperty({
  id: `proxy.reused-member`,
  owns: [`src/proxy.ts`],
  work: { ratio: 1 },
  law: {
    statement: `For every replacement that retains stored members, draft edits agree with a private native row. Reads preserve caller slots, fresh members stay shared during the callback, and the stored input survives return and throw.`,
    authority: `docs/guides/mutations.md, Update, and the alias, key and detachment laws above.`,
    limits: `One reused member in an array or record, including nested symbol keys, URL, Date and RegExp. Insertion into existing containers uses one shared member. Map and Set iteration use the shared replacement grammar.`,
  },
  histories: {
    arbitrary: fc.record({
      x: fc.integer(),
      path: fc.constantFrom(...memberPaths),
      abort: fc.boolean(),
      warm: fc.boolean(),
    }),
    states: [...memberPaths, `abort`, `return`],
    constructed: memberPaths.flatMap((path) =>
      [false, true].map((abort) => {
        const end = abort ? `abort` : `return`
        return {
          name: `${path} ${end}`,
          enters: [path, end],
          build: (base: MemberPlan) => ({ ...base, path, abort }),
        }
      }),
    ),
    fixed: memberPaths.flatMap((path) =>
      [false, true].map((abort) => ({
        name: `${path} abort=${abort}`,
        history: { path, x: 0, abort, warm: false },
      })),
    ),
    fixedSeeds: [2491],
    runs: 100,
  },
  model: ({ path, x, abort }) => {
    const row = memberRow(x)
    const read = memberEdits[path](row, row)
    return {
      read,
      patch: abort ? undefined : memberValues(row),
      stored: memberValues(memberRow(x)),
    }
  },
  driver: ({ path, x, abort, warm }, observe) => {
    const original = memberRow(x)
    const stop = new Error(`discard`)
    let read: unknown
    let patch
    try {
      const changes = withChangeTracking(original, (draft) => {
        if (warm) void draft.item
        read = memberEdits[path](draft, original)
        observe(`reach`, path)
        if (abort) throw stop
      })
      patch = memberValues({ ...original, ...changes })
      observe(`reach`, `return`)
    } catch (error) {
      if (error !== stop) {
        observe(`discard`, asProductionError(error))
        return
      }
      observe(`reach`, `abort`)
    }
    observe(`discard`, { read, patch, stored: memberValues(original) })
  },
  check: (_, trace, expected) =>
    differs(`discard`, `reused member`, trace.at(-1)?.value, expected) ?? pass,
  calibrations: [
    {
      name: `stale second reference`,
      law: `reused member`,
      history: { constructed: `duplicate return` },
      corrupt: (trace, { x }) =>
        trace.map((entry) =>
          entry.checkpoint === `discard`
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  patch: {
                    ...memberValues(memberRow(x + 1)),
                    list: [
                      [x + 1, true],
                      [x, false],
                    ],
                  },
                },
              }
            : entry,
        ),
    },
  ],
})

// The first nested read must not expose a stored member, even if a getter
// interrupts the copy. A fixed data property cannot replace a raw stored
// member with its private copy. Reject that definition before installing it.
// Fresh values and draft handles can keep their exact identity.
const firstReads = [
  `failure`,
  `lateStored`,
  `lateMixed`,
  `lateNested`,
  `failureAssign`,
  `failureMap`,
  `failureSet`,
  `existingWritable`,
  `existingConfigurable`,
  `existingBoth`,
  `lateDescriptor`,
  `lateMap`,
  `lateSet`,
  `symbolGetter`,
  `hiddenGetter`,
  `nestedGetter`,
  `combinedGetter`,
  `nestedEdit`,
  `symbolRead`,
  `fixedStored`,
  `fixedFresh`,
  `fixedImplicit`,
  `fixedHandle`,
  `getter`,
  `writeGetter`,
  `shared`,
  `bufferRead`,
  `bufferWrite`,
  `bufferRevert`,
  `viewWrite`,
] as const
type FirstRead = { path: (typeof firstReads)[number]; x: number }

oracleProperty({
  id: `proxy.first-read`,
  owns: [`src/proxy.ts`],
  law: {
    statement: `For every first access, the input stays intact. Reads take one source snapshot and report no change. A changed view preserves its shared bytes. A failed copy cannot complete or expose a stored member.`,
    authority: `The Update contract in docs/guides/mutations.md, the native descriptor and read laws in proxy-oracle.test.ts, and the maintainer decision to reject unsafe access.`,
    limits: `One synchronous callback or direct draft. The work check bounds leaf reads on a shared binary graph of depth 5 to 10.`,
  },
  histories: {
    arbitrary: fc.record({
      path: fc.constantFrom(...firstReads),
      x: fc.integer({ min: 0, max: 254 }),
    }),
    states: firstReads,
    fixed: firstReads.map((path) => ({ name: path, history: { path, x: 1 } })),
    constructed: firstReads.map((path) => ({
      name: path,
      enters: [path],
      build: (base: FirstRead) => ({ ...base, path }),
    })),
    fixedSeeds: [2491],
    runs: 100,
  },
  model: ({ path, x }) => {
    if (path.startsWith(`late`)) return [true, x]
    if (path === `combinedGetter`) return [2, {}]
    if (path === `symbolRead`) return [1, {}]
    if (path === `nestedEdit`) return [1, { row: { value: x + 1 } }]
    if (path.endsWith(`Getter`) && path !== `writeGetter`) return [1, {}]
    if (path.startsWith(`failure`)) return [true, true, true, x]
    if (path.startsWith(`existing`))
      return [
        path !== `existingWritable`,
        path !== `existingConfigurable`,
        x + 1,
        x,
      ]
    if (path === `getter` || path === `writeGetter`)
      return [1, path === `getter` ? {} : { value: x + 1 }]
    if (path === `shared`) return [1, {}]
    if (path.startsWith(`fixed`)) {
      const accepted = path !== `fixedStored`
      return [accepted, accepted, accepted, x]
    }
    const changed = path === `bufferWrite` || path === `viewWrite`
    const byte = changed ? x + 1 : x
    return [changed, changed, true, byte, byte, x]
  },
  driver: ({ path, x }, observe) => {
    try {
      if (path.startsWith(`late`)) {
        // The caller can still edit a fresh wrapper after its first use.
        // The draft must refuse a newly introduced stored reference.
        const item = { x }
        const holder = {
          other: path === `lateMixed` || path === `lateNested` ? item : { x },
          fresh: { slot: { x } },
          slot: { x },
        }
        const map = new Map<number, Member>()
        const set = new Set<Member>()
        const row: {
          item: Member
          holder?: typeof holder
          map?: typeof map
          set?: typeof set
        } = { item }
        const { proxy } = createChangeProxy(row)
        proxy.holder = holder
        proxy.map = map
        proxy.set = set
        void proxy.holder.other
        let rejected = false
        try {
          if (path === `lateNested`) {
            holder.fresh.slot = item
            proxy.holder.fresh.slot.x++
          } else if (path === `lateMap`) {
            map.set(0, item)
            proxy.map.get(0)!.x++
          } else if (path === `lateSet`) {
            set.add(item)
            proxy.set.values().next().value!.x++
          } else {
            holder.slot = item
            const slot: Member =
              path === `lateDescriptor`
                ? Object.getOwnPropertyDescriptor(proxy.holder, `slot`)!.value
                : proxy.holder.slot
            slot.x++
          }
        } catch (error) {
          rejected = error instanceof TypeError
        }
        observe(`report`, [rejected, item.x])
      } else if (path.startsWith(`existing`)) {
        // Omitted flags retain the existing attributes. Either one allows
        // a private value to replace a stored one without fixing identity.
        const row: { item: Member; slot?: Member } = { item: { x } }
        const { proxy } = createChangeProxy(row)
        Object.defineProperty(proxy, 'slot', {
          value: { x: x - 1 },
          configurable: path !== 'existingWritable',
          writable: path !== 'existingConfigurable',
        })
        Object.defineProperty(proxy, 'slot', { value: row.item })
        const field = Object.getOwnPropertyDescriptor(proxy, 'slot')!
        proxy.slot!.x++
        observe('report', [
          field.configurable,
          field.writable,
          proxy.item.x,
          row.item.x,
        ])
      } else if (path.startsWith(`failure`)) {
        const fault = new Error(`snapshot`)
        let fails = true
        const holder = {
          ok: x,
          get value() {
            if (fails) throw fault
            return x + 1
          },
        }
        const row = {
          bad: path === `failure` ? holder : undefined,
          safe: { x },
          map: new Map<number, typeof holder>(),
          set: new Set<typeof holder>(),
        }
        let caught = false
        let rejected = false
        let stopped = false
        try {
          withChangeTracking(row, (draft) => {
            // Try the same insertion again after the getter recovers.
            // No read or retry may expose the incomplete first copy.
            if (path !== `failure`) void draft.safe
            const attempt = () => {
              if (path === `failure`) void draft.bad
              else if (path === `failureMap`) draft.map.set(1, holder)
              else if (path === `failureSet`) draft.set.add(holder)
              else draft.bad = holder
            }
            try {
              attempt()
            } catch (error) {
              caught = error === fault
            }
            fails = false
            try {
              if (path === `failure`) draft.safe.x++
              else attempt()
            } catch (error) {
              rejected = error === fault
            }
          })
        } catch (error) {
          stopped = error === fault
        }
        observe(`report`, [caught, rejected, stopped, row.safe.x])
      } else if (
        path === `symbolRead` ||
        path === `combinedGetter` ||
        path === `nestedEdit`
      ) {
        let reads = 0
        const key = Symbol()
        const row = {
          get value() {
            return x + reads++
          },
        }
        const patch =
          path === `symbolRead`
            ? withChangeTracking(
                {
                  get [key]() {
                    return x + reads++
                  },
                },
                (draft) => {
                  void draft[key]
                },
              )
            : path === `nestedEdit`
              ? withChangeTracking<{ row: { value: number } }>(
                  { row },
                  (draft) => {
                    draft.row.value++
                  },
                )
              : withChangeTracking(
                  {
                    row,
                    get sibling() {
                      return x + reads++
                    },
                  },
                  (draft) => {
                    void draft.row.value
                  },
                )
        observe(`report`, [reads, patch])
      } else if (path === `getter` || path.endsWith(`Getter`)) {
        let reads = 0
        const row = {
          get value() {
            return x + reads++
          },
        }
        if (path === `symbolGetter`)
          Object.defineProperty(row, Symbol(), { value: x })
        if (path === `hiddenGetter`)
          Object.defineProperty(row, `hidden`, { value: x })
        const patch =
          path === `nestedGetter`
            ? withChangeTracking({ row }, (draft) => {
                void draft.row.value
              })
            : withChangeTracking<{ value: number; hidden?: number }>(
                row,
                (draft) => {
                  if (path === `writeGetter`) draft.value = x + 1
                  if (path === `hiddenGetter`) draft.hidden = x
                },
              )
        observe(`report`, [reads, patch])
      } else if (path === `shared`) {
        // A repeated edge doubles the number of paths but adds only one node.
        let reads = 0
        let node: object = {
          get x() {
            reads++
            return x
          },
        }
        const depth = 5 + (x % 6)
        for (let level = 0; level < depth; level++)
          node = { left: node, right: node }
        const { proxy, getChanges } = createChangeProxy({ node })
        void proxy.node
        const patch = getChanges()
        observe(`report`, [reads, patch])
      } else if (path.startsWith(`fixed`)) {
        const row: { item: Member; slot?: Member } = { item: { x } }
        const { proxy } = createChangeProxy(row)
        const value =
          path === `fixedStored`
            ? row.item
            : path === `fixedHandle`
              ? proxy.item
              : { x }
        let accepted = false
        try {
          // A fresh object keeps its identity even when both flags take
          // the native defaults on a brand-new property.
          Object.defineProperty(
            proxy,
            `slot`,
            path === `fixedImplicit`
              ? { value }
              : {
                  value,
                  enumerable: true,
                  writable: false,
                  configurable: false,
                },
          )
          accepted = true
        } catch (error) {
          if (!(error instanceof TypeError)) throw error
        }
        observe(`report`, [
          accepted,
          Object.hasOwn(proxy, `slot`),
          proxy.slot === value,
          row.item.x,
        ])
      } else {
        const bytes = Uint8Array.of(x)
        const buffer =
          path === `viewWrite` ? new DataView(bytes.buffer) : bytes.buffer
        const row = { buffer, view: bytes }
        const patch = withChangeTracking(row, (draft) => {
          void draft.view[0]
          if (path !== `bufferRead`) draft.view[0] = x + 1
          if (path === `bufferRevert`) draft.view[0] = x
        })
        const next = { ...row, ...patch }
        const backing =
          next.buffer instanceof DataView ? next.buffer.buffer : next.buffer
        observe(`report`, [
          Object.hasOwn(patch, `buffer`),
          Object.hasOwn(patch, `view`),
          next.view.buffer === backing,
          new Uint8Array(backing)[0],
          next.view[0],
          bytes[0],
        ])
      }
      observe(`reach`, path)
    } catch (error) {
      observe(`report`, asProductionError(error))
    }
  },
  check: (_, trace, expected) =>
    differs(`report`, `first access`, trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: `read the shared getter twice`,
      law: `first access`,
      history: { constructed: `shared` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'report' ? { ...entry, value: [2, {}] } : entry,
        ),
    },
    {
      name: `installed a rejected property`,
      law: `first access`,
      history: { constructed: `fixedStored` },
      corrupt: (trace, { x }) =>
        trace.map((entry) =>
          entry.checkpoint === `report`
            ? { ...entry, value: [false, true, false, x] }
            : entry,
        ),
    },
  ],
})
