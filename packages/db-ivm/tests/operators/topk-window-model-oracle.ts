import type { PipedOperator } from '../../src/types.js'
import type { TopKWithFractionalIndexOptions } from '../../src/operators/topKWithFractionalIndex.js'

// The raw-row receiving paths of the shared window law use no sort-key cache.
export type RowTopKFactory = <K extends string | number, T>(
  comparator: (a: T, b: T) => number,
  options?: TopKWithFractionalIndexOptions<K, T>,
) => PipedOperator<[K, T], [K, [T, string]]>

// The typed key domain and the window selection model of the top-K support
// window oracle. The law, grammars, production drivers, and checks are in
// topk-support-window-oracle.test.ts; topk-support-window-calibration.test.ts
// feeds the model's answers to the signed-output checker. This module
// registers no tests and has no side effects.

export const keys = [1, `1`, 2, `2`, `a`] as const
export const orderedKeys = [`1`, `2`, `a`, 1, 2] as const
export type Key = (typeof keys)[number]
export type Window = { offset: number; limit: number }

// Selection is a predicate on each installed row's rank. It never enumerates
// absent ranks or adds offset and width, so large bounds cannot corrupt the
// reference through floating-point addition. Authored offset and width remain
// independent: a later partial move must retain the other exact bound.
export function selectedWindowKeys<K>(
  present: ReadonlyArray<K>,
  window: Window,
) {
  return present.filter(
    (_, rank) => rank >= window.offset && rank - window.offset < window.limit,
  )
}

// Five-slot instances of the same key-support law. Slot order is the independent
// reference: strings follow UTF-16 code-unit order before numbers; numeric NaN
// follows every other number, and signed zero denotes one Map key. These rules
// come from the established key-order contract (utils.test.ts), #957's row-key
// tie rule, and #1956's NaN-key identity contract. No production comparator is
// used to construct the expected orders. Unicode pairs keep canonical-equivalent
// text distinct and include astral characters and lone surrogates.
export const specialKeyDomains = [
  {
    name: `numeric positive zero`,
    keys: [Number.NaN, Infinity, 0, -Infinity, -1],
    orderedSlots: [3, 4, 2, 1, 0],
  },
  {
    name: `numeric negative zero`,
    keys: [Number.NaN, Infinity, -0, -Infinity, -1],
    orderedSlots: [3, 4, 2, 1, 0],
  },
  {
    name: `Unicode accents`,
    keys: [`\u00e9`, `e\u0301`, `\ud83d\ude00`, `\u0000`, ``],
    orderedSlots: [4, 3, 1, 0, 2],
  },
  {
    name: `Unicode surrogates`,
    keys: [`\udc00`, `\ud800\udc00`, `\ud800`, `\ue000`, `\ud83d\ude00`],
    orderedSlots: [2, 1, 4, 0, 3],
  },
  {
    name: `mixed scalar`,
    keys: [`NaN`, Number.NaN, `1`, 1, -Infinity],
    orderedSlots: [2, 0, 4, 3, 1],
  },
] as const
