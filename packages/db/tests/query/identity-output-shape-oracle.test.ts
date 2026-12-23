/**
 * This oracle owns the promise that query identity follows compiled output,
 * checked on the output bags that compiled queries and live-query Collections
 * publish. It owns `getQueryIdentity`, `getLoadSubsetDemandKey`,
 * `queriesMatchForCaching`, `getEqualityValueIdentity`, `compileQuery`,
 * `compileExpression`, `processSelect`, `createCollection` and
 * `createLiveQueryCollection`.
 *
 * ```ts
 * getQueryIdentity(a) === getQueryIdentity(b)          // → only when both compile to the same output bag, lexical keys and multiplicity included
 * createLiveQueryCollection({ query: (q) => q.from(...).select(...) }) // → each selected field is own enumerable data; no inherited setter runs
 * eq(left, right)                                      // → D2 keys, operand identity and the predicate agree with the declared equality of the values
 * q.innerJoin({ right }, (r) => and(eq(...), eq(...))) // → every equality kept; a changed operand changes the output and the identity
 * ```
 *
 * Query identity may erase syntax only when compiled output stays observable-
 * equivalent.
 *
 * The model builds pairs of query IRs across explicit projection, nested query,
 * implicit join/union, and empty grouping forms. Fresh D2 graphs materialize
 * both queries over the same finite source rows. Equal identity is permitted
 * only when complete output bags—including lexical keys and multiplicity—match;
 * output-sensitive aliases remain part of identity.
 *
 * For an explicit join, an IR.Select field may hold a ConditionalSelect.
 * Copying its public fields preserves its branches. Both the instance and
 * the copy must publish the selected value after each graph run. Only the
 * conditional node is copied. User records and literal values stay data.
 * A separate live projection below checks inherited names on public rows.
 *
 * Result mutants remove peers, collapse identity, corrupt aliases or weights,
 * and require the checker to fail. This calibrates the implication that matters:
 * equal QueryIdentity implies equal compiled results, not merely equal hashes.
 *
 * Equality-value identity (D2 keyed state) and equality-operand identity
 * (query IR) must partition supported values alike. The value-pair grammar
 * declares expected equality independently, then checks both identity paths
 * at key construction. Hand-written pairs and their public group rows are
 * ordinary tests in identity-output-shape.test.ts. This law does not claim
 * that SQL NULL matches a row.
 */
import { isDeepStrictEqual } from 'node:util'
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { Temporal } from 'temporal-polyfill'
import fc from 'fast-check'
import { describe, expect } from 'vitest'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import { createCollection } from '../../src/collection/index.js'
import { compileQuery } from '../../src/query/compiler/index.js'
import {
  Query,
  and,
  createLiveQueryCollection,
  eq,
} from '../../src/query/index.js'
import { queriesMatchForCaching } from '../../src/query/compiler/query-equivalence.js'
import { getQueryIdentity } from '../../src/query/ir-stable-identity.js'
import {
  CollectionRef,
  ConditionalSelect,
  Func,
  PropRef,
  QueryRef,
  UnionFrom,
  Value,
} from '../../src/query/ir.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { differs, oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { asProductionError } from '../oracle-error-observation.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { observeEqualityPartition } from './identity-output-shape-support.js'
import type { EqualityPair } from './identity-output-shape-support.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { CollectionImpl } from '../../src/collection/index.js'
import type { QueryIR } from '../../src/query/ir.js'

type User = { id: number; label: string }
type Post = { id: number; userId: number; title: string }
type Row = User | Post
const conditions = ['explicit-match', 'explicit-default'] as const
type Form =
  | (typeof conditions)[number]
  | 'explicit-join'
  | 'explicit-nested'
  | 'implicit-join'
  | 'implicit-union'
  | 'empty-group'
type ResultMutant =
  | 'alias'
  | 'missing-peer'
  | 'constant-identity'
  | 'shared-wrong-output'
  | 'fractional-weight'
const forms: Array<Form> = [
  ...conditions,
  'explicit-join',
  'explicit-nested',
  'implicit-join',
  'implicit-union',
  'empty-group',
]

function expectBag(
  actual: ReadonlyArray<unknown>,
  expected: ReadonlyArray<unknown>,
) {
  const remaining = [...actual]
  for (const value of expected) {
    const index = remaining.findIndex((entry) =>
      isDeepStrictEqual(entry, value),
    )
    expect(
      index,
      'complete expected row including lexical keys',
    ).toBeGreaterThanOrEqual(0)
    remaining.splice(index, 1)
  }
  expect(remaining, 'no extra rows or duplicate multiplicity').toStrictEqual([])
}

/**
 * Predicts the complete output bag of one form over the initial sources. The
 * shape law: checkShapes checks every compiled result against this prediction.
 */
function expectedShapeRows(
  form: Form,
  rows: Array<User>,
  initialPosts: Array<Post>,
  userAlias: string,
  postAlias: string,
): Array<unknown> {
  const explicit = form.startsWith('explicit')
  if (form === 'explicit-nested') return rows.map((row) => ({ ...row }))
  if (form === 'empty-group')
    return rows.map((row) => ({ [userAlias]: { ...row } }))
  if (form === 'implicit-union')
    return [
      ...rows.map((row) => ({ [userAlias]: { ...row } })),
      ...initialPosts.map((row) => ({ [postAlias]: { ...row } })),
    ]
  return rows.flatMap((user) =>
    initialPosts
      .filter((post) => post.userId === user.id)
      .map((post) =>
        explicit
          ? { userId: user.id, label: user.label, title: post.title }
          : { [userAlias]: { ...user }, [postAlias]: { ...post } },
      ),
  )
}

async function driveShapes(
  form: Form,
  aliases: [string, string, string, string],
  label: string,
  observe: (checkpoint: string, value: unknown) => void,
  mutant?: ResultMutant,
) {
  const users = createCollection<User>({
    getKey: (row) => row.id,
    sync: { sync: () => {} },
  })
  const posts = createCollection<Post>({
    getKey: (row) => row.id,
    sync: { sync: () => {} },
  })
  const initialUsers: Array<User> = [
    { id: 1, label },
    { id: 2, label: 'unmatched peer' },
  ]
  // Two identical projected rows deliberately preserve bag multiplicity.
  const initialPosts: Array<Post> = [
    { id: 10, userId: 1, title: 'same title' },
    { id: 11, userId: 1, title: 'same title' },
    { id: 12, userId: 99, title: 'orphan' },
  ]
  const makeQuery = (userAlias: string, postAlias: string, copy = false) => {
    // Both conditional forms mean "return the current label". The unused
    // branch returns a number, distinguishable even from an empty label.
    const labelField = () => {
      const field = new PropRef([userAlias, 'label'])
      if (form !== 'explicit-match' && form !== 'explicit-default') return field
      const matches = form === 'explicit-match'
      const other = new Value(99)
      const node = new ConditionalSelect(
        [{ condition: new Value(matches), value: matches ? field : other }],
        matches ? other : field,
      )
      return copy ? { ...node } : node
    }
    const user = new CollectionRef(
      users as unknown as CollectionImpl,
      userAlias,
    )
    const post = new CollectionRef(
      posts as unknown as CollectionImpl,
      postAlias,
    )
    const query: QueryIR =
      form === 'implicit-union'
        ? { from: new UnionFrom([user, post]) }
        : form === 'empty-group'
          ? { from: user, groupBy: [] }
          : form === 'explicit-nested'
            ? {
                from: new QueryRef(
                  {
                    from: user,
                    select: {
                      id: new PropRef([userAlias, 'id']),
                      label: new PropRef([userAlias, 'label']),
                    },
                  },
                  postAlias,
                ),
                select: {
                  id: new PropRef([postAlias, 'id']),
                  label: new PropRef([postAlias, 'label']),
                },
              }
            : {
                from: user,
                join: [
                  {
                    type: 'inner',
                    from: post,
                    on: new Func('eq', [
                      new PropRef([userAlias, 'id']),
                      new PropRef([postAlias, 'userId']),
                    ]),
                  },
                ],
                ...(form.startsWith('explicit')
                  ? {
                      select: {
                        userId: new PropRef([userAlias, 'id']),
                        label: labelField(),
                        title: new PropRef([postAlias, 'title']),
                      },
                    }
                  : {}),
              }
    const graph = new D2()
    const userInput = graph.newInput<[number, Row]>()
    const postInput = graph.newInput<[number, Row]>()
    const { pipeline } = compileQuery(
      query,
      {
        [user.sourceId]: userInput,
        [userAlias]: userInput,
        [post.sourceId]: postInput,
        [postAlias]: postInput,
      },
      { [users.id]: users, [posts.id]: posts },
      {},
      {},
      new Set(),
      {},
      () => {},
    )
    const bag: Array<{ row: unknown; count: number }> = []
    pipeline.pipe(
      output((message) => {
        for (const [[, [value]], weight] of message.getInner()) {
          const row: unknown = structuredClone(value)
          let entry = bag.find((item) => isDeepStrictEqual(item.row, row))
          if (!entry) {
            entry = { row, count: 0 }
            bag.push(entry)
          }
          entry.count += mutant === 'fractional-weight' ? weight * 1.25 : weight
        }
      }),
    )
    graph.finalize()
    const read = () => {
      for (const entry of bag) {
        // Unit inputs produce exact integer bag counts. Array lengths alone
        // would silently truncate a malformed fractional output weight.
        observe(`weight`, entry.count)
      }
      return bag.flatMap(({ row, count }) =>
        Array.from({ length: count }, () => structuredClone(row)),
      )
    }
    const send = (before?: User, after?: User) => {
      if (!before) {
        userInput.sendData(
          new MultiSet(initialUsers.map((row) => [[row.id, { ...row }], 1])),
        )
        postInput.sendData(
          new MultiSet(initialPosts.map((row) => [[row.id, { ...row }], 1])),
        )
      } else {
        userInput.sendData(
          new MultiSet([
            [[before.id, { ...before }], -1],
            [[after!.id, { ...after! }], 1],
          ]),
        )
      }
      graph.run()
      return read()
    }
    return { query, send, userAlias, postAlias }
  }
  return withHistoryCleanup(
    () => {
      // Always compile and run both forms; identity never chooses the driver.
      const left = makeQuery(aliases[0], aliases[1])
      const right = makeQuery(aliases[2], aliases[3], true)
      const initialOutputs = [left.send(), right.send()]
      const field = right.query.select?.label
      if (
        field &&
        Object.getPrototypeOf(field) === Object.prototype &&
        field.type === 'conditionalSelect'
      )
        observe('reach', form)
      const identities = [
        getQueryIdentity(left.query),
        getQueryIdentity(right.query),
      ]
      if (mutant === 'constant-identity') identities[1] = identities[0]!
      observe(`identity`, identities[0] === identities[1])
      const record = (checkpoint: string, outputs: Array<Array<unknown>>) => {
        if (mutant === 'alias') outputs[1]![0] = { wrongAlias: outputs[1]![0] }
        if (mutant === 'missing-peer') outputs[1]!.pop()
        if (mutant === 'shared-wrong-output') {
          outputs[0] = [{ wrong: true }]
          outputs[1] = [{ wrong: true }]
        }
        observe(checkpoint, outputs)
      }
      record(`initial`, initialOutputs)
      const updated: User = { ...initialUsers[0]!, label: label + '-updated' }
      record(`updated`, [
        left.send(initialUsers[0], updated),
        right.send(initialUsers[0], updated),
      ])
      return Promise.resolve()
    },
    () => [() => users.cleanup(), () => posts.cleanup()],
  )
}

// The reference keeps the same finite sources and recomputes complete bags at
// initial publication and after the label update. Aliases affect output shape;
// the independent calculation never reads the compiler or its identity key.
type ShapeHistory = [Form, Array<string>, string]
function modelShapes([form, aliases, label]: ShapeHistory) {
  const users = [
    { id: 1, label },
    { id: 2, label: `unmatched peer` },
  ]
  const posts = [
    { id: 10, userId: 1, title: `same title` },
    { id: 11, userId: 1, title: `same title` },
    { id: 12, userId: 99, title: `orphan` },
  ]
  const outputs = (rows: Array<User>) => [
    expectedShapeRows(form, rows, posts, aliases[0]!, aliases[1]!),
    expectedShapeRows(form, rows, posts, aliases[2]!, aliases[3]!),
  ]
  return {
    equalIdentity: form.startsWith(`explicit`),
    initial: outputs(users),
    updated: outputs([{ ...users[0]!, label: label + `-updated` }, users[1]!]),
  }
}

// The existing bag judgment also rejects fractional/negative weights before
// array expansion. Only comparison assertions are translated to a verdict;
// compiler, graph and cleanup errors escape the production driver unchanged.
function checkShapes(
  _history: ShapeHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelShapes>,
): Verdict {
  let checkpoint = `weight`
  try {
    for (const observation of trace) {
      checkpoint = observation.checkpoint
      if (checkpoint === `weight`) {
        const count = observation.value as number
        expect(Number.isSafeInteger(count)).toBe(true)
        expect(count).toBeGreaterThanOrEqual(0)
      } else if (checkpoint === `identity`) {
        expect(observation.value, `output-sensitive identity law`).toBe(
          expected.equalIdentity,
        )
      } else if (checkpoint === `initial` || checkpoint === `updated`) {
        const outputs = observation.value as Array<Array<unknown>>
        expectBag(outputs[0]!, expected[checkpoint][0]!)
        expectBag(outputs[1]!, expected[checkpoint][1]!)
        if (expected.equalIdentity) expectBag(outputs[0]!, outputs[1]!)
      }
    }
  } catch (error) {
    return {
      kind: `violation`,
      checkpoint,
      law: `compiled output shape`,
      difference: String(error),
      cause: error,
    }
  }
  for (const required of [`identity`, `initial`, `updated`])
    if (!trace.some((observation) => observation.checkpoint === required))
      return violation(
        required,
        `the compiler comparison checkpoint is missing`,
        `compiled output shape`,
      )
  return pass
}

const shapeHistories = fc.tuple(
  fc.constantFrom(...forms),
  fc.shuffledSubarray(
    ['user', 'post', 'account', 'article', 'writer', 'entry'],
    { minLength: 4, maxLength: 4 },
  ),
  fc.string({ maxLength: 8 }),
)
oracleProperty({
  id: `query-identity.compiled-output`,
  law: {
    statement: `Query identity erases aliases only when complete compiled output bags agree, including lexical keys and multiplicity.`,
    authority: `The query identity and compiled output shape contract stated above; expectedShapeRows independently predicts both initial and updated bags.`,
    limits: `Seven forms including a shallow copy of a conditional with constructed operands, six safe alias names, bounded labels and finite source rows; no arbitrary cache history or framework scheduling claim.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/compiler/evaluators.ts#compileExpression',
    'src/query/compiler/index.ts#compileQuery',
    'src/query/compiler/query-equivalence.ts#queriesMatchForCaching',
    'src/query/equality-value-identity.ts#getEqualityValueIdentity',
    'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
    'src/query/ir-stable-identity.ts#getQueryIdentity',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: {
    arbitrary: shapeHistories,
    runs: 60,
    fixedSeeds: [101600],
    states: [...conditions],
    constructed: conditions.map((form) => ({
      name: form,
      enters: [form],
      build: ([, aliases, label]: ShapeHistory): ShapeHistory => [
        form,
        aliases,
        label,
      ],
    })),
    // Every form with the base aliases and label, which the calibrations
    // below also corrupt.
    fixed: forms.map((form) => ({
      name: `preserves full results and multiplicity for ${form}`,
      history: [
        form,
        ['user', 'post', 'account', 'article'],
        'author',
      ] satisfies ShapeHistory,
    })),
  },
  model: modelShapes,
  driver: ([form, aliases, label], observe) =>
    driveShapes(
      form,
      aliases as [string, string, string, string],
      label,
      observe,
    ),
  check: checkShapes,
  // A captured result mutant must fail the independent output comparison on
  // the history its old witness used: explicit-join for a missing peer,
  // implicit-join otherwise, with the base aliases and label.
  calibrations: (
    [
      'alias',
      'missing-peer',
      'constant-identity',
      'shared-wrong-output',
      'fractional-weight',
    ] as const
  ).map((mutant) => ({
    name: `rejects captured ${mutant} against independent results`,
    law: `compiled output shape`,
    history: {
      fixed: `preserves full results and multiplicity for ${mutant === 'missing-peer' ? 'explicit-join' : 'implicit-join'}`,
    },
    driver: ([form, aliases, label]: ShapeHistory, observe) =>
      driveShapes(
        form,
        aliases as [string, string, string, string],
        label,
        observe,
        form === (mutant === 'missing-peer' ? 'explicit-join' : 'implicit-join')
          ? mutant
          : undefined,
      ),
  })),
})

// The live-query guide's Select and Rename fields examples promise an own
// result field for each authored alias. Installation happens after query
// construction so only evaluation sees the inherited property. The source
// never has this alias. A fresh descriptor is scoped to this one live query.
const inherited = ['writable', 'setter', 'getter'] as const
const shapes = ['flat', 'nested'] as const
const inheritedFields = fc.record({
  descriptor: fc.constantFrom(...inherited),
  shape: fc.constantFrom(...shapes),
  value: fc.integer(),
})
type FieldHistory = {
  descriptor: (typeof inherited)[number]
  shape: (typeof shapes)[number]
  value: number
}
const fieldLaw = 'query-identity.inherited-fields'
oracleProperty({
  id: fieldLaw,
  law: {
    statement:
      'Each selected field is own enumerable data and never invokes an inherited setter.',
    authority:
      'Live query guide, Select and Rename fields. Core source-field and destination preservation in oracle-coverage.md.',
    limits:
      'Core live queries with one flat or nested alias, at preload and one synced update.',
  },
  owns: ['src/query/compiler/select.ts#processSelect'],
  histories: {
    arbitrary: inheritedFields,
    fixedSeeds: [2491],
    runs: 32,
    states: shapes.flatMap((shape) =>
      inherited.map((descriptor) => `${shape} ${descriptor}`),
    ),
    constructed: shapes.flatMap((shape) =>
      inherited.map((descriptor) => ({
        name: `${shape} ${descriptor}`,
        enters: [`${shape} ${descriptor}`],
        build: (base: FieldHistory) => ({ ...base, shape, descriptor }),
      })),
    ),
    fixed: [
      {
        name: 'flat field shadows setter',
        history: {
          descriptor: 'setter',
          shape: 'flat',
          value: 1,
        } as FieldHistory,
      },
    ],
  },
  // The selected alias always reads the source value, regardless of the
  // inherited descriptor. Every update has a distinct integer value.
  model: ({ value }) =>
    [value, value + 1].map((v) => ({
      field: { value: v, enumerable: true, writable: true, configurable: true },
      setters: 0,
    })),
  async driver({ value, shape, descriptor }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: 'field-source',
        getKey: (row: { id: number; amount: number }) => row.id,
        initialData: [{ id: 1, amount: value }],
      }),
    )
    const live = createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .select(({ row }) =>
          shape === 'flat'
            ? { projectedAmount: row.amount }
            : { nested: { projectedAmount: row.amount } },
        ),
    )
    let setters = 0
    const prior = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'projectedAmount',
    )
    await withOracleCleanup(async () => {
      Object.defineProperty(Object.prototype, 'projectedAmount', {
        configurable: true,
        ...(descriptor === 'setter'
          ? {
              set() {
                setters++
              },
            }
          : descriptor === 'getter'
            ? {
                get() {
                  return -1
                },
              }
            : { value: -1, writable: true }),
      })
      for (const checkpoint of ['preload', 'update']) {
        try {
          if (checkpoint === 'preload') await live.preload()
          else {
            source.utils.begin()
            source.utils.write({
              type: 'update',
              value: { id: 1, amount: value + 1 },
            })
            source.utils.commit()
          }
        } catch (error) {
          observe(checkpoint, asProductionError(error))
          return
        }
        const row = live.toArray[0]
        const target = row && 'nested' in row ? row.nested : row
        const field =
          target && Object.getOwnPropertyDescriptor(target, 'projectedAmount')
        observe(checkpoint, { field, setters })
        if (checkpoint === 'preload' && field)
          observe('reach', `${shape} ${descriptor}`)
      }
    }, [
      () => {
        if (prior)
          Object.defineProperty(Object.prototype, 'projectedAmount', prior)
        else Reflect.deleteProperty(Object.prototype, 'projectedAmount')
      },
      () => live.cleanup(),
      () => source.cleanup(),
    ])
  },
  check: (_, trace, expected) => {
    for (const [i, checkpoint] of ['preload', 'update'].entries()) {
      const actual = trace.find((t) => t.checkpoint === checkpoint)?.value
      const wrong = differs(
        checkpoint,
        fieldLaw,
        actual,
        expected[i],
        'own selected data field and setter calls',
      )
      if (wrong) return wrong
    }
    return pass
  },
  calibrations: [
    {
      name: 'a setter runs despite the correct field',
      law: fieldLaw,
      history: { constructed: 'flat setter' },
      corrupt: (trace) =>
        trace.map((t) =>
          t.checkpoint === 'update'
            ? { ...t, value: { ...(t.value as object), setters: 1 } }
            : t,
        ),
    },
  ],
})

const equalityPairArbitrary: fc.Arbitrary<EqualityPair> = fc.oneof(
  fc.integer().map((value) => ({
    label: `number`,
    left: value,
    right: value + 1,
    equal: false,
  })),
  fc.oneof(
    fc.string().map((value) => ({
      label: `equal string`,
      left: value,
      right: value,
      equal: true,
    })),
    fc.string({ minLength: 2 }).map((value) => ({
      label: `same-prefix strings`,
      left: value,
      right: `${value.slice(0, -1)}${value.endsWith(`a`) ? `b` : `a`}`,
      equal: false,
    })),
  ),
  fc.boolean().map((value) => ({
    label: `boolean`,
    left: value,
    right: !value,
    equal: false,
  })),
  fc
    .tuple(
      fc.integer({ min: -8_639_999_999_999_000, max: 8_639_999_999_999_000 }),
      fc.constantFrom(0, 1, 1_000),
    )
    .map(([timestamp, delta]) => ({
      label: `Date`,
      left: new Date(timestamp),
      right: new Date(timestamp + delta),
      equal: delta === 0,
    })),
  fc
    .tuple(fc.integer({ min: 1, max: 27 }), fc.constantFrom(0, 1, 12))
    .map(([day, delta]) => ({
      label: `Temporal.PlainDate`,
      left: Temporal.PlainDate.from({ year: 2024, month: 1, day }),
      right: Temporal.PlainDate.from({ year: 2024, month: 1, day }).add({
        days: delta,
      }),
      equal: delta === 0,
    })),
  fc
    .tuple(fc.uint8Array({ minLength: 1, maxLength: 140 }), fc.boolean())
    .map(([bytes, equal]) => {
      const right = new Uint8Array(bytes)
      if (!equal) right[0] = right[0]! ^ 1
      return {
        label: `Buffer and Uint8Array`,
        left: Buffer.from(bytes),
        right,
        equal,
      }
    }),
  fc.array(fc.integer(), { maxLength: 5 }).map((values) => ({
    label: `fresh nested arrays`,
    left: [{ values }],
    right: [{ values: [...values] }],
    equal: false,
  })),
  fc.dictionary(fc.string(), fc.integer(), { maxKeys: 5 }).map((value) => {
    const shared = { nested: value }
    return {
      label: `same nested object`,
      left: shared,
      right: shared,
      equal: true,
    }
  }),
)

// Pair labels and the independently declared equality bit remain the original
// generated grammar. The production path records all three judgments as data.
function modelEqualityPair(pair: EqualityPair) {
  return {
    d2: pair.equal,
    operand: pair.equal,
    predicate: pair.left == null || pair.right == null ? null : pair.equal,
  }
}
function checkEqualityPair(
  pair: EqualityPair,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelEqualityPair>,
): Verdict {
  const observation = trace.find(
    ({ checkpoint }) => checkpoint === `equality partition`,
  )
  if (observation === undefined)
    return violation(
      `equality partition`,
      `the key-construction checkpoint is missing`,
      `equality partition`,
    )
  const actual = observation.value as ReturnType<
    typeof observeEqualityPartition
  >
  try {
    expect(actual.d2, `${pair.label}: D2 key`).toBe(expected.d2)
    expect(actual.operand, `${pair.label}: IR operand key`).toBe(
      expected.operand,
    )
    expect(actual.predicate, `${pair.label}: predicate result`).toBe(
      expected.predicate,
    )
  } catch (error) {
    return {
      kind: `violation`,
      checkpoint: `equality partition`,
      law: `equality partition`,
      difference: String(error),
      cause: error,
    }
  }
  return pass
}
oracleProperty({
  id: `query-identity.equality-partition`,
  law: {
    statement: `D2 equality keys, IR equality operand keys and the compiled equality predicate agree with the independently declared value-pair partition.`,
    authority: `The supported equality-value and equality-operand contract stated at the start of this owner.`,
    limits: `The unchanged primitive, Date, Temporal, binary and reference-pair grammar; no complete JavaScript-value or collision-freedom claim.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/compiler/evaluators.ts#compileExpression',
    'src/query/compiler/index.ts#compileQuery',
    'src/query/compiler/query-equivalence.ts#queriesMatchForCaching',
    'src/query/equality-value-identity.ts#getEqualityValueIdentity',
    'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
    'src/query/ir-stable-identity.ts#getQueryIdentity',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: {
    arbitrary: equalityPairArbitrary,
    runs: 160,
    fixedSeeds: [20260928],
    states: [],
    constructed: [],
  },
  model: modelEqualityPair,
  driver: (pair, observe) =>
    observe(`equality partition`, observeEqualityPartition(pair)),
  check: checkEqualityPair,
})

type CompoundRow = { id: number; a: number; b: number; c: number }

/**
 * Predicts the pairs of one compound join variant. The independent model is a
 * nested loop over the numeric rows: `different` compares the later operand
 * with `c` where the other variants compare `b`.
 */
function expectedCompoundJoinRows(
  leftRows: ReadonlyArray<CompoundRow>,
  rightRows: ReadonlyArray<CompoundRow>,
  variant: string,
): Array<{ leftId: number; rightId: number }> {
  return leftRows.flatMap((l) =>
    rightRows
      .filter(
        (r) => l.a === r.a && l.b === (variant === `different` ? r.c : r.b),
      )
      .map((r) => ({ leftId: l.id, rightId: r.id })),
  )
}

/**
 * AND is commutative, associative and idempotent, but changing an operand can
 * change the output. The feature request extends the existing identity law to
 * compound joins. This finite grammar varies syntax and direct/from/joined
 * QueryRef boundaries. The independent model is a nested loop over numeric
 * rows; fresh public Collections must match it before identity is compared.
 * These are initial-publication witnesses, not arbitrary cache histories.
 */
async function runCompoundJoinBoundary(
  boundary: `direct` | `from` | `joined`,
): Promise<void> {
  const leftRows = [
    { id: 1, a: 1, b: 2, c: 9 },
    { id: 2, a: 1, b: 3, c: 8 },
  ]
  const rightRows = [
    { id: 10, a: 1, b: 2, c: 3 },
    { id: 11, a: 1, b: 3, c: 7 },
  ]
  const left = createCollection(
    mockSyncCollectionOptions({
      id: `compound-identity-left`,
      getKey: (row: (typeof leftRows)[number]) => row.id,
      initialData: leftRows,
    }),
  )
  const right = createCollection(
    mockSyncCollectionOptions({
      id: `compound-identity-right`,
      getKey: (row: (typeof rightRows)[number]) => row.id,
      initialData: rightRows,
    }),
  )
  const cleanups: Array<() => Promise<void>> = [
    () => left.cleanup(),
    () => right.cleanup(),
  ]
  await withHistoryCleanup(
    async () => {
      const own = <T extends { cleanup: () => Promise<void> }>(live: T): T => {
        cleanups.unshift(() => live.cleanup())
        return live
      }
      const makeQuery = (
        variant: `base` | `reordered` | `nested` | `different`,
      ) => {
        const joined = new Query()
          .from({ left })
          .innerJoin({ right }, ({ left: l, right: r }) => {
            const a = eq(l.a, r.a)
            const b = eq(l.b, variant === `different` ? r.c : r.b)
            if (variant === `reordered`) return and(eq(r.b, l.b), eq(r.a, l.a))
            if (variant === `nested`) return and(b, and(a, b))
            return and(a, b)
          })
          .select(({ left: l, right: r }) => ({
            leftId: l.id,
            rightId: r.id,
          }))
        if (boundary === `direct`)
          return {
            ir: getQueryIR(joined),
            live: own(createLiveQueryCollection({ query: joined })),
          }
        if (boundary === `from`) {
          const query = new Query()
            .from({ result: joined })
            .select(({ result }) => ({
              leftId: result.leftId,
              rightId: result.rightId,
            }))
          return {
            ir: getQueryIR(query),
            live: own(createLiveQueryCollection({ query })),
          }
        }
        const query = new Query()
          .from({ anchor: left })
          .innerJoin({ result: joined }, ({ anchor, result }) =>
            eq(anchor.id, result.leftId),
          )
          .select(({ result }) => ({
            leftId: result.leftId,
            rightId: result.rightId,
          }))
        return {
          ir: getQueryIR(query),
          live: own(createLiveQueryCollection({ query })),
        }
      }
      const queries = {
        base: makeQuery(`base`),
        reordered: makeQuery(`reordered`),
        nested: makeQuery(`nested`),
        different: makeQuery(`different`),
      }
      for (const [variant, { live }] of Object.entries(queries)) {
        await live.preload()
        const expected = expectedCompoundJoinRows(leftRows, rightRows, variant)
        expectBag(
          live.toArray.map(({ leftId, rightId }) => ({ leftId, rightId })),
          expected,
        )
      }
      const { base, reordered, nested, different } = queries
      expect(getQueryIdentity(base.ir)).toBe(getQueryIdentity(reordered.ir))
      expect(getQueryIdentity(base.ir)).toBe(getQueryIdentity(nested.ir))
      expect(
        getQueryIdentity(base.ir),
        `different later operand changes identity`,
      ).not.toBe(getQueryIdentity(different.ir))
      expect(
        queriesMatchForCaching(base.ir, different.ir),
        `different later operand cannot reuse a subquery`,
      ).toBe(false)
    },
    () => cleanups,
  )
}

describe(`compound join identity and output`, () => {
  oracleProperty({
    id: `query-identity.compound-join`,
    law: {
      statement: `A compound join retains every equality: AND is commutative, associative and idempotent, but changing an operand changes the output, and query identity follows the output.`,
      authority: `The query identity and compiled output shape contract stated above, extended to compound joins by the feature request.`,
      limits: `Direct, from, and joined QueryRef boundaries at initial publication; no arbitrary cache histories.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/compiler/query-equivalence.ts#queriesMatchForCaching',
      'src/query/equality-value-identity.ts#getEqualityValueIdentity',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [`direct`, `from`, `joined`] as const,
    label: (boundary) => `retains every equality across ${boundary}`,
    resolve: (boundary) => ({ boundary }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`compound join identity`, plan, observe, () =>
        runCompoundJoinBoundary(plan.boundary),
      ),
    check: forwardAssertionJudgment,
  })
})
