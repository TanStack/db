/**
 * A utility for creating a proxy that captures changes to an object
 * and provides a way to retrieve those changes.
 */

import { DRAFT, ROW, deepEqualsInternal, isTemporal } from './utils'
import { codedMessage, devBuild } from './error-message'

// Resolve draft handles before calling native Map/Set membership methods.
const draftCopies = new WeakMap<object, object>()
function defineDataProperty(
  object: object,
  key: PropertyKey,
  value: unknown,
): void {
  if (key !== `__proto__`) {
    ;(object as Record<PropertyKey, unknown>)[key] = value
    return
  }
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function unwrapDraft(value: unknown): unknown {
  return value !== null && typeof value === `object`
    ? (draftCopies.get(value) ?? value)
    : value
}

/**
 * Typed-array methods that modify the target in place. Array methods
 * operate through the draft and already use its set and delete traps.
 */
const TYPED_ARRAY_WRITES = new Set([
  `sort`,
  `reverse`,
  `fill`,
  `copyWithin`,
  `set`,
])

/**
 * Set of Map/Set iterator methods.
 */
const MAP_SET_ITERATOR_METHODS = new Set([
  `entries`,
  `keys`,
  `values`,
  `forEach`,
])

/**
 * Check if a value is a proxiable object (not Date, RegExp, or Temporal)
 */
function isProxiableObject(
  value: unknown,
): value is Record<string | symbol, unknown> {
  return (
    value !== null &&
    typeof value === `object` &&
    !((value as any) instanceof Date) &&
    !((value as any) instanceof RegExp) &&
    !isTemporal(value)
  )
}

/**
 * Use the native live iterator, but expose tracked values. Editing an entry
 * changes its owned draft copy in place; it must not delete/reinsert a Set slot.
 */
function createMapSetIteratorHandler<T extends object>(
  methodName: string,
  prop: string | symbol,
  changeTracker: ChangeTracker<T>,
  collectionProxy: unknown,
  memoizedCreateChangeProxy: (
    obj: Record<string | symbol, unknown>,
    parent: ChangeParent,
  ) => { proxy: Record<string | symbol, unknown> },
): ((...args: Array<unknown>) => unknown) | undefined {
  if (!MAP_SET_ITERATOR_METHODS.has(methodName) && prop !== Symbol.iterator) {
    return undefined
  }

  return (...args) => {
    const copy = changeTracker.copy_ as Map<unknown, unknown> | Set<unknown>
    const isMap = copy instanceof Map
    if (isMap && methodName === `keys`) return copy.keys()

    const track = (value: unknown) => {
      changeTracker.checkMember(value)
      return isProxiableObject(value)
        ? memoizedCreateChangeProxy(value, changeTracker).proxy
        : value
    }

    if (methodName === `forEach`) {
      const callback = args[0]
      if (typeof callback !== `function`)
        throw new TypeError(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `forEach callback must be a function`
            : codedMessage(109),
        )
      return copy.forEach((value, key) => {
        const tracked = track(value)
        callback.call(args[1], tracked, isMap ? key : tracked, collectionProxy)
      })
    }

    const entries = copy.entries()
    const pairs =
      methodName === `entries` || (isMap && prop === Symbol.iterator)
    return {
      next() {
        const result = entries.next()
        if (result.done) return result
        const [key, value] = result.value
        const tracked = track(value)
        return {
          done: false,
          value: pairs ? [isMap ? key : tracked, tracked] : tracked,
        }
      },
      [Symbol.iterator]() {
        return this
      },
    }
  }
}

type ChangeParent = ChangeTracker<object>
interface ChangeTracker<T extends object> {
  copy_: T
  checkMember: (value: unknown) => void
}

/**
 * Deep clones an object while preserving special types like Date and RegExp
 */

interface TypedArray {
  length: number
  set: (source: TypedArray) => void
}

function deepClone<T extends unknown>(
  obj: T,
  visited = new WeakMap<object, unknown>(),
  detach = false,
): T {
  // A draft handle and its underlying copy must share one cycle identity.
  obj = unwrapDraft(obj) as T
  // Handle null and undefined
  if (obj === null || obj === undefined) {
    return obj
  }

  // Handle primitive types
  if (typeof obj !== `object`) {
    return obj
  }

  // If we've already cloned this object, return the cached clone
  if (visited.has(obj as object)) {
    return visited.get(obj as object) as T
  }

  if (obj instanceof Date) {
    const clone = new Date(obj.getTime())
    visited.set(obj, clone)
    return clone as T
  }

  if (obj instanceof RegExp) {
    const clone = new RegExp(obj.source, obj.flags)
    clone.lastIndex = obj.lastIndex
    visited.set(obj, clone)
    return clone as T
  }

  if (obj instanceof URL) {
    const clone = new URL(obj.href)
    visited.set(obj, clone)
    return clone as T
  }

  if (Array.isArray(obj)) {
    const arrayClone = new Array<unknown>(obj.length)
    visited.set(obj as object, arrayClone)
    obj.forEach((item, index) => {
      arrayClone[index] = deepClone(item, visited, detach)
    })
    return arrayClone as unknown as T
  }

  const tag = Object.prototype.toString.call(obj)
  const BufferConstructor =
    tag === `[object ArrayBuffer]`
      ? ArrayBuffer
      : tag === `[object SharedArrayBuffer]` &&
          typeof SharedArrayBuffer !== `undefined`
        ? SharedArrayBuffer
        : undefined
  if (BufferConstructor) {
    let byteLength: number | undefined
    try {
      // Validate the native brand across realms; ordinary tagged data is not a buffer.
      byteLength = Object.getOwnPropertyDescriptor(
        BufferConstructor.prototype,
        `byteLength`,
      )!.get!.call(obj)
    } catch {
      // Continue with the ordinary-object copy for a spoofed native tag.
    }
    if (byteLength !== undefined) {
      const clone = new BufferConstructor(byteLength)
      new Uint8Array(clone).set(
        new Uint8Array(obj as unknown as ArrayBufferLike),
      )
      visited.set(obj, clone)
      return clone as T
    }
  }

  if (ArrayBuffer.isView(obj)) {
    // Clone the buffer through the same identity table regardless of traversal
    // order, so standard views retain their ranges and shared backing bytes.
    const buffer = deepClone(obj.buffer, visited, detach)
    const kind = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(Uint8Array.prototype),
      Symbol.toStringTag,
    )!.get!.call(obj) as string | undefined
    if (kind === undefined) {
      const clone = new DataView(buffer, obj.byteOffset, obj.byteLength)
      visited.set(obj, clone)
      return clone as T
    }
    const Constructor = Object.getPrototypeOf(obj).constructor as new (
      bufferOrLength: ArrayBufferLike | number,
      byteOffset?: number,
      length?: number,
    ) => TypedArray
    const length = (obj as unknown as TypedArray).length
    // Native constructors from another realm have the same intrinsic source.
    // Preserve the existing single numeric argument for custom constructors.
    const native =
      Function.prototype.toString.call(Constructor) ===
      Function.prototype.toString.call(
        globalThis[kind as keyof typeof globalThis],
      )
    const clone = native
      ? new Constructor(buffer, obj.byteOffset, length)
      : new Constructor(length)
    visited.set(obj, clone)
    clone.set(obj as unknown as TypedArray)
    return clone as T
  }

  if (obj instanceof Map) {
    const clone = new Map() as Map<unknown, unknown>
    visited.set(obj as object, clone)
    obj.forEach((value, key) => {
      clone.set(key, deepClone(value, visited, detach))
    })
    return clone as unknown as T
  }

  if (obj instanceof Set) {
    const clone = new Set()
    visited.set(obj as object, clone)
    obj.forEach((value) => {
      clone.add(deepClone(value, visited, detach))
    })
    return clone as unknown as T
  }

  // Handle Temporal objects
  if (isTemporal(obj)) {
    // Temporal objects are immutable, so we can return them directly
    // This preserves all their internal state correctly
    return obj
  }

  // Arbitrary instances may carry private/native state we cannot reconstruct.
  // Keep them by reference when detaching a change set.
  if (detach) {
    const prototype = Object.getPrototypeOf(obj)
    if (prototype !== Object.prototype && prototype !== null) return obj
  }

  const clone = {} as Record<string | symbol, unknown>
  visited.set(obj as object, clone)

  // Own enumerable string keys and every own symbol key, in native order.
  for (const key of Reflect.ownKeys(obj)) {
    if (
      typeof key === `symbol` ||
      Object.prototype.propertyIsEnumerable.call(obj, key)
    ) {
      // Copy data properties without invoking Object.prototype.__proto__.
      defineDataProperty(
        clone,
        key,
        deepClone(
          (obj as Record<string | symbol, unknown>)[key],
          visited,
          detach,
        ),
      )
    }
  }

  return clone as T
}

// Generic value equality intentionally ignores some native state. Draft
// assignments must also preserve Set contents/order and RegExp match position,
// and tell -0 from 0, which are distinct row values.
function draftValuesEqual(
  left: unknown,
  right: unknown,
  paired?: Map<object, object>,
): boolean {
  return deepEqualsInternal(left, right, DRAFT | ROW, paired)
}

/**
 * Creates a proxy that tracks changes to the target object
 *
 * @param target The object to proxy
 * @returns A draft and the changes to its root fields
 */
export function createChangeProxy<
  T extends Record<string | symbol, any | undefined>,
>(target: T): { proxy: T; getChanges: () => Record<string | symbol, any> } {
  // All handles in this graph use the same traps and identity tables.
  const valueCopies = new Map<object, object>()
  const handles = new Map<object, { proxy: T }>()
  let modified = false
  function draft(value: object): { proxy: T } {
    // Array methods may move an existing handle to another slot.
    value = unwrapDraft(value) as object
    let handle = handles.get(value)
    if (!handle) {
      const proxy = new Proxy(value as T, traps)
      draftCopies.set(proxy, value)
      handle = { proxy }
      handles.set(value, handle)
    }
    return handle
  }

  // Take a single snapshot of source getters. Do not evaluate them again
  // when the callback writes a field or the final patch compares values.
  const plain = Object.getPrototypeOf(target) === Object.prototype
  let shallow = plain
  const original = plain ? { ...target } : target
  for (const key of Object.getOwnPropertySymbols(target)) {
    if (!Object.hasOwn(original, key))
      defineDataProperty(original, key, target[key])
  }
  const copy = plain ? { ...original } : deepClone(target, valueCopies)
  const baselines = new Map<object, object>()

  // A caller can add a raw stored member to a shared object after its
  // first read. Reject the raw value before a read, descriptor or native
  // iterator exposes it. Fresh members can still share their identity.
  function checkMember(value: unknown) {
    const member = valueCopies.get(value as object)
    if (member && member !== value) throw new TypeError()
  }

  // Resolve stored edges before a descriptor or native method can expose
  // them. A caller-owned graph with no such edge stays shared. Register
  // the node before descending so a cycle cannot restart the walk.
  function resolve(value: unknown, seen = new Set<object>()): unknown {
    if (!value || typeof value !== `object` || draftCopies.has(value))
      return value
    const existing = valueCopies.get(value)
    if (existing) return existing
    if (seen.has(value)) return value
    seen.add(value)
    let changed = false
    const children =
      value instanceof Map || value instanceof Set
        ? value.values()
        : Reflect.ownKeys(value).map((key) => {
            const field = Object.getOwnPropertyDescriptor(value, key)!
            if (field.get) changed = true
            return field.value
          })
    // A backedge to an unfinished parent may still need a private
    // destination. Cache a shared subtree only after all its edges settle.
    let complete = true
    for (const child of children) {
      if (child && typeof child === `object`) {
        if (resolve(child, seen) !== child) changed = true
        if (!valueCopies.has(child)) complete = false
      }
    }
    if (changed) {
      let privateValue: Record<string, unknown>
      try {
        privateValue = deepClone(value, valueCopies, true) as Record<
          string,
          unknown
        >
      } catch (error) {
        invalidate(error)
      }
      // Keep ordinary fields of a mixed wrapper live in both directions.
      // A stored edge must stay private even inside this caller-owned object.
      if (Object.getPrototypeOf(value) === Object.prototype) {
        const source = value as Record<string, unknown>
        for (const key of Object.keys(source)) {
          const field = Object.getOwnPropertyDescriptor(source, key)!
          if (field.writable && field.value === privateValue[key]) {
            Object.defineProperty(privateValue, key, {
              get: () => source[key],
              set: (next) => {
                source[key] = next
              },
            })
          }
        }
      }
      return privateValue
    }
    if (complete) valueCopies.set(value, value)
    return value
  }

  // Index even replaced children for reads through a new container.
  // Backedges must point to the live root, including its earlier edits.
  function materialize() {
    if (!shallow) return
    valueCopies.set(target, copy)
    try {
      for (const key of Reflect.ownKeys(original))
        deepClone(original[key], valueCopies)
      // Keep the first values of nested getters for the final comparison.
      for (const [source, snapshot] of valueCopies) {
        if (
          source !== target &&
          Object.keys(source).some(
            (key) => Object.getOwnPropertyDescriptor(source, key)!.get,
          )
        )
          baselines.set(source, deepClone(snapshot))
      }
      for (const key of Reflect.ownKeys(copy))
        defineDataProperty(copy, key, resolve(copy[key]))
      shallow = false
    } catch (error) {
      invalidate(error)
    }
  }

  // An interrupted copy can leave incomplete entries in the identity
  // table. Refuse both retry and completion after a caught getter error.
  function invalidate(error: unknown): never {
    const fail = () => {
      throw error
    }
    traps.get =
      traps.set =
      traps.deleteProperty =
      traps.defineProperty =
      traps.getOwnPropertyDescriptor =
        fail
    report = fail
    throw error
  }

  const traps: ProxyHandler<T> = {
    get(ptarget, prop, receiver) {
      // Inherited methods such as valueOf can expose the target too.
      let value = ptarget[prop as keyof T]
      if (shallow && Object(value) === value) {
        materialize()
        value = ptarget[prop as keyof T]
      }

      checkMember(value)
      const desc = Object.getOwnPropertyDescriptor(ptarget, prop)

      // A fixed field must return its exact value. The final comparison
      // still sees edits made through this raw private member.
      if (desc?.configurable === false && !desc.writable) return value

      if (typeof value === `function`) {
        // A function stored as data is returned as stored, like any value. A
        // call then sees the draft as `this`, so its writes are tracked. A
        // constructor is not a method. Only inherited methods (Array, Map,
        // Set) need the handling below.
        if (desc || prop === `constructor`) return value

        const methodName = prop.toString()

        // A subarray shares the buffer, so it is a draft whose writes mark
        // this value changed, like a Map value.
        if (methodName === `subarray` && ArrayBuffer.isView(ptarget)) {
          return (...args: Array<unknown>) =>
            draft(value.apply(ptarget, args)).proxy
        }

        // Array methods visit the draft, including their callback elements.
        if (Array.isArray(ptarget)) return value.bind(receiver)
        const collection = ptarget instanceof Map || ptarget instanceof Set
        if (
          collection
            ? [`has`, `delete`, `add`, `set`, `clear`].includes(methodName)
            : ArrayBuffer.isView(ptarget) && TYPED_ARRAY_WRITES.has(methodName)
        ) {
          return (...args: Array<unknown>) => {
            if (ptarget instanceof Set) {
              // A lookup cannot take a snapshot of a future insertion.
              const member = unwrapDraft(args[0])
              args[0] =
                methodName === `add`
                  ? resolve(member)
                  : (valueCopies.get(member as object) ?? member)
            } else if (collection && methodName === `set`)
              args[1] = resolve(unwrapDraft(args[1]))
            const result = value.apply(ptarget, args)
            if (methodName !== `has`) modified = true
            return result === ptarget ? receiver : result
          }
        }
        if (collection) {
          if (ptarget instanceof Map && methodName === `get`) {
            return (key: unknown) => {
              const entry = ptarget.get(key)
              checkMember(entry)
              return isProxiableObject(entry) ? draft(entry).proxy : entry
            }
          }

          const iteratorHandler = createMapSetIteratorHandler(
            methodName,
            prop,
            { copy_: ptarget, checkMember },
            receiver,
            draft,
          )
          if (iteratorHandler) {
            return iteratorHandler
          }
        }
        return value.bind(ptarget)
      }

      // If the value is an object (but not Date, RegExp, or Temporal), create a proxy for it
      if (isProxiableObject(value)) {
        return draft(value).proxy
      }

      return value
    },

    set(ptarget, prop, value) {
      // An accessor the callback defined behaves as on a plain object; a
      // getter without a setter rejects even a write of its own value.
      const field = Object.getOwnPropertyDescriptor(ptarget, prop)
      if (field?.get) return Reflect.set(ptarget, prop, value)

      // Keep the current handle for equal writes. A revert restores a
      // private copy so that a later edit cannot reach the stored value.
      // Array methods move identities, including distinct equal objects.
      if (
        Array.isArray(ptarget) ||
        !field ||
        !draftValuesEqual(field.value, value)
      ) {
        ptarget[prop as keyof T] = shallow
          ? value
          : ptarget === copy && value === original[prop as keyof T]
            ? deepClone(value)
            : (resolve(value) as T[keyof T])
        if (ptarget !== copy) modified = true
      }
      return true
    },

    defineProperty(ptarget, prop, descriptor) {
      materialize()
      if ('value' in descriptor) {
        const member = resolve(descriptor.value)
        const previous = Object.getOwnPropertyDescriptor(ptarget, prop)
        if (
          !(descriptor.configurable ?? previous?.configurable) &&
          !(descriptor.writable ?? previous?.writable)
        )
          checkMember(descriptor.value)
        descriptor.value = member
      }
      if (ptarget !== copy) modified = true
      return Reflect.defineProperty(ptarget, prop, descriptor)
    },
    deleteProperty(ptarget, prop) {
      if (ptarget !== copy) modified = true
      return Reflect.deleteProperty(ptarget, prop)
    },
  }

  traps.getOwnPropertyDescriptor = (obj, key) => {
    materialize()
    const field = Object.getOwnPropertyDescriptor(obj, key)
    checkMember(field?.value)
    return field
  }
  let report = (): Record<string | symbol, any> => {
    // Array roots report the whole array. Native mutators can change a
    // Map, Set or typed array without assigning a single property.
    if (Array.isArray(copy) || (modified && !plain))
      return draftValuesEqual(copy, target) ? {} : copy

    // A direct edit leaves an untouched root link out of the patch.
    // Nested edits can reach the root through that link.
    const pairedRoots = new Map<object, object>()
    if (!modified) pairedRoots.set(copy, target)
    // Compare leaves before parents, so repeated references to an
    // unchanged subtree do not recompare the same descendants.
    for (const [source, snapshot] of Array.from(valueCopies).reverse()) {
      if (source === target || source === snapshot) continue
      const bytes = (v: object) =>
        v instanceof DataView
          ? new Uint8Array(v.buffer)
          : v instanceof ArrayBuffer ||
              (typeof SharedArrayBuffer !== 'undefined' &&
                v instanceof SharedArrayBuffer)
            ? new Uint8Array(v)
            : v
      const before = baselines.get(source) ?? source
      if (draftValuesEqual(bytes(snapshot), bytes(before), pairedRoots))
        pairedRoots.set(snapshot, source)
      // A changed node cannot match its old source. Mark the mismatch
      // before comparing parents so they never re-read a stored getter.
      else pairedRoots.set(snapshot, snapshot)
    }
    const result: Record<string, unknown> = {}
    for (const key in copy) {
      const value: unknown = copy[key]
      if (
        !Object.hasOwn(target, key) ||
        !draftValuesEqual(
          value,
          Object.hasOwn(original, key) ? original[key] : target[key],
          pairedRoots,
        )
      ) {
        defineDataProperty(result, key, value)
      }
    }
    for (const key of Object.keys(original)) {
      if (!Object.hasOwn(copy, key)) defineDataProperty(result, key, undefined)
    }

    return result
  }
  return { proxy: draft(copy).proxy, getChanges: () => report() }
}

/**
 * Creates proxies for an array of objects and tracks changes to each
 *
 * @param targets Array of objects to proxy
 * @returns An object containing the array of proxies and a function to get all changes
 */
export function createArrayChangeProxy<T extends object>(
  targets: Array<T>,
): {
  proxies: Array<T>
  getChanges: () => Array<Record<string | symbol, unknown>>
} {
  const proxiesWithChanges = targets.map((target) => createChangeProxy(target))

  return {
    proxies: proxiesWithChanges.map((p) => p.proxy),
    getChanges: () => proxiesWithChanges.map((p) => p.getChanges()),
  }
}

/**
 * Creates a proxy for an object, passes it to a callback function,
 * and returns the changes made by the callback
 *
 * @param target The object to proxy
 * @param callback Function that receives the proxy and can make changes to it
 * @returns The changes made to the object
 */
export function withChangeTracking<T extends object>(
  target: T,
  callback: (proxy: T) => void,
): Record<string | symbol, unknown> {
  const { proxy, getChanges } = createChangeProxy(target)

  callback(proxy)

  return deepClone(getChanges(), undefined, true)
}

/**
 * Creates proxies for an array of objects, passes them to a callback function,
 * and returns the changes made by the callback for each object
 *
 * @param targets Array of objects to proxy
 * @param callback Function that receives the proxies and can make changes to them
 * @returns Array of changes made to each object
 */
export function withArrayChangeTracking<T extends object>(
  targets: Array<T>,
  callback: (proxies: Array<T>) => void,
): Array<Record<string | symbol, unknown>> {
  const { proxies, getChanges } = createArrayChangeProxy(targets)

  callback(proxies)

  return deepClone(getChanges(), undefined, true)
}

// Whether every own field of a plain object holds a primitive or a function.
function isFlatPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  for (const key in value) {
    // A getter may return a new value on each read; the proxy reads it once.
    const { value: field, get } = Object.getOwnPropertyDescriptor(value, key)!
    if (get || (field !== null && typeof field === `object`)) return false
  }
  return Object.getOwnPropertySymbols(value).length === 0
}

/**
 * Change tracking for flat rows without proxies. A draft is a shallow copy,
 * and its changes are the fields that differ from the row afterwards under
 * the same equality the draft proxy uses for primitives. Returns undefined
 * when any row has a nested object, a getter, a symbol key, or a class
 * prototype, so the caller falls back to the proxy.
 */
export function withFlatChangeTracking<T extends object>(
  targets: Array<T>,
  callback: (drafts: Array<T> | T) => void,
  asArray: boolean,
): Array<Record<string, unknown>> | undefined {
  if (!targets.every(isFlatPlainObject)) return undefined
  const drafts = targets.map((target) => ({ ...target }))
  callback(asArray ? drafts : drafts[0]!)
  return drafts.map((draft, index) => {
    const original = targets[index] as Record<string, unknown>
    const changes: Record<string, unknown> = {}
    let assignedObject = false
    for (const key in draft) {
      const value = (draft as Record<string, unknown>)[key]
      const before = original[key]
      // Compare as the proxy does; only a hidden field can hold an object.
      if (!Object.hasOwn(original, key) || !draftValuesEqual(value, before)) {
        defineDataProperty(changes, key, value)
        if (value !== null && typeof value === `object`) assignedObject = true
      }
    }
    for (const key in original) {
      if (!Object.hasOwn(draft, key))
        defineDataProperty(changes, key, undefined)
    }
    // A callback may assign objects; detach them as the proxy path does.
    return assignedObject ? deepClone(changes, undefined, true) : changes
  })
}
