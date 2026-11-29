import { chunkedArrayPush } from './utils.js'
import { hash } from './hashing/index.js'

export type MultiSetArray<T> = Array<[T, number]>
export type KeyedData<T> = [key: string, value: T]

/**
 * A multiset of data.
 */
export class MultiSet<T> {
  #inner: MultiSetArray<T>

  constructor(data: MultiSetArray<T> = []) {
    this.#inner = data
  }

  toString(indent = false): string {
    return `MultiSet(${JSON.stringify(this.#inner, null, indent ? 2 : undefined)})`
  }

  toJSON(): string {
    return JSON.stringify(Array.from(this.getInner()))
  }

  static fromJSON<U>(json: string): MultiSet<U> {
    return new MultiSet(JSON.parse(json))
  }

  /**
   * Apply a function to all records in the collection.
   */
  map<U>(f: (data: T) => U): MultiSet<U> {
    const inner = this.#inner
    const len = inner.length
    const out = new Array<[U, number]>(len)
    for (let i = 0; i < len; i++) {
      const entry = inner[i]!
      out[i] = [f(entry[0]), entry[1]]
    }
    return new MultiSet(out)
  }

  /**
   * Filter out records for which a function f(record) evaluates to False.
   */
  filter(f: (data: T) => boolean): MultiSet<T> {
    const inner = this.#inner
    const out: MultiSetArray<T> = []
    for (let i = 0; i < inner.length; i++) {
      const entry = inner[i]!
      if (f(entry[0])) out.push(entry)
    }
    return new MultiSet(out)
  }

  /**
   * Negate all multiplicities in the collection.
   */
  negate(): MultiSet<T> {
    const inner = this.#inner
    const len = inner.length
    const out = new Array<[T, number]>(len)
    for (let i = 0; i < len; i++) {
      const entry = inner[i]!
      out[i] = [entry[0], -entry[1]]
    }
    return new MultiSet(out)
  }

  /**
   * Concatenate two collections together.
   */
  concat(other: MultiSet<T>): MultiSet<T> {
    const out: MultiSetArray<T> = []
    chunkedArrayPush(out, this.#inner)
    chunkedArrayPush(out, other.getInner())
    return new MultiSet(out)
  }

  /**
   * Produce as output a collection that is logically equivalent to the input
   * but which combines identical instances of the same record into one
   * (record, multiplicity) pair.
   *
   * Record identity depends on the shape of the whole multiset:
   *
   * - Keyed: every record is a `[key, value]` pair with a string or number
   *   key. Keys and primitive values compare by value, and object values by
   *   reference. A value that is an array of length 2 is a join tuple, and
   *   its two elements compare by the same rule.
   * - Unkeyed, one primitive type: every record is a string, or every record
   *   is a number. Records compare as `Map` keys do, and a `-0` record is
   *   returned as `0`.
   * - Otherwise, records compare by structure (`hash`).
   *
   * Each identity keeps its first record in input order with the summed
   * multiplicity. Identities whose sum is zero are dropped. The input is not
   * changed.
   */
  consolidate(): MultiSet<T> {
    // Development-only oracle probes read this. The published build removes
    // this guard and its probes (scripts/strip-oracle-probes.mjs). A bundler
    // that sets NODE_ENV and bundles these sources folds it to `false` and
    // removes them; the typeof check keeps an unbundled module from throwing
    // where `process` does not exist.
    const probing =
      typeof process === `undefined`
        ? false
        : process.env.NODE_ENV !== `production`
    const inner = this.#inner
    // Keyed multisets hold [string | number key, value] pairs. Their values are
    // compared by reference, which avoids hashing. Join tuples (values of
    // length 2) are unpacked so ['A', null] and [null, 'X'] stay distinct.
    const keyed = inner.every(
      ([data]) =>
        Array.isArray(data) &&
        data.length === 2 &&
        (typeof data[0] === `string` || typeof data[0] === `number`),
    )
    // Development-only oracle probe; a production build removes it.
    probing &&
      (
        globalThis as {
          __oracleProbe?: (name: string, condition: unknown) => void
        }
      ).__oracleProbe?.(`db-ivm#keyed-identity`, keyed)
    if (keyed) return consolidateKeyed(inner)

    // Unkeyed data of a single primitive type is its own identity, and the
    // result holds the Map key, so -0 becomes 0. Anything else is compared
    // structurally by hash.
    let primitiveType: string | undefined
    const requireHash = inner.some(([data]) => {
      const type = typeof data
      if (type !== `string` && type !== `number`) return true
      primitiveType ??= type
      return type !== primitiveType
    })
    probing &&
      (
        globalThis as {
          __oracleProbe?: (name: string, condition: unknown) => void
        }
      ).__oracleProbe?.(`db-ivm#primitive-identity`, !requireHash)
    if (!requireHash) return consolidateBy(inner, (data) => data, true)
    probing &&
      (
        globalThis as {
          __oracleProbe?: (name: string, condition: unknown) => void
        }
      ).__oracleProbe?.(`db-ivm#structural-identity`, true)
    // The pairs-without-key scan runs only in development builds, where the
    // probe's condition is evaluated.
    probing &&
      (
        globalThis as {
          __oracleProbe?: (name: string, condition: unknown) => void
        }
      ).__oracleProbe?.(
        `db-ivm#only-pairs-without-key`,
        inner.every(
          ([data]) =>
            Array.isArray(data) &&
            data.length === 2 &&
            !(typeof data[0] === `string` || typeof data[0] === `number`),
        ),
      )
    return consolidateBy(inner, hash)
  }

  extend(other: MultiSet<T> | MultiSetArray<T>): void {
    const otherArray = other instanceof MultiSet ? other.getInner() : other
    chunkedArrayPush(this.#inner, otherArray)
  }

  add(item: T, multiplicity: number): void {
    if (multiplicity !== 0) {
      this.#inner.push([item, multiplicity])
    }
  }

  getInner(): MultiSetArray<T> {
    return this.#inner
  }
}

/**
 * Consolidates `[key, value]` records. `Map` keys compare by SameValueZero,
 * which is the identity the keyed rule asks for: primitives by value (`-0`
 * equals `0`, `NaN` equals `NaN`) and objects by reference. A join tuple is
 * looked up element by element, and leaves and tuples use separate maps.
 */
function consolidateKeyed<T>(inner: MultiSetArray<T>): MultiSet<T> {
  // Read by this function's development-only oracle probes, as above.
  const probing =
    typeof process === `undefined`
      ? false
      : process.env.NODE_ENV !== `production`
  const leaves = new Map<unknown, Map<unknown, [T, number]>>()
  const tuples = new Map<unknown, Map<unknown, Map<unknown, [T, number]>>>()
  const entries: MultiSetArray<T> = []
  for (const [data, multiplicity] of inner) {
    const [key, value] = data as [string | number, unknown]
    let entry: [T, number] | undefined
    if (Array.isArray(value) && value.length === 2) {
      let byFirst = tuples.get(key)
      if (!byFirst) tuples.set(key, (byFirst = new Map()))
      let bySecond = byFirst.get(value[0])
      if (!bySecond) byFirst.set(value[0], (bySecond = new Map()))
      entry = bySecond.get(value[1])
      // Development-only oracle probes; a production build removes them.
      // They mark two declared states of the consolidation oracle: a merge on
      // any path (`records merged`) and a merge of join tuples (`join tuples
      // merged`), so a merge of join tuples enters both.
      probing &&
        (
          globalThis as {
            __oracleProbe?: (name: string, condition: unknown) => void
          }
        ).__oracleProbe?.(`db-ivm#records-merged`, entry !== undefined)
      probing &&
        (
          globalThis as {
            __oracleProbe?: (name: string, condition: unknown) => void
          }
        ).__oracleProbe?.(`db-ivm#join-tuples-merged`, entry !== undefined)
      if (!entry) {
        bySecond.set(value[1], (entry = [data, 0]))
        entries.push(entry)
      }
    } else {
      let byValue = leaves.get(key)
      if (!byValue) leaves.set(key, (byValue = new Map()))
      entry = byValue.get(value)
      probing &&
        (
          globalThis as {
            __oracleProbe?: (name: string, condition: unknown) => void
          }
        ).__oracleProbe?.(`db-ivm#records-merged`, entry !== undefined)
      if (!entry) {
        byValue.set(value, (entry = [data, 0]))
        entries.push(entry)
      }
    }
    entry[1] += multiplicity
  }
  return new MultiSet(entries.filter(([, multiplicity]) => multiplicity !== 0))
}

/**
 * Sums multiplicities of records with the same identity, keeping the first
 * record seen for each identity (or its Map key, which writes -0 as 0, when
 * `keepIdentity` is set) and dropping records whose sum is zero.
 */
function consolidateBy<T>(
  inner: MultiSetArray<T>,
  identityOf: (data: T) => unknown,
  keepIdentity = false,
): MultiSet<T> {
  // Read by this function's development-only oracle probes, as above.
  const probing =
    typeof process === `undefined`
      ? false
      : process.env.NODE_ENV !== `production`
  const consolidated = new Map<unknown, [T, number]>()
  for (const [data, multiplicity] of inner) {
    const identity = identityOf(data)
    const entry = consolidated.get(identity)
    // Development-only oracle probe; a production build removes it.
    probing &&
      (
        globalThis as {
          __oracleProbe?: (name: string, condition: unknown) => void
        }
      ).__oracleProbe?.(`db-ivm#records-merged`, entry !== undefined)
    if (entry) entry[1] += multiplicity
    else consolidated.set(identity, [data, multiplicity])
  }
  const result: MultiSetArray<T> = []
  for (const [identity, [data, multiplicity]] of consolidated) {
    if (multiplicity !== 0)
      result.push([keepIdentity ? (identity as T) : data, multiplicity])
  }
  return new MultiSet(result)
}
