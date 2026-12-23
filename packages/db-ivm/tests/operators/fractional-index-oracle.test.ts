/**
 * This oracle owns the fractional key that `generateKeyBetween` returns for
 * two bounds, checked on its return value or throw. It owns
 * `src/operators/fractional-index.ts`.
 *
 * ```ts
 * generateKeyBetween(a, b)       // → the key the former fractional-indexing package returns, when a < b or a bound is open
 * generateKeyBetween(null, null) // → the former package's key for the open interval
 * generateKeyBetween('a1', 'a0') // → throws, as for any equal or reversed bounds
 * ```
 *
 * A fractional key lies strictly between its two bounds. Equal or reversed
 * bounds contradict that request and must throw before returning a key.
 * The former fractional-indexing dependency supplies the default-alphabet
 * compatibility reference. The inequality itself supplies the invalid-bound
 * judgment, independently of either implementation.
 *
 * This finite grammar crosses integer carries, fractional tails, open bounds,
 * equal bounds and reversed bounds. It does not promise custom alphabets or
 * validate arbitrary malformed strings. Each history observes one call at its
 * return/throw boundary; no TopK internal state supplies the expected result.
 */
import { generateKeyBetween as reference } from 'fractional-indexing'
import { generateKeyBetween } from '../../src/operators/fractional-index.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../../db/tests/oracle-config.js'

const bounds = [
  null,
  'Zy',
  'Zz',
  'ZzV',
  'a0',
  'a0G',
  'a0V',
  'a0l',
  'a1',
  'aZ',
  'az',
  'b00',
  'b01',
]
const histories = bounds.flatMap((a) => bounds.map((b) => ({ a, b })))
function state({ a, b }: (typeof histories)[number]) {
  return a === null
    ? b === null
      ? 'open interval'
      : 'open left'
    : b === null
      ? 'open right'
      : a === b
        ? 'equal bounds'
        : a > b
          ? 'reversed bounds'
          : 'strict interval'
}
oracleProperty({
  id: 'ivm.fractional-key-bounds',
  law: {
    statement:
      'Fractional indexing preserves the former default-alphabet keys for valid bounds and rejects equal or reversed bounds.',
    authority:
      'The replaced fractional-indexing generateKeyBetween contract and the internal helper promise to return a key strictly between its bounds.',
    limits:
      'Thirteen open/integer/fractional bounds, all 169 pairs. Default alphabet only, no malformed keys, custom alphabets or TopK invariant reach claim.',
  },
  owns: ['src/operators/fractional-index.ts'],
  histories: {
    enumerated: histories,
    states: [
      'open interval',
      'open left',
      'open right',
      'equal bounds',
      'reversed bounds',
      'strict interval',
    ],
  },
  model: ({ a, b }) =>
    a !== null && b !== null && a >= b
      ? { error: true }
      : { key: reference(a, b) },
  driver(history, observe) {
    observe('reach', state(history))
    try {
      observe('outcome', { key: generateKeyBetween(history.a, history.b) })
    } catch {
      observe('outcome', { error: true })
    }
  },
  check(_history, trace, expected) {
    return (
      differs(
        'outcome',
        'fractional bounds',
        trace.find((entry) => entry.checkpoint === 'outcome')?.value,
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects a different key for the fully open interval',
      history: { enumerated: 0 },
      law: 'fractional bounds',
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'outcome'
            ? { ...entry, value: { key: 'a1' } }
            : entry,
        ),
    },
  ],
})
