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
  return draftCopies.get(value as object) ?? value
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
  const { getOwnPropertyDescriptor } = Object
  // All handles in this graph use the same traps and identity tables.
  const valueCopies = new Map<object, object>()
  // A replacement collection can contain the caller's objects or draft
  // handles. Keep its live slots, indexed by their private identities.
  const slots = new Map<object, Map<unknown, unknown>>()
  const handles = new Map<object, T>()
  let modified = false
  let check = () => {}
  function draft(value: object): T {
    value = unwrapDraft(value) as object
    let handle = handles.get(value)
    if (!handle) {
      handle = new Proxy(value as T, traps)
      draftCopies.set(handle, value)
      handles.set(value, handle)
      valueCopies.set(value, value)
    }
    return handle
  }

  // A caller can insert a raw stored object after the first read.
  // Only references recorded on insertion have a private destination.
  function member(container: object, value: unknown, key?: PropertyKey) {
    const destination = valueCopies.get(value as object) ?? value
    const inserted = slots.get(container)?.get(key ?? destination)
    if (!Object.is(destination, value) && inserted !== value)
      throw new TypeError()
    return destination
  }

  function track(container: object, entry: unknown) {
    const value = member(container, entry)
    return isProxiableObject(value) ? draft(value) : value
  }

  // Take a single snapshot of source getters. Do not evaluate them again
  // when the callback writes a field or the final patch compares values.
  const proto = Object.getPrototypeOf(target)
  const plain = proto === Object.prototype || proto === null
  let shallow = plain
  const original = plain ? { ...target } : target
  for (const key of Object.getOwnPropertySymbols(target)) {
    if (!Object.hasOwn(original, key))
      defineDataProperty(original, key, target[key])
  }
  const copy = plain ? { ...original } : deepClone(target, valueCopies)
  const baselines = new Map<object, object>()
  let before = original

  // Resolve stored edges before a descriptor or native method can expose
  // them. A caller-owned graph with no such edge stays shared. Register
  // the node before descending so a cycle cannot restart the walk.
  function resolve(value: unknown, seen = new Set<object>()): unknown {
    if (!value || typeof value !== `object` || draftCopies.has(value))
      return value
    try {
      const existing = valueCopies.get(value)
      if (existing) return existing
      // An unfinished backedge needs a translated reference as well.
      if (seen.has(value)) return
      seen.add(value)
      if (ArrayBuffer.isView(value))
        return valueCopies.has(value.buffer)
          ? deepClone(value, valueCopies)
          : value
      const members = new Map<unknown, unknown>()
      if (value instanceof Map || value instanceof Set) {
        for (const child of value.values()) {
          const dest = resolve(unwrapDraft(child), seen)
          if (dest !== child) members.set(dest, child)
        }
      } else {
        for (const key of Reflect.ownKeys(value)) {
          const field = getOwnPropertyDescriptor(value, key)!
          // Snapshot the getter alone so the caller's writable slots stay live.
          const child = field.get ? field.get.call(value) : field.value
          const dest = resolve(child, seen)
          if (field.get || dest !== child) members.set(key, child)
          if (dest !== child) members.set(dest, child)
        }
      }
      if (!members.size) return value
      slots.set(value, members)
      // A mixed container must still consult the caller's live slots when
      // detaching. Keep this handle intact until deepClone reads its entries.
      const live = new Proxy(value as T, traps)
      handles.set(live, live)
      valueCopies.set(value, live)
      return live
    } catch (error) {
      invalidate(error)
    }
  }

  // Index even replaced children for reads through a new container.
  // Backedges must point to the live root, including its earlier edits.
  function materialize() {
    if (!shallow) return
    valueCopies.set(target, copy)
    try {
      // Compare against the normalized snapshot, never a second reading
      // of source getters. Backedges in this baseline refer to the original
      // root, including fields replaced before the first nested read.
      before = { ...original }
      baselines.set(copy, before)
      for (const key of Reflect.ownKeys(original)) {
        const current = deepClone(original[key], valueCopies)
        defineDataProperty(before, key, deepClone(current, baselines))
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
    check = fail
    // Reject later operations, including reflection through absent traps.
    for (const key in traps) Reflect.set(traps, key, fail)
    Object.setPrototypeOf(traps, new Proxy({}, { get: fail }))
    report = fail
    throw error
  }

  /**
   * Use the native live iterator, but expose tracked values. Editing an entry
   * changes its owned draft copy in place; it must not delete/reinsert a Set slot.
   */
  function createMapSetIteratorHandler(
    methodName: string,
    prop: string | symbol,
    collection: Map<unknown, unknown> | Set<unknown>,
    collectionProxy: unknown,
  ): ((...args: Array<unknown>) => unknown) | undefined {
    if (!MAP_SET_ITERATOR_METHODS.has(methodName) && prop !== Symbol.iterator) {
      return undefined
    }

    return (...args) => {
      check()
      const isMap = collection instanceof Map

      if (methodName === `forEach`) {
        const callback = args[0]
        if (typeof callback !== `function`)
          throw new TypeError(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `forEach callback must be a function`
              : codedMessage(109),
          )
        collection.forEach((value, key) => {
          check()
          const tracked = track(collection, value)
          callback.call(
            args[1],
            tracked,
            isMap ? key : tracked,
            collectionProxy,
          )
        })
        return
      }

      const entries = collection.entries()
      const pairs =
        methodName === `entries` || (isMap && prop === Symbol.iterator)
      return {
        next() {
          check()
          const result = entries.next()
          if (result.done) return result
          const [key, value] = result.value
          if (isMap && methodName === `keys`) return { done: false, value: key }
          const tracked = track(collection, value)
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

  const traps: ProxyHandler<T> = {
    get(ptarget, prop, receiver) {
      // Inherited methods such as valueOf can expose the target too.
      const desc = getOwnPropertyDescriptor(ptarget, prop)
      const fields = slots.get(ptarget)
      let current =
        desc?.get && fields?.has(prop)
          ? fields.get(prop)
          : ptarget[prop as keyof T]
      if (shallow && Object(current) === current) {
        materialize()
        current = ptarget[prop as keyof T]
      }

      const value = member(ptarget, current, prop)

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

        if (Array.isArray(ptarget)) return value.bind(receiver)
        const collection = ptarget instanceof Map || ptarget instanceof Set
        if (collection) {
          const iterator = createMapSetIteratorHandler(
            methodName,
            prop,
            ptarget,
            receiver,
          )
          if (iterator) return iterator
        }
        return (...args: Array<unknown>) => {
          check()
          if (ptarget instanceof Set) {
            // Membership tests must not take a snapshot of a future insertion.
            const input = unwrapDraft(args[0])
            const privateMember =
              methodName === 'add'
                ? resolve(input)
                : (valueCopies.get(input as object) ?? input)
            args[0] = slots.get(ptarget)?.get(privateMember) ?? privateMember
          }
          if (methodName === 'set') {
            if (collection) args[1] = resolve(unwrapDraft(args[1]))
            else args[0] = unwrapDraft(args[0])
          }
          const result = value.apply(ptarget, args)
          if (collection && methodName === 'get') return track(ptarget, result)
          if (ArrayBuffer.isView(ptarget) && methodName === 'subarray')
            return draft(result)
          if (
            collection
              ? ['delete', 'add', 'set', 'clear'].includes(methodName)
              : ArrayBuffer.isView(ptarget) &&
                TYPED_ARRAY_WRITES.has(methodName)
          )
            modified = true
          return result === ptarget ? receiver : result
        }
      }

      return isProxiableObject(value) ? draft(value) : value
    },

    set(ptarget, prop, value) {
      // An accessor the callback defined behaves as on a plain object; a
      // getter without a setter rejects even a write of its own value.
      const field = getOwnPropertyDescriptor(ptarget, prop)
      if (field?.get) return Reflect.set(ptarget, prop, value)

      // Assignment chooses which object receives later edits. Only the
      // final comparison decides whether those edits need a patch.
      if (!shallow) {
        const stored = valueCopies.get(value)
        if (
          ptarget === copy &&
          value !== target &&
          value === original[prop as keyof T] &&
          stored &&
          !draftValuesEqual(stored, value)
        ) {
          valueCopies.set(value, deepClone(value))
        }
        const resolved = resolve(unwrapDraft(value))
        // A move in a caller array writes its original slot value back.
        const fields = slots.get(ptarget)
        value =
          (typeof resolved === 'object' && fields
            ? fields.get(resolved)
            : undefined) ?? resolved
        fields?.set(prop, value)
      }
      ptarget[prop as keyof T] = value
      if (ptarget !== copy) modified = true
      return true
    },

    defineProperty(ptarget, prop, descriptor) {
      materialize()
      if (descriptor.writable === false && !('value' in descriptor)) {
        const current = ptarget[prop as keyof T]
        descriptor.value =
          current === copy ? draft(copy) : member(ptarget, current, prop)
      } else if ('value' in descriptor) {
        const resolved = resolve(descriptor.value)
        const previous = getOwnPropertyDescriptor(ptarget, prop)
        if (
          !(descriptor.configurable ?? previous?.configurable) &&
          !(descriptor.writable ?? previous?.writable) &&
          !Object.is(resolved, descriptor.value)
        )
          throw new TypeError()
        descriptor.value = resolved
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
    const field = getOwnPropertyDescriptor(obj, key)
    if (field && 'value' in field) field.value = member(obj, field.value, key)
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
    if (!modified) pairedRoots.set(copy, before)
    // Compare children before their parents. Discovery order alone cannot
    // do this when a row lists both a shared leaf and its parents.
    function compare(value: object) {
      const base = baselines.get(value)
      if (!base || pairedRoots.has(value)) return
      pairedRoots.set(value, base)
      const children =
        value instanceof Map || value instanceof Set
          ? value.values()
          : Object.values(value)
      for (const child of children) compare(child)
      pairedRoots.delete(value)
      const bytes = (v: object) =>
        v instanceof DataView
          ? new Uint8Array(v.buffer)
          : v instanceof ArrayBuffer ||
              (typeof SharedArrayBuffer !== 'undefined' &&
                v instanceof SharedArrayBuffer)
            ? new Uint8Array(v)
            : v
      pairedRoots.set(
        value,
        draftValuesEqual(bytes(value), bytes(base), pairedRoots) ? base : value,
      )
    }
    for (const value of baselines.keys()) compare(value)
    const result: Record<string, unknown> = {}
    for (const key in copy) {
      const value: unknown = copy[key]
      if (
        !Object.hasOwn(target, key) ||
        !draftValuesEqual(
          value,
          Object.hasOwn(before, key) ? before[key] : target[key],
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
  return { proxy: draft(copy), getChanges: () => report() }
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
