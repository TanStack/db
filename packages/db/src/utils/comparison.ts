import { durationFields, isTemporal, serializedClassValue } from '../utils'
import { getRuntimeReferenceIdentity } from '../query/runtime-reference-identity'
import { codedMessage, devBuild } from '../error-message'
import type { DurationFields } from '../utils'
import type { CompareOptions } from '../query/builder/types'

/**
 * Whether a value has no IEEE-754 natural order: `NaN`, or an invalid Date
 * (whose timestamp is `NaN`). The query engine follows PostgreSQL float
 * semantics for these values — they are all equal to one another and greater
 * than every other number — so the comparator and the WHERE evaluator treat
 * them explicitly instead of letting `NaN` compare unequal to everything
 * (which has no consistent order and cannot be indexed or sorted).
 */
export function isUnorderable(value: any): boolean {
  return (
    Number.isNaN(value) ||
    (value instanceof Date && Number.isNaN(value.getTime()))
  )
}

// The class of a non-null value: its `typeof` name, except that bigint,
// boolean and number are one numeric class, which orders by value. One name
// keeps the order total: `function` sorts between `boolean` and `number`.
const typeClass = (value: unknown): string => {
  const type = typeof value
  return type === `boolean` || type === `number` ? `bigint` : type
}

/**
 * Universal comparison function for all data types
 * Handles null/undefined, strings, arrays, dates, objects, and primitives
 * Sorts null/undefined values to the end that `opts.nulls` names
 *
 * Two non-null values of different kinds order by kind: the class of
 * `typeClass`, then the object kind of `indexObjectKind`. A Date orders as its timestamp
 * among numbers, and bigint, boolean and number order by value, as SQLite
 * and a paging provider do. A scan (`index` unset) and an index share this
 * rule, so a sort does not depend on whether an index serves it. They differ
 * only where a scan has no content order: two binary values, two Temporal
 * types. Within the kind `Object`, value classes come first and order by their
 * serialized value.
 *
 * See docs/guides/sorting.md for the comparison law and its scope.
 */
export const ascComparator = (
  a: any,
  b: any,
  opts: CompareOptions,
  index?: boolean,
): number => {
  // Two numbers need no other rule. Following PostgreSQL float semantics, NaN
  // equals itself and follows every other number, which keeps the order total.
  if (typeof a === `number` && typeof b === `number`)
    return a < b ? -1 : a > b ? 1 : +(a !== a) - +(b !== b)

  // If both values are strings, apply the configured string collation directly.
  if (typeof a === `string` && typeof b === `string`)
    return opts.stringSort === `custom`
      ? opts.compare(a, b)
      : opts.stringSort === `locale`
        ? a.localeCompare(b, opts.locale, opts.localeOptions)
        : a < b
          ? -1
          : a > b
            ? 1
            : 0

  // Handle null/undefined: two of them tie, and one of them takes the end
  // that `nulls` names.
  if (a == null || b == null)
    return a == b ? 0 : (a == null) === (opts.nulls === `first`) ? -1 : 1

  if (a instanceof Date || b instanceof Date) {
    // A Date orders as its timestamp: beside another Date, a number, or a
    // value of another kind. An invalid Date takes the place of NaN.
    return ascComparator(
      a instanceof Date ? a.getTime() : a,
      b instanceof Date ? b.getTime() : b,
      opts,
      index,
    )
  }

  const aType = typeClass(a)
  const bType = typeClass(b)

  // Values of different classes order by the class name. The numeric class
  // orders by value below.
  if (aType < bType) return -1
  if (aType > bType) return 1

  if (aType === `object`) {
    // if a and b are both arrays, compare them element by element
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        // An index orders each element as it orders a bare value.
        const result = ascComparator(a[i], b[i], opts, index)
        if (result !== 0) {
          return result
        }
      }
      // All elements are equal up to the minimum length
      return a.length - b.length
    }

    // Two Temporal values have a scan order only through
    // compareTemporalValues, which throws on two types. An index must store
    // every value, so it orders them by kind as it orders other objects.
    const temporal = isTemporal(a) && isTemporal(b)
    if (index || !temporal) {
      const aKind = indexObjectKind(a)
      const bKind = indexObjectKind(b)
      if (aKind < bKind) return -1
      if (aKind > bKind) return 1
      // Binary content and unordered Temporal values use their exact keys
      // for stable storage order.
      if (
        index &&
        (aKind === `Binary` ||
          aKind === `Temporal.Duration.calendar` ||
          aKind === `Temporal.PlainMonthDay`)
      )
        return compareValues(normalizeValue(a), normalizeValue(b))
      if (aKind === `Object`) {
        // Value classes order by their serialized value, before other objects
        // of this kind, so equal instances compare equal in sorts and tree
        // indexes.
        const aJSON = serializedClassValue(a)
        const bJSON = serializedClassValue(b)
        if (aJSON !== undefined || bJSON !== undefined) {
          if (aJSON === undefined) return 1
          if (bJSON === undefined) return -1
          return aJSON < bJSON ? -1 : aJSON > bJSON ? 1 : 0
        }
      }
    }
    if (temporal) return compareTemporalValues(a, b)
  }

  // References of one kind order by the runtime identity sequence, where a
  // reference equals itself.
  if (aType === `object` || aType === `symbol`)
    return getRuntimeReferenceIdentity(a)[2] - getRuntimeReferenceIdentity(b)[2]

  // For primitive values, use direct comparison. NaN follows a bigint or a
  // boolean as it follows a number.
  return a < b ? -1 : a > b ? 1 : +(a !== a) - +(b !== b)
}

/**
 * Descending comparator function for ordering values
 * Reverse the non-null order and keep the configured null placement.
 */
export const descComparator = (
  a: unknown,
  b: unknown,
  opts: CompareOptions,
  index?: boolean,
): number => {
  return a == null || b == null
    ? ascComparator(a, b, opts)
    : ascComparator(b, a, opts, index)
}

export function indexObjectKind(value: any): string {
  if (isUint8Array(value)) return `Binary`
  if (isTemporal(value)) {
    const tag = value[Symbol.toStringTag]
    const fields = value as unknown as DurationFields
    return tag === `Temporal.Duration` &&
      (fields.years || fields.months || fields.weeks)
      ? `Temporal.Duration.calendar`
      : tag
  }
  if (Array.isArray(value)) return `Array`
  return `Object`
}

export function makeComparator(
  opts: CompareOptions,
  scope: `values` | `index` = `values`,
): (a: any, b: any) => number {
  const compare = opts.direction === `asc` ? ascComparator : descComparator
  return (a, b) => compare(a, b, opts, scope === `index`)
}

/**
 * Wraps a user comparator so an index crashes on a result that cannot order
 * its storage, instead of silently misplacing rows.
 */
export function makeCheckedComparator(
  compareFn: (a: any, b: any) => number,
): (a: any, b: any) => number {
  return (a, b) => {
    const result: unknown = compareFn(a, b)
    if (typeof result !== `number` || Number.isNaN(result))
      throw new TypeError(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Index comparator must return a number, but returned ${String(result)}`
          : codedMessage(166, { result }),
      )
    return result
  }
}

/** Default comparator orders values in ascending order with nulls first and locale string comparison. */
export const defaultComparator = makeComparator({
  direction: `asc`,
  nulls: `first`,
  stringSort: `locale`,
})

/** Include host Buffers when the current realm has a different Uint8Array. */
export function isUint8Array(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (typeof Buffer !== `undefined` && value instanceof Buffer)
  )
}

const NORMALIZED_KEY_PREFIX = `\u0000tanstack-db:`
export function normalizedKey(kind: string, value: string): string {
  return `${NORMALIZED_KEY_PREFIX}${kind}:${value}`
}

const binaryKeys = new WeakMap<Uint8Array, string>()

function normalizeBinary(value: Uint8Array): string {
  const cached = binaryKeys.get(value)
  if (cached) return cached
  let bytes: string
  if (value.byteLength <= 8192) {
    bytes = String.fromCharCode.apply(null, value as unknown as Array<number>)
  } else {
    const chunks: Array<string> = []
    for (let index = 0; index < value.byteLength; index += 8192) {
      chunks.push(
        String.fromCharCode.apply(
          null,
          value.subarray(index, index + 8192) as unknown as Array<number>,
        ),
      )
    }
    bytes = chunks.join(``)
  }
  const key = normalizedKey(`binary`, bytes)
  binaryKeys.set(value, key)
  return key
}

/**
 * Normalize a value for comparison and Map key usage
 * Converts values that can't be directly compared or used as Map keys
 * into comparable primitive representations
 */
export function normalizeValue(value: any): any {
  if (typeof value === `string`) {
    return value.startsWith(NORMALIZED_KEY_PREFIX)
      ? normalizedKey(`string`, value)
      : value
  }

  if (typeof value !== `object` || value === null) {
    return value
  }

  if (value instanceof Date) {
    return value.getTime()
  }

  if (isTemporal(value)) {
    const tag = value[Symbol.toStringTag]
    if (tag === 'Temporal.Duration') {
      const fields = value as unknown as DurationFields
      return normalizedKey(
        tag,
        durationFields.map((field) => fields[field]).join(','),
      )
    }
    return normalizedKey(tag, value.toString())
  }

  // Normalize Uint8Arrays/Buffers to a string representation for Map key usage
  // This enables content-based equality for binary data like ULIDs
  if (isUint8Array(value)) {
    return normalizeBinary(value)
  }

  // A value class compares by its serialized value, in a namespace no plain
  // string or other normalized value occupies.
  const serialized = serializedClassValue(value)
  if (serialized !== undefined) {
    return normalizedKey(`toJSON`, serialized)
  }

  return value
}

/**
 * Compare values using the equality semantics used by Map keys.
 */
export function areSameValueZeroEqual(a: unknown, b: unknown): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}

/**
 * Compare two Temporal values of the same type, returning -1, 0, or 1.
 *
 * The tags check type agreement. Types without a static `.compare` (e.g.
 * `PlainMonthDay`) throw instead of using text order.
 *
 * Callers must ensure both arguments are Temporal objects; mixed types throw.
 */
export function compareTemporalValues(a: unknown, b: unknown): number {
  const aTag = (a as Record<symbol, unknown>)[Symbol.toStringTag]
  const bTag = (b as Record<symbol, unknown>)[Symbol.toStringTag]
  if (aTag !== bTag) {
    throw new TypeError(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Cannot order Temporal values of different types: ${aTag} vs ${bTag}`
        : codedMessage(167, { aTag, bTag }),
    )
  }
  const compare = (
    a as { constructor: { compare?: (x: unknown, y: unknown) => number } }
  ).constructor.compare
  if (typeof compare !== `function`) {
    throw new TypeError(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `${aTag} has no defined ordering`
        : codedMessage(168, { aTag }),
    )
  }
  return compare(a, b)
}

const VALUE_CLASS_ORDER: CompareOptions = {
  direction: `asc`,
  nulls: `first`,
  stringSort: `lexical`,
}

// Sorting orders objects of different kinds by reference, so a range ranks the
// kinds instead to stay one total order: Dates, Temporal values, then others.
function objectKind(value: object): number {
  return value instanceof Date ? 0 : isTemporal(value) ? 1 : 2
}

/**
 * Order two array elements as sorting does, or return `undefined` where sorting
 * would order them by reference. Query identity hashes plain objects by shape,
 * so a range ties two arrays from such an element on.
 */
function compareElements(
  a: unknown,
  b: unknown,
  visiting: Map<unknown, Set<unknown>>,
): number | undefined {
  if (a != null && b != null && !isUnorderable(a) && !isUnorderable(b)) {
    if (Array.isArray(a) || Array.isArray(b))
      return compareArrays(a, b, visiting)
    if (
      typeof a === `object` &&
      typeof b === `object` &&
      serializedClassValue(a) === undefined &&
      serializedClassValue(b) === undefined
    ) {
      const aKind = objectKind(a)
      const bKind = objectKind(b)
      if (aKind !== bKind) return aKind < bKind ? -1 : 1
      if (aKind === 2) return undefined
    }
    // Two symbols compare by identity, so they tie, as two plain objects do.
    if (typeof a === `symbol` && typeof b === `symbol`) return undefined
  }
  return Math.sign(ascComparator(a, b, VALUE_CLASS_ORDER))
}

/**
 * Order two values when at least one is an array: element by element, with a
 * shorter prefix first and an array after any value that is not an array
 * except a symbol, which sorting puts last.
 */
function compareArrays(
  a: unknown,
  b: unknown,
  visiting = new Map<unknown, Set<unknown>>(),
): number | undefined {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    if (typeof a === `symbol`) return 1
    if (typeof b === `symbol`) return -1
    return Array.isArray(a) ? 1 : -1
  }
  // Only this pair coming up again inside its own comparison is a cycle. An
  // array that both operands share at different depths is compared in full.
  let partners = visiting.get(a)
  if (partners === undefined) visiting.set(a, (partners = new Set()))
  if (partners.has(b)) return 0
  partners.add(b)
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const result = compareElements(a[index], b[index], visiting)
    if (result !== 0) return result
  }
  partners.delete(b)
  return Math.sign(a.length - b.length)
}

function isValueClass(value: unknown): boolean {
  return (
    typeof value === `object` &&
    value !== null &&
    serializedClassValue(value) !== undefined
  )
}

/**
 * Order two non-null values, returning -1, 0, or 1.
 *
 * Temporal types intentionally throw from `valueOf` to prevent silent
 * miscomparison via the native relational operators — delegate to
 * `compareTemporalValues` for them; two Temporal types throw, inside an array
 * as outside it, as they do in sorting. A value class uses the sort order, which
 * reads its serialized value: equal captures are one query, so a range must
 * not depend on `valueOf`. Arrays compare element by element in one order that
 * agrees with sorting, tying where sorting would read references. For
 * everything else (numbers, strings, Dates via `valueOf`, etc.) the native
 * operators do the right thing.
 *
 * Callers must handle null/undefined themselves — this helper assumes both
 * arguments are non-null.
 */
export function compareValues(a: unknown, b: unknown): number {
  if (isTemporal(a) && isTemporal(b)) {
    return compareTemporalValues(a, b)
  }
  if (Array.isArray(a) || Array.isArray(b)) return compareArrays(a, b) ?? 0
  if (isValueClass(a) || isValueClass(b)) {
    return Math.sign(ascComparator(a, b, VALUE_CLASS_ORDER))
  }
  return (a as any) < (b as any) ? -1 : (a as any) > (b as any) ? 1 : 0
}

/**
 * Compare two values for equality, with special handling for Uint8Arrays and Buffers
 */
export function areValuesEqual(a: any, b: any): boolean {
  // Fast path for reference equality.
  if (a === b) return true

  // Unlike non-binary values are unequal; binary values compare their content.
  if (!isUint8Array(a) || !isUint8Array(b) || a.byteLength !== b.byteLength)
    return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
