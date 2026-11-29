import { MurmurHashStream, getSymbolIdentity, randomHash } from './murmur.js'
import { isTemporal } from './temporal.js'
import type { Hasher } from './murmur.js'

/*
 * Implementation of structural hashing based on the Composites polyfill implementation:
 * https://github.com/tc39/proposal-composites
 */

const TRUE = randomHash()
const FALSE = randomHash()
const NULL = randomHash()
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

function hashBodyKeys(
  hasher: Hasher,
  body: object,
  context: HashContext,
  checkDenseArray: boolean,
): void {
  // String keys in UTF-16 code-unit order, then enumerable symbol keys by
  // identity. Code-unit order is total; locale collation can rank two
  // distinct keys as equal and leave their insertion order in the hash.
  const keys = Object.keys(body)
  // A dense array with no other keys lists its indices in one order for
  // every equal array: integer keys come first, so the last key is the
  // last index. Anything else sorts.
  const denseArray =
    checkDenseArray &&
    Array.isArray(body) &&
    keys.length === body.length &&
    (keys.length === 0 || keys[keys.length - 1] === String(body.length - 1))
  if (!denseArray && keys.length > 1) {
    let sorted = true
    for (let i = 1; i < keys.length; i++) {
      if (keys[i - 1]! > keys[i]!) {
        sorted = false
        break
      }
    }
    if (!sorted) keys.sort()
  }
  const record = body as Record<PropertyKey, unknown>
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    hasher.update(KEY)
    hasher.update(key)
    updateHasher(hasher, record[key], context)
  }
  const symbols = Object.getOwnPropertySymbols(body)
  if (symbols.length > 0) {
    const enumSymbols = symbols.filter((key) =>
      Object.prototype.propertyIsEnumerable.call(body, key),
    )
    if (enumSymbols.length > 1) {
      enumSymbols.sort(
        (left, right) => getSymbolIdentity(left) - getSymbolIdentity(right),
      )
    }
    for (let i = 0; i < enumSymbols.length; i++) {
      const sym = enumSymbols[i]!
      hasher.update(KEY)
      hasher.update(sym)
      updateHasher(hasher, record[sym], context)
    }
  }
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
    const proto = Object.getPrototypeOf(input)
    const hasher = new MurmurHashStream()
    if (proto === Object.prototype || proto === null) {
      hasher.update(OBJECT_MARKER.hash)
      hashBodyKeys(hasher, input, context, false)
    } else {
      const [marker, header, body] = objectParts(input)
      hasher.update(marker.hash)
      // Header values of a type with a body (array length, RegExp fields)
      // count toward the work cap; Date, binary, and Temporal headers do not.
      for (const value of header)
        if (body) updateHasher(hasher, value, context)
        else hasher.update(value as string | number)
      if (body) {
        hashBodyKeys(hasher, body, context, true)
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
    return [REGEXP_MARKER, [input.source, input.flags, input.lastIndex], input]
  if (input instanceof Map) return [MAP_MARKER, [], [...input.entries()]]
  if (input instanceof Set) return [SET_MARKER, [], [...input.values()]]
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
  if (input === null) {
    hasher.update(NULL)
    return
  }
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

function enumerableKeys(value: object): Array<PropertyKey> {
  return Reflect.ownKeys(value).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  )
}

// Allocate pair memoization only when structural bodies need comparison. A
// module-level recursion also avoids rebuilding the worker for every call.
// With `signedZero`, it compares row values: a leaf tells -0 from 0. Headers
// still compare with `===`: core's row equality ignores a RegExp's
// `lastIndex`, so a change of only a header's zero sign never reaches here.
/** @internal */
export function compareHashValues(
  a: unknown,
  b: unknown,
  signedZero?: boolean,
  compared?: Map<object, Set<object>>,
): boolean {
  // `Object.is` also makes NaN equal to NaN; row values tell -0 from 0.
  if ((!signedZero && a === b) || Object.is(a, b)) return true
  if (
    a === null ||
    b === null ||
    typeof a !== `object` ||
    typeof b !== `object` ||
    isReferenceHashedObject(a) ||
    isReferenceHashedObject(b)
  )
    return false
  // Arrays from another realm take the object marker but keep this check.
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length)
    return false

  // Revisited pairs close cycles and avoid expanding shared subtrees. Check
  // before objectParts copies Map or Set entries; record only pairs with a
  // body, after their markers and headers match.
  const peers = compared?.get(a)
  if (peers?.has(b)) return true
  const protoA = Object.getPrototypeOf(a)
  const protoB = Object.getPrototypeOf(b)
  if (
    (protoA === Object.prototype || protoA === null) &&
    (protoB === Object.prototype || protoB === null)
  ) {
    if (peers) peers.add(b)
    else (compared ??= new Map()).set(a, new Set([b]))
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    const aRec = a as Record<PropertyKey, unknown>
    const bRec = b as Record<PropertyKey, unknown>
    for (let i = 0; i < aKeys.length; i++) {
      const key = aKeys[i]!
      if (
        !Object.prototype.propertyIsEnumerable.call(b, key) ||
        !compareHashValues(aRec[key], bRec[key], signedZero, compared)
      ) {
        return false
      }
    }
    const aSyms = Object.getOwnPropertySymbols(a)
    const bSyms = Object.getOwnPropertySymbols(b)
    if (aSyms.length > 0 || bSyms.length > 0) {
      let aEnumCount = 0
      for (let i = 0; i < aSyms.length; i++) {
        const sym = aSyms[i]!
        if (!Object.prototype.propertyIsEnumerable.call(a, sym)) continue
        aEnumCount++
        if (
          !Object.prototype.propertyIsEnumerable.call(b, sym) ||
          !compareHashValues(aRec[sym], bRec[sym], signedZero, compared)
        ) {
          return false
        }
      }
      let bEnumCount = 0
      for (let i = 0; i < bSyms.length; i++) {
        if (Object.prototype.propertyIsEnumerable.call(b, bSyms[i]!))
          bEnumCount++
      }
      if (aEnumCount !== bEnumCount) return false
    }
    return true
  }
  if (protoA === Array.prototype && protoB === Array.prototype) {
    const aArr = a as Array<unknown>
    const bArr = b as Array<unknown>
    const len = aArr.length
    const aKeys = Object.keys(aArr)
    const bKeys = Object.keys(bArr)
    if (
      aKeys.length === len &&
      bKeys.length === len &&
      (len === 0 ||
        (aKeys[len - 1] === String(len - 1) &&
          bKeys[len - 1] === String(len - 1))) &&
      Object.getOwnPropertySymbols(aArr).length === 0 &&
      Object.getOwnPropertySymbols(bArr).length === 0
    ) {
      if (peers) peers.add(b)
      else (compared ??= new Map()).set(a, new Set([b]))
      for (let i = 0; i < len; i++) {
        if (!compareHashValues(aArr[i], bArr[i], signedZero, compared)) {
          return false
        }
      }
      return true
    }
  }
  const [aMarker, aHeader, aBody] = objectParts(a)
  const [bMarker, bHeader, bBody] = objectParts(b)
  if (
    aMarker !== bMarker ||
    !aHeader.every((value, index) => value === bHeader[index])
  )
    return false
  if (!aBody || !bBody) return true
  if (peers) peers.add(b)
  else (compared ??= new Map()).set(a, new Set([b]))
  const aKeys = enumerableKeys(aBody)
  return (
    aKeys.length === enumerableKeys(bBody).length &&
    aKeys.every(
      (key) =>
        Object.prototype.propertyIsEnumerable.call(bBody, key) &&
        compareHashValues(
          aBody[key as keyof object],
          bBody[key as keyof object],
          signedZero,
          compared,
        ),
    )
  )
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
      // equalHashValues compares headers with ===, so a NaN header is never
      // equal to another value's, and gets no identity.
      let head = MARKER_TAGS.get(marker)!
      for (const part of header) {
        if (Number.isNaN(part)) return undefined
        head += structuralIdentity(part, depth + 1)
      }
      if (!body) return head
      if (
        Object.getOwnPropertySymbols(body).some((key) =>
          Object.prototype.propertyIsEnumerable.call(body, key),
        )
      )
        return undefined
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
