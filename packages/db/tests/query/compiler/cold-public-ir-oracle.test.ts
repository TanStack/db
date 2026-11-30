// @vitest-environment node
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../../oracle-config.js'

/**
 * Public expressions built by hand carry the same function names as the
 * expression builders. Compiling one in a fresh module context cannot depend
 * on which builder functions another query happened to call first.
 *
 * Each history supplies primitive operands for one supported function. The
 * reference's direct calculation is independent of the evaluator registry.
 * The driver constructs public IR using row references, compiles it in both
 * evaluator modes, and supplies the same expression to a public subscription.
 */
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
const coldRawHistories = [
  ...rawFunctionCases(1, 'AbC'),
  ...rawFunctionCases(2, 'abc'),
  ...rawFunctionCases(3, 'Ë'),
]
type ColdRawHistory = (typeof coldRawHistories)[number]

oracleProperty({
  id: 'evaluators.cold-public-ir',
  law: {
    statement:
      'Public built-in function expressions compile before any builder function runs.',
    authority:
      'The public IR.Func and compiler exports, and the SubscribeChangesOptions.whereExpression contract.',
    limits:
      'All built-in scalar opcodes and three primitive inputs each. Does not judge broader SQL coercion or arbitrary serialization.',
  },
  owns: [
    'src/query/compiler/evaluators.ts#compileExpression',
    'src/query/compiler/evaluators.ts#compileSingleRowExpression',
  ],
  histories: {
    enumerated: coldRawHistories,
    states: rawFunctionCases(1, '').map(({ name }) => name),
  },
  model: ({ expected }: ColdRawHistory) => ({
    single: expected,
    namespaced: expected,
    subscription: expected === null ? [] : [1],
    prototype: true,
  }),
  async driver(history: ColdRawHistory, observe) {
    vi.resetModules()
    const {
      IR,
      compileExpression: compileNamespaced,
      compileSingleRowExpression,
      createCollection,
      eq,
      localOnlyCollectionOptions,
    } = await import('../../../src/index.js')
    const { name, args } = history
    const row = { id: 1, args }
    const expr = (prefix: Array<string>) =>
      new IR.Func(
        name,
        args.map(
          (_argument, index) =>
            new IR.PropRef([...prefix, 'args', String(index)]),
        ),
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
    observe('reach', name)
    log('single', () => compileSingleRowExpression(single)(row))
    log('namespaced', () => compileNamespaced(expr(['items']))({ items: row }))
    const collection = createCollection(
      localOnlyCollectionOptions({
        getKey: (item) => item.id,
        initialData: [row],
      }),
    )
    try {
      log('subscription', () => {
        const ids: Array<number> = []
        const subscription = collection.subscribeChanges(
          (changes) => ids.push(...changes.map(({ value }) => value.id)),
          {
            includeInitialState: true,
            whereExpression: new IR.Func<boolean>('not', [
              new IR.Func('isNull', [single]),
            ]),
          },
        )
        subscription.unsubscribe()
        return ids
      })
      const built = eq(1, 1)
      observe(
        'prototype',
        built instanceof IR.Func &&
          Object.getPrototypeOf(built) === Object.getPrototypeOf(single),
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
