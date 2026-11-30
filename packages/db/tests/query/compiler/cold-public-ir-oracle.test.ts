// @vitest-environment node
import { vi } from 'vitest'
import { differs, oracleProperty, pass } from '../../oracle-config.js'
import type { BasicExpression, Func, PropRef } from '../../../src/query/ir.js'

/**
 * Public expressions built by hand carry the same function names as the
 * expression builders. Compiling one in a fresh module context cannot depend
 * on which builder functions another query happened to call first.
 *
 * Each history supplies primitive operands for one supported function. The
 * reference's direct calculation is independent of the evaluator registry.
 * The driver uses either the public IR classes or the structural nodes a
 * receiver gets after transport. Either public evaluator can be the first
 * entry for received IR. A subscription receives constructed IR directly or
 * a structural expression already admitted by a public compiler.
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
const functionCases = [
  ...rawFunctionCases(1, 'AbC'),
  ...rawFunctionCases(2, 'abc'),
  ...rawFunctionCases(3, 'Ë'),
]
const coldRawHistories = functionCases.flatMap((history) => [
  { ...history, form: 'constructed' as const, first: 'subscription' as const },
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
const histories = [...coldRawHistories, ...dateHistories]
type ColdRawHistory = (typeof histories)[number]

const reachState = (history: ColdRawHistory) =>
  'dates' in history
    ? `date coercion ${history.name}`
    : `${history.form} ${history.first} ${history.name}`

oracleProperty({
  id: 'evaluators.cold-public-ir',
  law: {
    statement:
      'Public built-in function expressions compile before any builder function runs.',
    authority:
      'The public IR.Func and compiler exports, and the SubscribeChangesOptions.whereExpression contract.',
    limits:
      'All built-in scalar opcodes and three primitive inputs each, through constructed and structural IR. Also checks native Date coercion order for relational operators.',
  },
  owns: [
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
    prototype: true,
    // Native relational comparison reads the left operand before the right.
    ...('dates' in history && { coercion: [0, 1] }),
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
    if (first !== 'subscription') readSingle()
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
            whereExpression: func<boolean>('not', [func('isNull', [single])]),
          },
        )
        subscription.unsubscribe()
        return ids
      })
      if (first === 'subscription') readSingle()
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
