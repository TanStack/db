import { isDeepStrictEqual } from 'node:util'

/**
 * Builds a fast-check unmapper for `arb.map(build, unmapping(build, source))`,
 * so fast-check can shrink a constructed value. It reads the source back and
 * throws unless `build` rebuilds exactly that value, which marks the value as
 * another branch's.
 */
export function unmapping<TSource, TValue>(
  build: (source: TSource) => TValue,
  source: (value: TValue) => TSource,
): (value: unknown) => TSource {
  return (value) => {
    const recovered = source(value as TValue)
    if (!isDeepStrictEqual(build(recovered), value))
      throw new Error(`another branch draws this value`)
    return recovered
  }
}
