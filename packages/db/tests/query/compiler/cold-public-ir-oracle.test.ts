// @vitest-environment node
/**
 * This oracle owns the promise that a built-in function expression built by
 * hand from the public IR compiles in a fresh module, before any builder
 * function has run, checked on the value each public compiler or receiver
 * gives. It owns the public IR, evaluator and compiler modules and
 * `src/collection/change-events.ts`.
 *
 * ```ts
 * compileSingleRowExpression(new IR.Func('upper', [new IR.PropRef(['name'])]))(row) // → row.name.toUpperCase(), in a module where no builder function has run
 * compileSingleRowExpression({ type: 'func', name: 'upper', args: [{ type: 'ref', path: ['name'] }] })(row) // → the same value, from the structural IR a receiver gets after transport
 * collection.subscribeChanges(cb, { whereExpression: new IR.Func('gt', [ref, val]) }) // → the rows that the direct calculation of gt selects
 * ```
 *
 * Public expressions built by hand carry the same function names as the
 * expression builders. Compiling one in a fresh module context cannot depend
 * on which builder functions another query happened to call first.
 *
 * Each history supplies primitive operands for one supported function. The
 * reference's direct calculation is independent of the evaluator registry.
 * The driver uses either the public IR classes or the structural nodes a
 * receiver gets after transport. Either public evaluator can be the first
 * entry for received IR. A subscription receives constructed IR directly or
 * a structural expression before any public compiler has admitted it. Snapshot
 * and subscription receivers are separate first-entry histories. Query DB
 * receivers also compile received WHERE and order expressions before a public
 * core compiler runs. A direct row makes the scoped ownership path reconcile
 * the WHERE; a bounded ordered request reaches ordered-page compilation.
 */
import { vi } from 'vitest'
import { getQueryIR } from '../../../src/query/builder/query-ir.js'
import { differs, oracleProperty, pass } from '../../oracle-config.js'
import type { BasicExpression, Func, PropRef } from '../../../src/query/ir.js'

function rawFunctionCases(n: number, text: string) {
  const suffix = 'B'
  const offset = Date.UTC(2024, 0, n)
  return [
    { name: 'array', args: [n, text], expected: [n, text] },
    { name: 'eq', args: [n, 2], expected: n === 2 },
    { name: 'gt', args: [n, 2], expected: n > 2 },
    { name: 'gte', args: [n, 2], expected: n >= 2 },
    { name: 'lt', args: [n, 2], expected: n < 2 },
    { name: 'lte', args: [n, 2], expected: n <= 2 },
    { name: 'and', args: [n > 1, n < 3], expected: n > 1 && n < 3 },
    { name: 'or', args: [n === 1, n === 3], expected: n === 1 || n === 3 },
    { name: 'not', args: [n === 1], expected: n !== 1 },
    { name: 'in', args: [n, [1, 3]], expected: [1, 3].includes(n) },
    { name: 'like', args: [text, 'A%'], expected: text.startsWith('A') },
    {
      name: 'ilike',
      args: [text, 'a%'],
      expected: text.toLowerCase().startsWith('a'),
    },
    { name: 'upper', args: [text], expected: text.toUpperCase() },
    { name: 'lower', args: [text], expected: text.toLowerCase() },
    { name: 'length', args: [text], expected: text.length },
    { name: 'concat', args: [text, suffix], expected: text + suffix },
    { name: 'coalesce', args: [null, text, suffix], expected: text },
    {
      name: 'caseWhen',
      args: [n === 2, text, suffix],
      expected: n === 2 ? text : suffix,
    },
    { name: 'add', args: [n, 2], expected: n + 2 },
    { name: 'subtract', args: [n, 2], expected: n - 2 },
    { name: 'multiply', args: [n, 2], expected: n * 2 },
    {
      name: 'divide',
      args: [n, n - 2],
      expected: n === 2 ? null : n / (n - 2),
    },
    { name: 'date', args: [offset], expected: '2024-01-0' + n },
    {
      name: 'datetime',
      args: [offset],
      expected: '2024-01-0' + n + 'T00:00:00.000Z',
    },
    { name: 'strftime', args: ['%Y-%m-%d', offset], expected: '2024-01-0' + n },
    { name: 'isNull', args: [n === 2 ? null : text], expected: n === 2 },
    {
      name: 'isUndefined',
      args: [n === 2 ? undefined : text],
      expected: n === 2,
    },
  ]
}
const functionCases = [
  ...rawFunctionCases(1, 'AbC'),
  ...rawFunctionCases(2, 'abc'),
  ...rawFunctionCases(3, 'Ë'),
]
const coldRawHistories = functionCases.flatMap((history) => [
  { ...history, form: 'constructed' as const, first: 'subscription' as const },
  { ...history, form: 'received' as const, first: 'subscription' as const },
  { ...history, form: 'received' as const, first: 'snapshot' as const },
  { ...history, form: 'received' as const, first: 'single' as const },
  { ...history, form: 'received' as const, first: 'namespaced' as const },
])
const dateHistories = (['gt', 'gte', 'lt', 'lte'] as const).flatMap((name) =>
  [1, 2, 3].map((left) => ({
    form: 'constructed' as const,
    first: 'single' as const,
    name,
    args: [left, 2],
    expected: { gt: left > 2, gte: left >= 2, lt: left < 2, lte: left <= 2 }[
      name
    ],
    dates: true as const,
  })),
)
// Relations cross both outcomes and equality at the bound through the public
// query compiler. A residual WHERE keeps the received predicate in the graph.
const queryHistories = functionCases
  .filter(({ name }) => ['gt', 'gte', 'lt', 'lte'].includes(name))
  .flatMap((history) =>
    (['query', 'live query', 'effect'] as const).map((first) => ({
      ...history,
      form: 'received' as const,
      first,
      receivedQuery: true as const,
    })),
  )
const queryDbHistories = functionCases
  .filter(({ expected }) => expected !== null)
  .flatMap((history) =>
    (['where', 'order'] as const).map((subset) => ({
      ...history,
      form: 'received' as const,
      first: 'query db' as const,
      subset,
    })),
  )
const histories = [
  ...coldRawHistories,
  ...dateHistories,
  ...queryHistories,
  ...queryDbHistories,
]
type ColdRawHistory = (typeof histories)[number]

const reachState = (history: ColdRawHistory) =>
  'dates' in history
    ? `date coercion ${history.name}`
    : `${history.form} ${history.first}${'subset' in history ? ` ${history.subset}` : ''} ${history.name}`

oracleProperty({
  id: 'evaluators.cold-public-ir',
  law: {
    statement:
      'Public built-in function expressions compile before any builder function runs.',
    authority:
      'The public IR.Func, evaluator and compileQuery exports, and the SubscribeChangesOptions.whereExpression contract.',
    limits:
      'All built-in scalar opcodes and three primitive inputs each through constructed and structural IR, four relational operators in a graph WHERE, Query DB WHERE/order receivers, and native Date coercion order.',
  },
  owns: [
    'src/collection/change-events.ts',
    'src/query/compiler/public-evaluators.ts',
    'src/query/compiler/func-evaluators.ts',
    'src/query/public-ir.ts',
    'src/query/compiler/public-compiler.ts',
    'src/query/index.ts',
    'src/query/compiler/evaluators.ts#compileExpression',
    'src/query/compiler/evaluators.ts#compileSingleRowExpression',
  ],
  histories: {
    enumerated: histories,
    states: [...new Set(histories.map(reachState))],
  },
  model: (history: ColdRawHistory) => ({
    single: history.expected,
    namespaced: history.expected,
    subscription: history.expected === null ? [] : [1],
    snapshot: history.expected === null ? [] : [1],
    prototype: true,
    ...('subset' in history && {
      subsetRows: history.subset === 'where' ? [2] : [1],
      ...(history.subset === 'order' && { orderedEvaluation: true }),
    }),
    ...(history.first === 'query' && {
      compilerSurface: {
        fields: [
          'aliasRemapping',
          'aliasToCollectionId',
          'collectionId',
          'pipeline',
          'sourceWhereClauses',
          'valueIdentity',
        ],
        identityMethods: ['equality', 'exact', 'serializeEquality'],
        mapped: true,
        remapping: true,
        filters: true,
      },
    }),
    ...('receivedQuery' in history && {
      queryRows: history.expected ? [1] : [],
    }),
    // Native relational comparison reads the left operand before the right.
    ...('dates' in history && { coercion: [0, 1] }),
  }),
  async driver(history: ColdRawHistory, observe) {
    vi.resetModules()
    const {
      IR,
      BaseQueryBuilder,
      Query,
      compileQuery,
      compileExpression: compileNamespaced,
      compileSingleRowExpression,
      createCollection,
      createEffect,
      createLiveQueryCollection,
      eq,
      localOnlyCollectionOptions,
    } = await import('../../../src/index.js')
    const { name, args, form, first } = history
    const readOrder: Array<number> = []
    const row = {
      id: 1,
      args:
        'dates' in history
          ? history.args.map((value, index) => {
              const date = new Date(value)
              date.valueOf = () => {
                readOrder.push(index)
                return value
              }
              return date
            })
          : args,
    }
    const func = <T>(
      opcode: string,
      operands: Array<BasicExpression>,
    ): Func<T> =>
      form === 'received'
        ? ({ type: 'func', name: opcode, args: operands } as Func<T>)
        : new IR.Func<T>(opcode, operands)
    const ref = (path: Array<string>): PropRef =>
      form === 'received'
        ? ({ type: 'ref', path } as PropRef)
        : new IR.PropRef(path)
    const expr = (prefix: Array<string>) =>
      func(
        name,
        args.map((_argument, index) => ref([...prefix, 'args', String(index)])),
      )
    const single = expr([])
    const log = (checkpoint: string, read: () => unknown) => {
      try {
        observe(checkpoint, read())
      } catch (error) {
        observe(checkpoint, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    observe('reach', reachState(history))
    const readSingle = () => {
      log('single', () => compileSingleRowExpression(single)(row))
      if ('dates' in history) observe('coercion', readOrder.slice(0, 2))
    }
    const readNamespaced = () =>
      log('namespaced', () =>
        compileNamespaced(expr(['items']))({ items: row }),
      )
    if (first === 'namespaced') readNamespaced()
    if (
      first !== 'subscription' &&
      first !== 'snapshot' &&
      !('subset' in history) &&
      !('receivedQuery' in history)
    )
      readSingle()
    const collection = createCollection(
      localOnlyCollectionOptions({
        getKey: (item) => item.id,
        initialData: [row],
      }),
    )
    try {
      if ('subset' in history) {
        const { receiveColdSubset } =
          await import('../../../../query-db-collection/tests/cold-ir-receiver.js')
        const request =
          history.subset === 'where'
            ? {
                where: func<boolean>('and', [
                  func<boolean>('eq', [
                    ref(['eligible']),
                    { type: 'val', value: true } as BasicExpression,
                  ]),
                  func<boolean>('not', [func('isNull', [single])]),
                ]),
              }
            : {
                orderBy: [
                  {
                    expression: func('caseWhen', [
                      ref(['leadingRead']),
                      single,
                      { type: 'val', value: null } as BasicExpression,
                    ]),
                    compareOptions: {
                      direction: 'asc' as const,
                      nulls: 'first' as const,
                      stringSort: 'lexical' as const,
                    },
                  },
                ],
                limit: 1,
              }
        try {
          const result = await receiveColdSubset(row, request)
          observe('subsetRows', result.rows)
          if (history.subset === 'order')
            observe('orderedEvaluation', result.orderedEvaluation)
        } catch (error) {
          observe('subsetRows', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
        readSingle()
      }
      if ('receivedQuery' in history) {
        const query = getQueryIR(new Query().from({ items: collection }))
        const plan = {
          ...query,
          where: [
            { expression: expr(['items']) as Func<boolean>, residual: true },
          ],
          select: { id: new IR.PropRef(['items', 'id']) },
        }
        try {
          let ids: Array<number> = []
          if (first === 'query') {
            const { D2, output } = await import('@tanstack/db-ivm')
            const graph = new D2()
            const input = graph.newInput<[number, typeof row]>()
            const result = compileQuery(
              plan,
              { items: input },
              { [collection.id]: collection },
              {},
              {},
              new Set(),
              {},
              () => {},
            )
            const surface = result as unknown as Record<string, unknown>
            const identity = surface.valueIdentity as
              Record<string, unknown> | undefined
            const aliases = surface.aliasToCollectionId as
              Record<string, unknown> | undefined
            const remapping = surface.aliasRemapping as
              Record<string, unknown> | undefined
            observe('compilerSurface', {
              fields: [
                'aliasRemapping',
                'aliasToCollectionId',
                'collectionId',
                'pipeline',
                'sourceWhereClauses',
                'valueIdentity',
              ].filter((field) => field in surface),
              identityMethods: [
                'equality',
                'exact',
                'serializeEquality',
              ].filter(
                (field) =>
                  typeof Reflect.get(identity ?? {}, field) === 'function',
              ),
              mapped: aliases?.items === collection.id,
              remapping:
                remapping !== undefined && Object.keys(remapping).length === 0,
              filters: surface.sourceWhereClauses instanceof Map,
            })
            const { pipeline } = result
            pipeline.pipe(
              output((message) => {
                for (const [[, [value]], weight] of message.getInner()) {
                  for (let copy = 0; copy < weight; copy++) ids.push(value.id)
                }
              }),
            )
            graph.finalize()
            input.sendData([[[row.id, row], 1]])
            graph.run()
          } else if (first === 'live query') {
            const live = createLiveQueryCollection({
              query: new BaseQueryBuilder(plan),
            })
            try {
              await live.preload()
              ids = live.toArray.map((value) => Number(value.id))
            } finally {
              await live.cleanup()
            }
          } else {
            await collection.preload()
            const effect = createEffect({
              query: new BaseQueryBuilder(plan),
              onEnter: (event) => {
                ids.push(Number(event.value.id))
              },
            })
            await effect.dispose()
          }
          observe('queryRows', ids)
        } catch (error) {
          observe('queryRows', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
        readSingle()
      }
      const readSubscription = () =>
        log('subscription', () => {
          const ids: Array<number> = []
          const subscription = collection.subscribeChanges(
            (changes) => ids.push(...changes.map(({ value }) => value.id)),
            {
              includeInitialState: true,
              whereExpression: func<boolean>('not', [func('isNull', [single])]),
            },
          )
          subscription.unsubscribe()
          return ids
        })

      const readSnapshot = () =>
        log('snapshot', () => {
          const snapshot = collection.currentStateAsChanges({
            where: func<boolean>('not', [func('isNull', [single])]),
          })
          if (!Array.isArray(snapshot))
            throw new Error('Snapshot receiver returned no changes')
          return snapshot.map(({ value }) => value.id)
        })
      if (first === 'snapshot') {
        readSnapshot()
        readSubscription()
      } else {
        readSubscription()
        readSnapshot()
      }
      if (first === 'subscription' || first === 'snapshot') readSingle()
      if (first !== 'namespaced') readNamespaced()
      const built = eq(1, 1)
      const constructed =
        form === 'constructed' ? single : new IR.Func(name, [])
      observe(
        'prototype',
        built instanceof IR.Func &&
          Object.getPrototypeOf(built) === Object.getPrototypeOf(constructed),
      )
    } finally {
      await collection.cleanup()
    }
  },
  check(_history, trace, expected) {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const actual = trace.find((entry) => entry.checkpoint === checkpoint)
      const mismatch = differs(
        checkpoint,
        'cold public Function IR',
        actual?.value,
        value,
      )
      if (mismatch) return mismatch
    }
    return pass
  },
})
