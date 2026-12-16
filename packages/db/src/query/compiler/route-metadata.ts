import { VIRTUAL_PROP_NAMES } from '../../virtual-props.js'
import { isPlainObject } from '../../utils/type-guards.js'
import { getParentContextValue } from '../equality-value-identity.js'
import type { NamespacedRow } from '../../types.js'

const ROUTED_SCALAR_VALUE = Symbol(`tanstack_db_routed_scalar_value`)
const ROUTE_METADATA = Symbol(`tanstack_db_route_metadata`)
export const INCLUDES_PUBLIC_KEY = Symbol(`includesPublicKey`)
const SOURCE_METADATA = Symbol(`sourceMetadata`)
const SOURCE_ROUTING = Symbol(`sourceRouting`)
export const ROW_METADATA = Symbol(`rowMetadata`)
export type RowMetadata = Partial<
  Record<(typeof VIRTUAL_PROP_NAMES)[number], unknown>
>

export const INCLUDES_ROUTING = Symbol(`includesRouting`)
const INTERNAL_ROUTE_KEYS = [
  ROUTE_METADATA,
  INCLUDES_PUBLIC_KEY,
  SOURCE_METADATA,
  ROW_METADATA,
  SOURCE_ROUTING,
]
const INTERNAL_CALLBACK_KEYS = [...INTERNAL_ROUTE_KEYS, INCLUDES_ROUTING]

type PublicContainer = {
  value: object
  properties: Record<
    PropertyKey,
    PropertyDescriptor & { child?: PublicContainer }
  >
  parents: Array<PublicContainer>
  copy?: object
}

export type RouteMetadata = {
  correlationKey: unknown
  parentContext: unknown
}

export function attachRouteMetadata<T extends object>(
  value: T,
  correlationKey: unknown,
  parentContext: unknown,
): T {
  const target = value as { [ROUTE_METADATA]?: RouteMetadata }
  target[ROUTE_METADATA] = { correlationKey, parentContext }
  return value
}

// Check for a compiler tag before reading it. A source proxy may handle
// arbitrary property reads, including reads of unknown symbols.
function hasTag<K extends symbol>(
  value: unknown,
  key: K,
): value is Record<K, unknown> {
  return value !== null && typeof value === `object` && key in value
}

export function getRouteMetadata(value: unknown): RouteMetadata | undefined {
  return hasTag(value, ROUTE_METADATA)
    ? (value[ROUTE_METADATA] as RouteMetadata)
    : undefined
}

export function attachRouteMetadataToResult(
  value: unknown,
  correlationKey: unknown,
  parentContext: unknown,
  publicKey: unknown,
): unknown {
  return attachRouteMetadata(
    {
      ...(isPlainObject(value) ? value : { [ROUTED_SCALAR_VALUE]: value }),
      [INCLUDES_PUBLIC_KEY]: publicKey,
    },
    correlationKey,
    parentContext,
  )
}

/**
 * Wrap a source row with route metadata in a lightweight envelope instead of
 * cloning the row to attach internal symbols that wrapInputRow would
 * immediately strip via Object.getOwnPropertyDescriptors/defineProperties.
 */
export function createRoutedEnvelope(
  value: unknown,
  correlationKey: unknown,
  parentContext: unknown,
  publicKey: unknown,
): object {
  const hasRouting = hasTag(value, INCLUDES_ROUTING)
  const clean =
    hasRouting ||
    hasTag(value, ROUTE_METADATA) ||
    hasTag(value, INCLUDES_PUBLIC_KEY)
      ? stripInternalCallbackMetadata(value)
      : value
  const envelope: Record<PropertyKey, unknown> = {
    [ROUTED_SCALAR_VALUE]: clean,
    [INCLUDES_PUBLIC_KEY]: publicKey,
  }
  if (hasRouting) {
    envelope[INCLUDES_ROUTING] = (value as Record<PropertyKey, unknown>)[
      INCLUDES_ROUTING
    ]
  }
  return attachRouteMetadata(envelope, correlationKey, parentContext)
}

/** An envelope's value may itself be nullish. */
export function unwrapRoutedValue(value: unknown): unknown {
  return hasTag(value, ROUTED_SCALAR_VALUE) ? value[ROUTED_SCALAR_VALUE] : value
}

/** Give FROM and JOIN rows the same route and callback namespace. */
export function wrapInputRow(
  alias: string,
  row: unknown,
  metadata?: RowMetadata | null,
  hasInternalState = true,
): NamespacedRow {
  if (!hasInternalState) return { [alias]: row } as NamespacedRow
  const route = getRouteMetadata(row)
  const namespaced: Record<PropertyKey, unknown> = {
    ...getParentContextValue(route?.parentContext),
    [alias]: hasTag(row, ROUTED_SCALAR_VALUE)
      ? row[ROUTED_SCALAR_VALUE]
      : stripInternalCallbackMetadata(row),
  }
  // Routing belongs to the namespace. Expression reads never need to
  // probe the source value for a second copy of the route.
  if (route) {
    namespaced[ROUTE_METADATA] = route
    namespaced[INCLUDES_PUBLIC_KEY] = (row as Record<PropertyKey, unknown>)[
      INCLUDES_PUBLIC_KEY
    ]
  }
  if (metadata !== undefined)
    namespaced[SOURCE_METADATA] = { [alias]: metadata }
  if (hasTag(row, INCLUDES_ROUTING))
    namespaced[SOURCE_ROUTING] = { [alias]: row[INCLUDES_ROUTING] }
  return namespaced as NamespacedRow
}

/** Attribution and include routing belong to the namespace, never source data. */
export function getSourceMetadata(
  row: Record<PropertyKey, unknown>,
  alias: string,
): RowMetadata | null {
  const metadata = row[SOURCE_METADATA] as
    Record<string, RowMetadata | null> | undefined
  if (metadata && Object.hasOwn(metadata, alias)) return metadata[alias]!
  const source = row[alias]
  if (source == null || typeof source !== `object`) return null
  const result: RowMetadata = {}
  for (const name of VIRTUAL_PROP_NAMES)
    if (name in source) result[name] = (source as Record<string, unknown>)[name]
  return result
}

export function getSourceRouting(
  row: Record<PropertyKey, unknown>,
  alias: string,
): unknown {
  return (row[SOURCE_ROUTING] as Record<string, unknown> | undefined)?.[alias]
}

/** The join already copied the main namespace. The per-alias maps are
 * immutable, so only two contributing sides require a new map. */
export function mergeSourceContext(
  target: Record<PropertyKey, unknown>,
  right: Record<PropertyKey, unknown>,
): void {
  for (const field of [SOURCE_METADATA, SOURCE_ROUTING]) {
    const incoming = right[field]
    if (incoming)
      target[field] = target[field]
        ? { ...(target[field] as object), ...(incoming as object) }
        : incoming
  }
}

/** Restore namespace state after resolving its public include paths. */
export function restoreInternalRouteMetadata(
  target: Record<PropertyKey, unknown>,
  source: object,
): void {
  for (const key of INTERNAL_ROUTE_KEYS)
    if (Object.hasOwn(source, key))
      target[key] = (source as Record<PropertyKey, unknown>)[key]
}

/** Remove private route state from a known result root. */
export function stripInternalRouteMetadata(value: unknown): unknown {
  return stripInternalMetadata(value, INTERNAL_ROUTE_KEYS)
}

/** Remove compiler-owned keys before invoking user code, at the known scope. */
export function stripInternalCallbackMetadata(value: unknown): unknown {
  return stripInternalMetadata(value, INTERNAL_CALLBACK_KEYS)
}

function stripInternalMetadata(
  value: unknown,
  keys: ReadonlyArray<symbol>,
): unknown {
  if (!isPublicContainer(value)) return value
  for (const key of keys)
    if (Object.hasOwn(value, key)) {
      const properties: Record<PropertyKey, PropertyDescriptor> =
        Object.getOwnPropertyDescriptors(value)
      for (const omitted of keys) delete properties[omitted]
      return Object.defineProperties(
        createPublicContainerShell(value),
        properties,
      )
    }
  return value
}

/** Copy only paths changed by a leaf transform or an omitted private key. */
export function transformPublicContainers(
  value: unknown,
  transformLeaf: (value: unknown) => unknown,
  omittedKeys: ReadonlySet<PropertyKey>,
): unknown {
  const rootReplacement = transformLeaf(value)
  if (!Object.is(rootReplacement, value)) return rootReplacement
  if (!isPublicContainer(value)) return value

  const containers = new Map<object, PublicContainer>()
  const queue: Array<PublicContainer> = []
  const markDirty = (container: PublicContainer) => {
    if (container.copy) return
    container.copy = createPublicContainerShell(container.value)
    queue.push(container)
  }
  const visit = (current: object): PublicContainer => {
    const existing = containers.get(current)
    if (existing) return existing
    const container: PublicContainer = {
      value: current,
      properties: Object.getOwnPropertyDescriptors(current),
      parents: [],
    }
    containers.set(current, container)
    for (const key of Reflect.ownKeys(container.properties)) {
      if (omittedKeys.has(key)) {
        delete container.properties[key]
        markDirty(container)
        continue
      }
      const descriptor = container.properties[key]!
      if (!descriptor.enumerable || !(`value` in descriptor)) continue
      const child = descriptor.value
      descriptor.value = transformLeaf(child)
      if (!Object.is(descriptor.value, child)) markDirty(container)
      else if (isPublicContainer(child)) {
        descriptor.child = visit(child)
        descriptor.child.parents.push(container)
      }
    }
    return container
  }
  const root = visit(value)
  for (const container of queue) {
    for (const parent of container.parents) markDirty(parent)
  }
  // Every dirty container has a shell before linking children, so shared
  // references and cycles point to the same copy without a second recursion.
  for (const container of queue) {
    for (const key of Reflect.ownKeys(container.properties)) {
      const descriptor = container.properties[key]!
      if (descriptor.child)
        descriptor.value = descriptor.child.copy ?? descriptor.child.value
    }
    Object.defineProperties(container.copy!, container.properties)
  }
  return root.copy ?? value
}

/** Allocate a descriptor-copy target without losing array prototypes. */
export function createPublicContainerShell(value: object): object {
  const prototype = Object.getPrototypeOf(value)
  return Array.isArray(value)
    ? Object.setPrototypeOf([], prototype)
    : Object.create(prototype)
}

export function isPublicContainer(value: unknown): value is object {
  return Array.isArray(value) || isPlainObject(value)
}
