import { map, reduce, serializeValue } from '@tanstack/db-ivm'
import type { IStreamBuilder } from '@tanstack/db-ivm'
import type { ValueIdentity } from '../equality-value-identity.js'

const RAW = Symbol(`compilerContribution`)
type Provenance = {
  values: ValueIdentity
  identity: unknown
  publicValue?: unknown
  hasPublicValue: boolean
  // A carrier registered by another compilation keeps that scope's record.
  next?: Provenance
}

// A private field stamps provenance on the carrier itself. Reflection,
// spreading and structural comparison cannot see it, as with a side table,
// but a stamp avoids the per-row weak-table insertion and its GC cost.
const Carrier = function (value: object) {
  return value
} as unknown as new (value: object) => object
class Stamp extends Carrier {
  #provenance: Provenance | undefined
  static read(value: object, values: ValueIdentity): Provenance | undefined {
    let known = #provenance in value ? value.#provenance : undefined
    while (known && known.values !== values) known = known.next
    return known
  }
  static write(value: object, provenance: Provenance): void {
    if (!(#provenance in value)) new Stamp(value)
    let known = (value as Stamp).#provenance
    while (known && known.values !== provenance.values) known = known.next
    if (known) Object.assign(known, provenance)
    else {
      provenance.next = (value as Stamp).#provenance
      ;(value as Stamp).#provenance = provenance
    }
  }
}

/** Register only a newly allocated compiler carrier, never an authored value. */
export function deriveCompilerValue<T extends object>(
  value: T,
  identity: unknown,
  values: ValueIdentity,
  ...publicValue: [] | [unknown]
): T {
  Stamp.write(value, {
    values,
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
    const known = Stamp.read(value, values)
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
  const known = Stamp.read(value, values)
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
  packet.identity = serializeIdentity(
    identity.length === 1 ? identity[0] : values.exact(packet),
  )
  return packet
}

// Compiler identities are trees of arrays and primitives. Encode those
// directly: a tree of arrays, strings, finite numbers, booleans and null
// encodes exactly as serializeValue's JSON form. Other primitives use bare
// tokens that neither JSON nor serializeValue's `~` form can produce, so the
// two encodings never collide. Any other object falls back to serializeValue.
function encodeIdentity(value: unknown): string | undefined {
  switch (typeof value) {
    case `string`:
      return JSON.stringify(value)
    case `number`:
    case `boolean`:
    case `undefined`:
      return String(value)
    case `bigint`:
      return `${value}n`
  }
  if (value === null) return `null`
  if (!Array.isArray(value)) return undefined
  let encoded = `[`
  for (let index = 0; index < value.length; index++) {
    const item = encodeIdentity(value[index])
    if (item === undefined) return undefined
    encoded += index === 0 ? item : `,${item}`
  }
  return `${encoded}]`
}

function serializeIdentity(identity: unknown): string {
  return encodeIdentity(identity) ?? serializeValue(identity)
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
