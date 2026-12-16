import { MurmurHashStream, getSymbolIdentity, randomHash } from './murmur.js'
import { isTemporal } from './temporal.js'
import type { Hasher } from './murmur.js'

/*
 * Implementation of structural hashing based on the Composites polyfill implementation:
 * https://github.com/tc39/proposal-composites
 */

const TRUE = randomHash()
const FALSE = randomHash()
const UNDEFINED = randomHash()
const KEY = randomHash()
const FUNCTIONS = randomHash()
// Identity is distinct even if two random hash values happen to collide.
const DATE_MARKER = { hash: randomHash() }
const REGEXP_MARKER = { hash: randomHash() }
const OBJECT_MARKER = { hash: randomHash() }
const ARRAY_MARKER = { hash: randomHash() }
const MAP_MARKER = { hash: randomHash() }
const SET_MARKER = { hash: randomHash() }
const UINT8ARRAY_MARKER = { hash: randomHash() }
const TEMPORAL_MARKER = { hash: randomHash() }
// Bound structural recursion and value visits. Shared acyclic subtrees are
// cached; cycles are rejected rather than given context-dependent hashes.
const MAX_STRUCTURAL_HASH_WORK = 1_000_000
const MAX_STRUCTURAL_HASH_DEPTH = 768

// Maximum byte length for Uint8Arrays to hash by content instead of reference
// Arrays smaller than this will be hashed by content, allowing proper equality comparisons
// for small arrays like ULIDs (16 bytes) while still avoiding performance costs for large arrays
const UINT8ARRAY_CONTENT_HASH_THRESHOLD = 128

const hashCache = new WeakMap<object, number>()
const referenceValues = new WeakSet<object>()

/** @internal Register a mutable handle before it enters a structural value. */
export function registerOpaqueHash(value: object): void {
  cachedReferenceHash(value)
}

type HashContext = {
  activeObjects: Set<object>
  work: number
  pendingHashes: Map<object, number>
}

export function hash(input: any): number {
  const hasher = new MurmurHashStream()
  updateHasher(hasher, input)
  return hasher.digest()
}

function hashObject(input: object, context: HashContext): number {
  if (context.activeObjects.size >= MAX_STRUCTURAL_HASH_DEPTH) {
    throw new RangeError(
      `Value is too complex to hash safely: structural depth`,
    )
  }

  context.activeObjects.add(input)

  let valueHash: number | undefined
  try {
    const [marker, header, body] = objectParts(input)
    const hasher = new MurmurHashStream()
    hasher.update(marker.hash)
    // Header values of a type with a body (array length, RegExp fields)
    // count toward the work cap; Date, binary, and Temporal headers do not.
    // Equality compares headers with ===, so a plain object held as a RegExp
    // lastIndex equals only itself, which no structural digest can mirror:
    // refuse it rather than hash it as equal to another object.
    for (const value of header)
      if (!body) hasher.update(value as string | number)
      else if (value !== null && typeof value === `object`)
        throw new TypeError(`Cannot hash a RegExp whose lastIndex is an object`)
      else updateHasher(hasher, value, context)
    if (body) {
      // String keys in UTF-16 code-unit order, then enumerable symbol keys by
      // identity. Code-unit order is total; locale collation can rank two
      // distinct keys as equal and leave their insertion order in the hash.
      const keys: Array<string | symbol> = Object.keys(body)
      // A dense array with no other keys lists its indices in one order for
      // every equal array: integer keys come first, so the last key is the
      // last index. Anything else sorts.
      const denseArray =
        Array.isArray(body) &&
        keys.length === body.length &&
        (keys.length === 0 || keys[keys.length - 1] === String(body.length - 1))
      if (!denseArray) keys.sort()
      keys.push(
        ...enumerableSymbols(body).sort(
          (left, right) => getSymbolIdentity(left) - getSymbolIdentity(right),
        ),
      )
      for (const key of keys) {
        hasher.update(KEY)
        hasher.update(key)
        updateHasher(hasher, body[key as keyof typeof body], context)
      }
    }
    valueHash = hasher.digest()
  } finally {
    context.activeObjects.delete(input)
  }

  context.pendingHashes.set(input, valueHash)
  return valueHash
}

/**
 * The one type dispatch shared by structural hashing and equality: a type
 * marker, primitive header values, and an optional object whose enumerable
 * own properties are compared structurally.
 */
type ObjectParts = [
  marker: Readonly<{ hash: number }>,
  // A RegExp `lastIndex` can hold any value; the other headers are strings
  // or numbers.
  header: ReadonlyArray<unknown>,
  body?: object,
]

function objectParts(input: object): ObjectParts {
  // Rows are mostly plain arrays and plain objects. Neither prototype passes
  // any test in this block, so they skip it.
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Array.prototype && prototype !== Object.prototype) {
    if (input instanceof Date) {
      const time = input.getTime()
      // Invalid dates are equal to each other; headers compare with `===`.
      return [DATE_MARKER, [Number.isNaN(time) ? `invalid` : time]]
    }
    if (isBinaryValue(input))
      return [
        UINT8ARRAY_MARKER,
        [String.fromCharCode.apply(null, input as unknown as Array<number>)],
      ]
    if (isTemporal(input))
      return [TEMPORAL_MARKER, [input[Symbol.toStringTag], input.toString()]]
    if (input instanceof RegExp)
      return [
        REGEXP_MARKER,
        [input.source, input.flags, input.lastIndex],
        input,
      ]
    if (input instanceof Map) return [MAP_MARKER, [], [...input.entries()]]
    if (input instanceof Set) return [SET_MARKER, [], [...input.values()]]
  }
  return input instanceof Array
    ? [ARRAY_MARKER, [input.length], input]
    : [OBJECT_MARKER, [], input]
}

function updateHasher(
  hasher: Hasher,
  input: unknown,
  context?: HashContext,
): void {
  if (context && ++context.work > MAX_STRUCTURAL_HASH_WORK) {
    throw new RangeError(`Value is too complex to hash safely: structural work`)
  }
  // `null` contributes nothing. The `KEY` separator before each key delimits
  // an empty contribution, and `undefined` has its marker, so the two stay
  // apart; without the separator, `{a: null, b: null}` would hash like
  // `{a: 'b'}`.
  if (input === null) return
  switch (typeof input) {
    case `undefined`:
      hasher.update(UNDEFINED)
      return
    case `boolean`:
      hasher.update(input ? TRUE : FALSE)
      return
    case `number`:
      // Normalize NaNs and -0
      hasher.update(isNaN(input) ? NaN : input === 0 ? 0 : input)
      return
    case `bigint`:
    case `string`:
    case `symbol`:
      hasher.update(input)
      return
    case `object`:
      hasher.update(getCachedHash(input, context))
      return
    case `function`:
      // Functions are assigned a globally unique ID
      // and that ID is cached in the weak map
      hasher.update(cachedReferenceHash(input))
  }
}

function getCachedHash(input: object, context?: HashContext): number {
  // Active objects are neither cached nor pending, so the cycle check below
  // still sees every back-reference.
  const cached = hashCache.get(input) ?? context?.pendingHashes.get(input)
  if (cached !== undefined) return cached

  // Opaque leaves cannot contain structural back-references. Resolve them
  // before entering structural recursion, even when they have user properties.
  if (isReferenceHashedObject(input)) return cachedReferenceHash(input)

  if (context) {
    if (context.activeObjects.has(input)) {
      throw new TypeError(`Cannot hash cyclic structural values`)
    }
    return hashObject(input, context)
  }

  // Only an uncached structural root needs graph traversal state. Commit its
  // cache entries after success so a failed traversal cannot poison retries.
  const root: HashContext = {
    activeObjects: new Set(),
    work: 0,
    pendingHashes: new Map(),
  }
  const result = hashObject(input, root)
  for (const [object, valueHash] of root.pendingHashes) {
    hashCache.set(object, valueHash)
  }
  return result
}

function isReferenceHashedObject(input: object): boolean {
  return (
    referenceValues.has(input) ||
    (typeof File !== `undefined` && input instanceof File) ||
    (isBinaryValue(input) &&
      input.byteLength > UINT8ARRAY_CONTENT_HASH_THRESHOLD)
  )
}

// Buffer can come from another realm than Uint8Array (for example under jsdom).
function isBinaryValue(input: object): input is Uint8Array {
  return (
    (typeof Buffer !== `undefined` && input instanceof Buffer) ||
    input instanceof Uint8Array
  )
}

/** @internal Compare immutable structural values without computing a digest.
 * Pair memoization also permits cyclic values that structural hashing rejects.
 * Reference-valued leaves remain opaque, including registered mutable handles.
 */
export function equalHashValues(left: unknown, right: unknown): boolean {
  return compareHashValues(left, right)
}

function enumerableSymbols(value: object): Array<symbol> {
  const symbols = Object.getOwnPropertySymbols(value)
  if (symbols.length === 0) return symbols
  return symbols.filter((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  )
}

// Enumerable own string keys, then enumerable own symbol keys, in the order
// of `Reflect.ownKeys`. `Object.keys` lists the string keys natively.
function enumerableKeys(value: object): Array<PropertyKey> {
  const keys: Array<PropertyKey> = Object.keys(value)
  const symbols = Object.getOwnPropertySymbols(value)
  if (symbols.length > 0) {
    for (const sym of symbols) {
      if (Object.prototype.propertyIsEnumerable.call(value, sym)) keys.push(sym)
    }
  }
  return keys
}

// Allocate pair memoization and explicit work stack only when structural bodies
// need comparison; iterative traversal avoids JS call-stack overflow on deep
// values (including deep values whose hashes were cached bottom-up) while
// preserving lazy left-to-right property reads. With `signedZero`, it compares
// row values: a leaf tells -0 from 0. Headers still compare with `===`: core's
// row equality ignores a RegExp's `lastIndex`, so a change of only a header's
// zero sign never reaches here.
/** @internal */
export function compareHashValues(
  a: unknown,
  b: unknown,
  signedZero?: boolean,
): boolean {
  let compared: Map<object, Set<object>> | undefined
  // Each frame holds two bodies, the keys of each, and the position of the
  // next key to compare.
  let stack:
    | Array<[object, object, Array<PropertyKey>, Array<PropertyKey>, number]>
    | undefined
  let left = a
  let right = b

  for (;;) {
    // `Object.is` also makes NaN equal to NaN; row values tell -0 from 0.
    if (!((!signedZero && left === right) || Object.is(left, right))) {
      if (
        left === null ||
        right === null ||
        typeof left !== `object` ||
        typeof right !== `object` ||
        isReferenceHashedObject(left) ||
        isReferenceHashedObject(right) ||
        // Arrays from another realm take the object marker but keep this check.
        (Array.isArray(left) &&
          Array.isArray(right) &&
          left.length !== right.length)
      )
        return false

      // Revisited pairs close cycles and avoid expanding shared subtrees. Check
      // before objectParts copies Map or Set entries; record only pairs with a
      // body, after their markers and headers match.
      const peers = compared?.get(left)
      if (!peers?.has(right)) {
        const aProto = Object.getPrototypeOf(left)
        const bProto = Object.getPrototypeOf(right)
        let aBody: object | undefined
        let bBody: object | undefined
        if (
          (aProto === Object.prototype && bProto === Object.prototype) ||
          (aProto === Array.prototype &&
            bProto === Array.prototype &&
            (left as Array<unknown>).length ===
              (right as Array<unknown>).length)
        ) {
          aBody = left
          bBody = right
        } else {
          const [aMarker, aHeader, bodyA] = objectParts(left)
          const [bMarker, bHeader, bodyB] = objectParts(right)
          if (aMarker !== bMarker || aHeader.length !== bHeader.length)
            return false
          for (let i = 0; i < aHeader.length; i++) {
            if (aHeader[i] !== bHeader[i]) return false
          }
          aBody = bodyA
          bBody = bodyB
        }

        if (aBody) {
          // Once a traversal has descended, record every visited body pair so
          // shared sibling subtrees are compared at most once. Top-level flat
          // objects still avoid allocating `compared`.
          if (compared) {
            if (peers) peers.add(right)
            else compared.set(left, new Set([right]))
          }
          const aKeys = enumerableKeys(aBody)
          const bKeys = enumerableKeys(bBody!)
          if (aKeys.length !== bKeys.length) return false
          if (aKeys.length > 0) {
            // Fast scan flat primitive/same-ref fields inline without
            // allocating cycle maps or pushing stack frames unless a nested
            // differing object pair is reached.
            let i = 0
            let nestedLeft: unknown
            let nestedRight: unknown
            let foundNested = false
            for (; i < aKeys.length; i++) {
              const key = aKeys[i]!
              if (!Object.prototype.propertyIsEnumerable.call(bBody, key))
                return false
              const lv = (aBody as Record<PropertyKey, unknown>)[key]
              const rv = (bBody as Record<PropertyKey, unknown>)[key]
              if ((!signedZero && lv === rv) || Object.is(lv, rv)) continue
              if (
                lv === null ||
                rv === null ||
                typeof lv !== `object` ||
                typeof rv !== `object`
              )
                return false
              nestedLeft = lv
              nestedRight = rv
              foundNested = true
              i++
              break
            }
            if (foundNested) {
              if (!compared) {
                ;(compared = new Map()).set(left, new Set([right]))
              }
              if (i < aKeys.length) {
                ;(stack ??= []).push([aBody, bBody!, aKeys, bKeys, i])
              }
              left = nestedLeft
              right = nestedRight
              continue
            }
          }
        }
      }
    }

    const frame = stack?.at(-1)
    if (!frame) return true
    const [aBody, bBody, keys, bKeys] = frame
    let pos = frame[4]
    let nextLeft: unknown
    let nextRight: unknown
    let foundNested = false
    while (pos < keys.length) {
      const key = keys[pos]!
      if (
        bKeys[pos] !== key &&
        !Object.prototype.propertyIsEnumerable.call(bBody, key)
      )
        return false
      pos++
      const lv = (aBody as Record<PropertyKey, unknown>)[key]
      const rv = (bBody as Record<PropertyKey, unknown>)[key]
      if ((!signedZero && lv === rv) || Object.is(lv, rv)) continue
      if (
        lv === null ||
        rv === null ||
        typeof lv !== `object` ||
        typeof rv !== `object`
      )
        return false
      nextLeft = lv
      nextRight = rv
      foundNested = true
      break
    }
    frame[4] = pos
    if (pos >= keys.length) stack!.pop()
    if (!foundNested) {
      left = right = undefined
      continue
    }
    left = nextLeft
    right = nextRight
  }
}

let nextRefId = 1
function cachedReferenceHash(fn: object): number {
  let valueHash = hashCache.get(fn)
  if (valueHash === undefined) {
    valueHash = nextRefId ^ FUNCTIONS
    nextRefId++
    hashCache.set(fn, valueHash)
    referenceValues.add(fn)
  }
  return valueHash
}

// One punctuation tag per objectParts marker, so values of different kinds
// never share an identity (and no tag reads as an identifier in this source).
const MARKER_TAGS = new Map<{ hash: number }, string>([
  [ARRAY_MARKER, `[`],
  [OBJECT_MARKER, `{`],
  [DATE_MARKER, `<`],
  [REGEXP_MARKER, `/`],
  [MAP_MARKER, `&`],
  [SET_MARKER, `*`],
  [UINT8ARRAY_MARKER, `^`],
  [TEMPORAL_MARKER, `?`],
])

// Nesting a structural identity follows: a min or max input is an array of
// exact keys, and an exact key can hold a reference tuple.
const MAX_IDENTITY_DEPTH = 4

/**
 * @internal An exact identity string for a value, or undefined when it has
 * no cheap one. Two values that `equalHashValues` treats as equal get the
 * same result, both undefined or one string; two that it treats as different
 * never share a string. The decision uses only what equalHashValues reads:
 * the type, the `objectParts` marker and headers, and enumerable own keys. groupBy uses it
 * to merge equal contributions without hashing them.
 */
export function structuralIdentity(
  value: unknown,
  depth = 0,
): string | undefined {
  switch (typeof value) {
    case `number`:
      // The hash treats -0 as 0 and every NaN as one value.
      return `#${value === 0 ? 0 : value}`
    case `string`:
      return `"${value.length}:${value}`
    case `boolean`:
      return value ? `+` : `-`
    case `undefined`:
      return `~`
    case `bigint`:
      return `%${value}`
    case `symbol`:
      return `$${getSymbolIdentity(value)}`
    case `object`: {
      if (value === null) return `!`
      if (depth >= MAX_IDENTITY_DEPTH || isReferenceHashedObject(value))
        return undefined
      const [marker, header, body] = objectParts(value)
      // equalHashValues compares headers with ===: a NaN header is never
      // equal to another value's, and a non-primitive header (a RegExp's
      // `lastIndex` can hold any value) equals only itself. Neither gets an
      // identity.
      let head = MARKER_TAGS.get(marker)!
      for (const part of header) {
        if (
          Number.isNaN(part) ||
          (part !== null &&
            (typeof part === `object` || typeof part === `function`))
        )
          return undefined
        head += structuralIdentity(part)
      }
      if (!body) return head
      if (enumerableSymbols(body).length > 0) return undefined
      let parts = ``
      for (const key of Object.keys(body).sort()) {
        const part = structuralIdentity(
          (body as Record<string, unknown>)[key],
          depth + 1,
        )
        if (part === undefined) return undefined
        parts += `${key.length}:${key}=${part}|`
      }
      // An array's header is its length, so a hole differs from undefined.
      return `${head}:${parts.length}:${parts}`
    }
    default:
      return undefined
  }
}
