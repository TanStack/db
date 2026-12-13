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
const TYPED_ARRAY_WRITES = [`sort`, `reverse`, `fill`, `copyWithin`, `set`]

/**
 * Set of Map/Set iterator methods.
 */
const MAP_SET_ITERATOR_METHODS = [`entries`, `keys`, `values`, `forEach`]

function isObject(value: unknown): value is object {
  return value !== null && typeof value === `object`
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Check if a value is a proxiable object (not Date, RegExp, or Temporal)
 */
function isProxiableObject(
  value: unknown,
): value is Record<string | symbol, unknown> {
  return (
    isObject(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp) &&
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

// Repeated references and native values need the full graph comparison.
type CloneTable<V> = Map<object, V> & { fullScan?: boolean }

function deepClone<T extends unknown>(
  obj: T,
  visited: CloneTable<unknown> = new Map(),
  detach = false,
): T {
  // Handle null, undefined, and primitive types before WeakMap lookup
  if (!isObject(obj)) {
    return obj
  }

  // A draft handle and its underlying copy must share one cycle identity.
  obj = unwrapDraft(obj) as T

  // If we've already cloned this object, return the cached clone
  const cached = visited.get(obj as object)
  if (cached) {
    visited.fullScan = true
    return cached as T
  }

  if (Array.isArray(obj)) {
    const arrayClone = new Array<unknown>(obj.length)
    visited.set(obj as object, arrayClone)
    for (let i = 0, len = obj.length; i < len; i++) {
      if (i in obj) arrayClone[i] = deepClone(obj[i], visited, detach)
    }
    return arrayClone as unknown as T
  }

  if (!isPlainObject(obj as object)) {
    visited.fullScan = true
    let special: unknown
    if (obj instanceof Date) special = new Date(obj.getTime())
    else if (obj instanceof URL) special = new URL(obj.href)
    else if (obj instanceof RegExp) {
      special = new RegExp(obj.source, obj.flags)
      ;(special as RegExp).lastIndex = obj.lastIndex
    }
    if (special) {
      visited.set(obj as object, special)
      return special as T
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
        visited.set(obj as object, clone)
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
        visited.set(obj as object, clone)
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
      const clone = new Map<unknown, unknown>()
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

    // Arbitrary instances may carry private/native state we cannot reconstruct.
    // Keep them by reference when detaching a change set.
    if (detach) return obj
  }

  // Handle Temporal objects (including plain-object TemporalLike values)
  if (isTemporal(obj)) {
    return obj
  }

  const clone: Record<PropertyKey, unknown> = {}
  visited.set(obj as object, clone)
  const source = obj as Record<PropertyKey, unknown>
  // Copy string keys and all own symbols in native order. Assign each
  // detached value once.
  const keys: Array<string | symbol> = Object.keys(source)
  for (const symbol of Object.getOwnPropertySymbols(source)) keys.push(symbol)
  for (const key of keys) {
    const child = source[key]
    defineDataProperty(
      clone,
      key,
      isObject(child) ? deepClone(child, visited, detach) : child,
    )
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
  const { getOwnPropertyDescriptor, hasOwn } = Object
  const { isView } = ArrayBuffer
  const { ownKeys } = Reflect
  // All handles in this graph use the same traps and identity tables.
  const valueCopies = new Map<object, object>()
  // A replacement collection can contain the caller's objects or draft
  // handles. Keep its live slots, indexed by their private identities.
  const slots = new Map<object, Map<unknown, unknown>>()
  function isCollection(
    value: object,
  ): value is Map<unknown, unknown> | Set<unknown> {
    return value instanceof Map || value instanceof Set
  }
  const restored = new Map<object, object>()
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
  const plain = isPlainObject(target)
  let shallow = plain
  const original = plain ? { ...target } : target
  for (const key of Object.getOwnPropertySymbols(target)) {
    if (!hasOwn(original, key)) original[key as keyof T] = target[key]
  }
  const copy = plain ? { ...original } : deepClone(target, valueCopies)
  const baselines: CloneTable<object> = new Map()
  let before = original

  // Resolve stored edges before a descriptor or native method can expose
  // them. A caller-owned graph with no such edge stays shared. Register
  // the node before descending so a cycle cannot restart the walk.
  function resolve(value: unknown): unknown {
    if (!isObject(value) || draftCopies.has(value)) return value
    try {
      // A cycle points to the eventual handle. Undefined is a valid Set member.
      const existing = valueCopies.get(value)
      if (existing) return existing
      if (isView(value))
        return valueCopies.has(value.buffer)
          ? deepClone(value, valueCopies)
          : value
      const live = new Proxy(value as T, traps)
      valueCopies.set(value, live)
      const members = new Map<unknown, unknown>()
      if (isCollection(value)) {
        for (const child of value.values()) {
          const dest = resolve(unwrapDraft(child))
          if (dest !== child) members.set(dest, child)
        }
      } else {
        for (const key of ownKeys(value)) {
          const field = getOwnPropertyDescriptor(value, key)!
          // Snapshot the getter alone so the caller's writable slots stay live.
          if (field.get) snapshot(members, value, field.get)
          else {
            const child = field.value
            const dest = resolve(child)
            if (dest !== child) members.set(key, child).set(dest, child)
          }
        }
      }
      if (!members.size) {
        valueCopies.set(value, value)
        return value
      }
      slots.set(value, members)
      // A mixed container must still consult the caller's live slots when
      // detaching. Keep this handle intact until deepClone reads its entries.
      handles.set(live, live)
      return live
    } catch (error) {
      invalidate(error)
    }
  }

  // Each getter supplies one value. A replacement getter takes a new snapshot.
  function snapshot(
    fields: Map<unknown, unknown>,
    value: object,
    get: () => unknown,
  ) {
    if (!fields.has(get)) {
      try {
        fields.set(get, resolve(get.call(value)))
      } catch (error) {
        invalidate(error)
      }
    }
    return fields.get(get)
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
      for (const key of ownKeys(original)) {
        const current = deepClone(original[key], valueCopies)
        defineDataProperty(before, key, deepClone(current, baselines))
      }
      for (const key of ownKeys(copy))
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

  const traps: ProxyHandler<T> = {
    get(ptarget, prop, receiver) {
      // Inherited methods such as valueOf can expose the target too.
      const desc = getOwnPropertyDescriptor(ptarget, prop)
      const fields = slots.get(ptarget)
      let current =
        desc?.get && fields
          ? snapshot(fields, ptarget, desc.get)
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
        const collection = isCollection(ptarget)
        // Use the native live iterator, but expose tracked values. Editing an entry
        // changes its owned draft copy in place; it must not delete/reinsert a Set slot.
        if (
          collection &&
          (MAP_SET_ITERATOR_METHODS.includes(methodName) ||
            prop === Symbol.iterator)
        ) {
          return (...args: Array<unknown>) => {
            check()
            const isMap = ptarget instanceof Map

            if (methodName === `forEach`) {
              const callback = args[0]
              if (typeof callback !== `function`)
                throw new TypeError(
                  devBuild() && process.env.NODE_ENV !== `production`
                    ? `forEach callback must be a function`
                    : codedMessage(109),
                )
              ptarget.forEach((entry, key) => {
                check()
                const tracked = track(ptarget, entry)
                callback.call(args[1], tracked, isMap ? key : tracked, receiver)
              })
              return
            }

            const entries = ptarget.entries()
            const pairs =
              methodName === `entries` || (isMap && prop === Symbol.iterator)
            return {
              next() {
                check()
                const result = entries.next()
                if (result.done) return result
                const [key, entry] = result.value
                if (isMap && methodName === `keys`)
                  return { done: false, value: key }
                const tracked = track(ptarget, entry)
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
        return (...args: Array<unknown>) => {
          check()
          if (ptarget instanceof Set) {
            // Membership tests must not take a snapshot of a future insertion.
            const input = unwrapDraft(args[0])
            const privateMember =
              methodName === 'add'
                ? resolve(input)
                : (valueCopies.get(input as object) ?? input)
            args[0] = fields?.get(privateMember) ?? privateMember
          }
          if (methodName === 'set') {
            if (collection) args[1] = resolve(unwrapDraft(args[1]))
            else args[0] = unwrapDraft(args[0])
          }
          const result = value.apply(ptarget, args)
          if (collection && methodName === 'get') return track(ptarget, result)
          if (isView(ptarget) && methodName === 'subarray') return draft(result)
          if (
            collection
              ? ['delete', 'add', 'set', 'clear'].includes(methodName)
              : isView(ptarget) && TYPED_ARRAY_WRITES.includes(methodName)
          )
            modified = true
          return result === ptarget ? receiver : result
        }
      }

      return isProxiableObject(value) ? draft(value) : value
    },

    set(ptarget, prop, value) {
      // Assignments can introduce aliases, even before the first read.
      if (isObject(value)) baselines.fullScan = true
      // Assignment chooses which object receives later edits. Only the
      // final comparison decides whether those edits need a patch.
      if (!shallow) {
        // An accessor the callback defined behaves as on a plain object; a
        // getter without a setter rejects even a write of its own value.
        if (getOwnPropertyDescriptor(ptarget, prop)?.get)
          return Reflect.set(ptarget, prop, value)

        const stored = restored.get(value) ?? valueCopies.get(value)
        if (
          ptarget === copy &&
          value !== target &&
          value === original[prop as keyof T] &&
          stored
        ) {
          // A field revert must not change membership in an existing Set.
          if (!draftValuesEqual(stored, value))
            restored.set(value, deepClone(value))
          value = restored.get(value) ?? stored
        }
        // Another row’s draft already owns its graph. Resolving its raw
        // copy as a new container would split self links across rows.
        const resolved = unwrapDraft(resolve(value))
        // A move in a caller array writes its original slot value back.
        const fields = slots.get(ptarget)
        value =
          typeof resolved === 'object'
            ? (fields?.get(resolved) ?? resolved)
            : resolved
        fields?.set(prop, value)
      }
      ptarget[prop as keyof T] = value
      if (ptarget !== copy) modified = true
      return true
    },

    defineProperty(ptarget, prop, descriptor) {
      materialize()
      baselines.fullScan = true
      const previous = getOwnPropertyDescriptor(ptarget, prop)
      if (descriptor.writable === false && !('value' in descriptor)) {
        // Native conversion from an accessor or inherited field defaults
        // to undefined. Reading the property would invoke its getter.
        const current = previous?.value
        descriptor.value =
          current === copy ? draft(copy) : member(ptarget, current, prop)
      } else if ('value' in descriptor) {
        const resolved = resolve(descriptor.value)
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
    getOwnPropertyDescriptor(obj, key) {
      materialize()
      // A descriptor can expose the private value without a draft handle.
      baselines.fullScan = true
      const field = getOwnPropertyDescriptor(obj, key)
      if (field && 'value' in field) field.value = member(obj, field.value, key)
      return field
    },
  }
  let report = (): Record<string | symbol, any> => {
    // Array roots report the whole array. Native mutators can change a
    // Map, Set or typed array without assigning a single property.
    if (Array.isArray(copy) || (modified && !plain))
      return draftValuesEqual(copy, target) ? {} : copy

    // In a tree of plain objects and arrays, a nested edit must pass
    // through a draft handle at each level. Leave unvisited branches paired
    // so the field comparison can skip them. Descriptors, shared references
    // and native values can bypass that path.
    let pairedRoots: Map<object, object> | undefined
    if (baselines.size) {
      pairedRoots = new Map(baselines)
      if (!baselines.fullScan) {
        for (const value of handles.keys()) pairedRoots.delete(value)
      } else {
        // A direct edit leaves an untouched root link out of the patch.
        // Nested edits can reach the root through that link. Compare each
        // node locally, then propagate differences to every parent.
        const changed = new Set<object>()
        const bytes = (v: object) =>
          v instanceof ArrayBuffer ||
          (typeof SharedArrayBuffer !== `undefined` &&
            v instanceof SharedArrayBuffer)
            ? new Uint8Array(v)
            : v
        for (const [value, base] of baselines) {
          if (value === copy && !modified) continue
          // A view and its buffer share every byte, including the bytes
          // outside the view's visible range. Compare the buffer only once.
          if (isView(value)) continue
          pairedRoots.delete(value)
          if (!draftValuesEqual(bytes(value), bytes(base), pairedRoots))
            changed.add(value)
          pairedRoots.set(value, base)
        }
        // A read or a revert has no changes to propagate.
        if (changed.size) {
          const parents = new Map<object, Array<object>>()
          for (const value of baselines.keys()) parents.set(value, [])
          for (const value of baselines.keys()) {
            if ((value === copy && !modified) || changed.has(value)) continue
            let children
            if (isView(value)) children = [value.buffer]
            else if (isCollection(value)) children = value.values()
            else {
              children = Object.values(value)
              for (const key of Object.getOwnPropertySymbols(value))
                children.push(Reflect.get(value, key))
            }
            for (const child of children) parents.get(child)?.push(value)
          }
          for (const value of changed) {
            pairedRoots.set(value, value)
            for (const parent of parents.get(value)!) changed.add(parent)
          }
        }
      }
    }
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(copy)) {
      const value: unknown = copy[key]
      if (
        !hasOwn(target, key) ||
        !draftValuesEqual(
          value,
          hasOwn(before, key) ? before[key] : target[key],
          pairedRoots,
        )
      ) {
        defineDataProperty(result, key, value)
      }
    }
    for (const key of Object.keys(original)) {
      if (!hasOwn(copy, key)) defineDataProperty(result, key, undefined)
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
  if (!isPlainObject(value)) return false
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    // A getter may return a new value on each read; the proxy reads it once.
    const { value: field, get } = Object.getOwnPropertyDescriptor(value, key)!
    if (get || isObject(field)) return false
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
      if (!Object.hasOwn(draft, key)) continue
      const value = (draft as Record<string, unknown>)[key]
      const before = original[key]
      // Compare as the proxy does; only a hidden field can hold an object.
      if (!Object.hasOwn(original, key) || !draftValuesEqual(value, before)) {
        defineDataProperty(changes, key, value)
        if (isObject(value)) assignedObject = true
      }
    }
    for (const key in original) {
      if (Object.hasOwn(original, key) && !Object.hasOwn(draft, key))
        defineDataProperty(changes, key, undefined)
    }
    // A callback may assign objects; detach them as the proxy path does.
    return assignedObject ? deepClone(changes, undefined, true) : changes
  })
}
