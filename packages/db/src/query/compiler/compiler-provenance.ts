import { map, reduce, serializeValue } from '@tanstack/db-ivm'
import type { IStreamBuilder } from '@tanstack/db-ivm'
import type { ValueIdentity } from '../equality-value-identity.js'

const RAW = Symbol(`compilerContribution`)
type Provenance = {
  identity: unknown
  publicValue?: unknown
  hasPublicValue: boolean
}
const scopes = new WeakMap<ValueIdentity, WeakMap<object, Provenance>>()

function scope(identity: ValueIdentity): WeakMap<object, Provenance> {
  let values = scopes.get(identity)
  if (!values) scopes.set(identity, (values = new WeakMap()))
  return values
}

/** Register only a newly allocated compiler carrier, never an authored value. */
export function deriveCompilerValue<T extends object>(
  value: T,
  identity: unknown,
  values: ValueIdentity,
  ...publicValue: [] | [unknown]
): T {
  scope(values).set(value, {
    identity,
    publicValue: publicValue[0],
    hasPublicValue: publicValue.length === 1,
  })
  return value
}

export function compilerIdentity(
  value: unknown,
  values: ValueIdentity,
): unknown {
  if (
    value !== null &&
    (typeof value === `object` || typeof value === `function`)
  ) {
    const known = scope(values).get(value)
    if (known) return known.identity
  }
  return values.exact(value)
}

export function compilerPublicValue(
  value: unknown,
  values?: ValueIdentity,
): { value: unknown } | undefined {
  if (
    !values ||
    value === null ||
    (typeof value !== `object` && typeof value !== `function`)
  )
    return undefined
  const known = scope(values).get(value)
  return known?.hasPublicValue ? { value: known.publicValue } : undefined
}

export type OpaqueCompilerValue<T> = { identity: string; [RAW]: T }

/** Only the determining compiler identity is visible to structural indexes. */
export function opaqueCompilerValue<T>(
  value: T,
  values: ValueIdentity,
  ...identity: [] | [unknown]
): OpaqueCompilerValue<T> {
  const packet = Object.defineProperty({ identity: `` }, RAW, {
    value,
  }) as OpaqueCompilerValue<T>
  // With no explicit identity this is a new output created inside reduce and
  // retained by D2. Its eventual negative uses this same packet.
  packet.identity = serializeValue(
    identity.length === 1 ? identity[0] : values.exact(packet),
  )
  return packet
}

export function readCompilerValue<T>(packet: OpaqueCompilerValue<T>): T {
  return packet[RAW]
}

/** D2, rather than a parallel ledger, owns both input and prior output state. */
export function reduceCompilerOutput<K, V, R>(
  input: IStreamBuilder<[K, V]>,
  values: ValueIdentity,
  identify: (value: V) => unknown,
  project: (current: Array<[V, number]>) => Array<[R, number]>,
): IStreamBuilder<[K, R]> {
  return input.pipe(
    map(
      ([key, value]) =>
        [key, opaqueCompilerValue(value, values, identify(value))] as [
          K,
          OpaqueCompilerValue<V>,
        ],
    ),
    reduce((current: Array<[OpaqueCompilerValue<V>, number]>) =>
      project(
        current.map(([packet, weight]): [V, number] => [
          readCompilerValue(packet),
          weight,
        ]),
      ).map(([value, weight]): [OpaqueCompilerValue<R>, number] => [
        opaqueCompilerValue(value, values),
        weight,
      ]),
    ),
    map(([key, packet]) => [key, readCompilerValue(packet)] as [K, R]),
  )
}
