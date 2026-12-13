/**
 * A utility for creating a proxy that captures changes to an object
 * and provides a way to retrieve those changes.
 */

import { DRAFT, ROW, deepEqualsInternal, isTemporal } from './utils'
import { codedMessage, devBuild } from './error-message'

const { getOwnPropertyDescriptor, hasOwn, getOwnPropertySymbols } = Object
const { isView } = ArrayBuffer
const { ownKeys } = Reflect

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
 * Set of Map/Set iterator methods.
 */
const MAP_SET_ITERATOR_METHODS = [
  `entries`,
  `keys`,
  `values`,
  `forEach`,
  Symbol.iterator,
]

function isObject(value: unknown): value is object {
  return value !== null && typeof value === `object`
}

function isCollection(
  value: unknown,
): value is Map<unknown, unknown> | Set<unknown> {
  return value instanceof Map || value instanceof Set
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
type CloneTable<V> = Map<object, V> & {
  fullScan?: boolean
  buffers?: Array<ArrayBufferLike>
}

function deepClone<T extends unknown>(
  obj: T,
  visited: CloneTable<unknown> = new Map(),
  detach = false,
): T {
  // Skip primitives before consulting the identity table.
  if (!isObject(obj)) return obj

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
    if (obj instanceof Date) special = new Date(obj)
    else if (obj instanceof URL) special = new URL(obj.href)
    else if (obj instanceof RegExp) {
      special = new RegExp(obj)
      ;(special as RegExp).lastIndex = obj.lastIndex
    } else if (isView(obj)) {
      // Native typed arrays own BYTES_PER_ELEMENT. Subclasses inherit
      // it and may accept only a length, so copy their elements explicitly.
      const buffer = deepClone(obj.buffer, visited, detach)
      if ('length' in obj) {
        const view = obj as unknown as TypedArray
        const Constructor = Object.getPrototypeOf(obj).constructor as {
          new (length: number): TypedArray
          new (
            buffer: ArrayBufferLike,
            offset: number,
            length: number,
          ): TypedArray
        }
        if (hasOwn(Constructor, 'BYTES_PER_ELEMENT')) {
          special = new Constructor(buffer, obj.byteOffset, view.length)
        } else {
          const clone = new Constructor(view.length)
          clone.set(view)
          special = clone
        }
      } else special = new DataView(buffer, obj.byteOffset, obj.byteLength)
    } else if (isCollection(obj)) {
      const clone =
        obj instanceof Map ? new Map<unknown, unknown>() : new Set<unknown>()
      visited.set(obj, clone)
      obj.forEach((value, key) => {
        const child = deepClone(value, visited, detach)
        if (clone instanceof Map) clone.set(key, child)
        else clone.add(child)
      })
      return clone as T
    } else {
      // The native slice checks the buffer brand across realms.
      for (const Type of [ArrayBuffer, globalThis.SharedArrayBuffer]) {
        try {
          const slice: (start: number) => ArrayBufferLike = Type.prototype.slice
          special = slice.call(obj, 0)
          ;(visited.buffers ??= []).push(obj as unknown as ArrayBufferLike)
          break
        } catch {
          // Only the native slice accepts a real buffer across realms.
        }
      }
      if (!special && detach) return obj
    }
    if (special) {
      visited.set(obj as object, special)
      return special as T
    }
  }

  // Handle Temporal objects (including plain-object TemporalLike values)
  if (isTemporal(obj)) return obj

  const clone: Record<PropertyKey, unknown> = {}
  visited.set(obj as object, clone)
  const source = obj as Record<PropertyKey, unknown>
  // Copy string keys and all own symbols in native order. Assign each
  // detached value once.
  const keys: Array<string | symbol> = Object.keys(source)
  for (const symbol of getOwnPropertySymbols(source)) keys.push(symbol)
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
  // All handles in this graph use the same traps and identity tables.
  const valueCopies = new Map<object, object>()
  // A replacement collection can contain the caller's objects or draft
  // handles. Keep its live slots, indexed by their private identities.
  const slots = new Map<object, Map<unknown, unknown>>()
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

  function track(container: object, entry: unknown, key?: PropertyKey) {
    const value = member(container, entry, key)
    return isProxiableObject(value) ? draft(value) : value
  }

  // Take a single snapshot of source getters. Do not evaluate them again
  // when the callback writes a field or the final patch compares values.
  const plain = isPlainObject(target)
  let shallow = plain
  const original = plain ? { ...target } : target
  for (const key of getOwnPropertySymbols(target)) {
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
      before = {} as T
      baselines.set(copy, before)
      for (const key of ownKeys(original)) {
        const current = deepClone(original[key], valueCopies)
        defineDataProperty(before, key, deepClone(current, baselines))
      }
      for (const key of ownKeys(copy))
        copy[key as keyof T] = resolve(copy[key]) as T[keyof T]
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
    for (const key in traps) Reflect.deleteProperty(traps, key)
    Object.setPrototypeOf(traps, new Proxy({}, { get: fail }))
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

      // A fixed field must return its exact value. The final comparison
      // still sees edits made through this raw private member.
      if (desc?.configurable === false && !desc.writable)
        return member(ptarget, current, prop)

      if (typeof current === `function`) {
        const value = current
        // A function stored as data is returned as stored, like any value. A
        // call then sees the draft as `this`, so its writes are tracked. A
        // constructor is not a method. Only inherited methods (Array, Map,
        // Set) need the handling below.
        if (desc || prop === `constructor`) return value

        if (Array.isArray(ptarget)) return value.bind(receiver)
        const collection = isCollection(ptarget)
        // Use the native live iterator, but expose tracked values. Editing an entry
        // changes its owned draft copy in place; it must not delete/reinsert a Set slot.
        return (...args: Array<unknown>) => {
          check()
          if (collection && MAP_SET_ITERATOR_METHODS.includes(prop)) {
            const isMap = ptarget instanceof Map
            if (prop === `forEach`) {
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

            const entries: Iterator<unknown> = ptarget.entries()
            return {
              next() {
                check()
                const result = entries.next()
                if (!result.done) {
                  const [key, entry] = result.value as [unknown, unknown]
                  if (isMap && prop === 'keys') result.value = key
                  else {
                    const tracked = track(ptarget, entry)
                    result.value =
                      prop === 'entries' || (isMap && prop === Symbol.iterator)
                        ? [isMap ? key : tracked, tracked]
                        : tracked
                  }
                }
                return result
              },
              [Symbol.iterator]() {
                return this
              },
            }
          }
          if (ptarget instanceof Set) {
            // Membership tests must not take a snapshot of a future insertion.
            const input = unwrapDraft(args[0])
            const privateMember =
              prop === 'add'
                ? resolve(input)
                : (valueCopies.get(input as object) ?? input)
            args[0] = fields?.get(privateMember) ?? privateMember
          }
          if (prop === 'set') {
            if (collection) args[1] = resolve(unwrapDraft(args[1]))
            else args[0] = unwrapDraft(args[0])
          }
          const result = value.apply(ptarget, args)
          if (collection && prop === 'get') return track(ptarget, result)
          if (isView(ptarget) && prop === 'subarray') return draft(result)
          // Map, Set and typed-array mutators return their receiver
          // except for clear, delete and typed-array set.
          if (
            (collection || isView(ptarget)) &&
            (['clear', 'delete', 'set'].includes(prop as string) ||
              (result === ptarget && prop !== 'valueOf'))
          )
            modified = true
          return result === ptarget ? receiver : result
        }
      }

      return track(ptarget, current, prop)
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
        value = isObject(resolved)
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
  function report(): Record<string | symbol, any> {
    check()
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
      if (!baselines.fullScan) {
        pairedRoots = new Map(baselines)
        for (const value of handles.keys()) pairedRoots.delete(value)
      } else {
        // A root-only edit leaves an untouched self link out of the patch.
        // A view exposes every byte of its backing store via .buffer.
        pairedRoots = new Map()
        if (!modified) pairedRoots.set(copy, before)
        // Compare each buffer once, including bytes outside a view.
        for (const buffer of baselines.buffers ?? []) {
          const base = baselines.get(buffer) as ArrayBufferLike
          pairedRoots.set(
            buffer,
            draftValuesEqual(new Uint8Array(buffer), new Uint8Array(base))
              ? base
              : buffer,
          )
        }
        // Reuse each child's result when comparing its parents. The
        // equality check handles cycles and any links not yet paired.
        for (const [value, base] of [...baselines].reverse()) {
          if (pairedRoots.has(value)) continue
          const same = isView(value)
            ? pairedRoots.get(value.buffer) !== value.buffer
            : draftValuesEqual(value, base, pairedRoots)
          pairedRoots.set(value, same ? base : value)
        }
      }
    }
    return changes(copy, target, original, before, pairedRoots)
  }
  return { proxy: draft(copy), getChanges: report }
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
  return withArrayChangeTracking([target], ([proxy]) => callback(proxy!))[0]!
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
    if (!hasOwn(value, key)) continue
    // A getter may return a new value on each read; the proxy reads it once.
    const { value: field, get } = getOwnPropertyDescriptor(value, key)!
    if (get || isObject(field)) return false
  }
  return getOwnPropertySymbols(value).length === 0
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
  return drafts.map((draft, index) => changes(draft, targets[index]!))
}

function changes(
  draft: object,
  target: object,
  original?: object,
  before?: Record<string, unknown>,
  paired?: Map<object, object>,
) {
  const patch: Record<string, unknown> = {}
  let assignedObject = false
  for (const key of Object.keys(draft)) {
    const value = (draft as Record<string, unknown>)[key]
    const previous =
      before && hasOwn(before, key)
        ? before
        : (target as Record<string, unknown>)
    // A hidden field still supplies its original value after a write.
    if (
      !hasOwn(target, key) ||
      !draftValuesEqual(value, previous[key], paired)
    ) {
      defineDataProperty(patch, key, value)
      if (!original && isObject(value)) assignedObject = true
    }
  }
  for (const key of Object.keys(original ?? target)) {
    if (!hasOwn(draft, key)) defineDataProperty(patch, key, undefined)
  }
  // A callback may assign objects; detach them as the proxy path does.
  return assignedObject ? deepClone(patch, undefined, true) : patch
}
