import { Temporal } from 'temporal-polyfill'
import {
  equalHashValues,
  hash,
  registerOpaqueHash,
} from '../src/hashing/hash.js'
import { colliding } from './hash-collision-support.js'
import { SYMBOLS, TEMPORALS } from './hash-identity-grammar-oracle.js'
import type { RefKind, Spec } from './hash-identity-grammar-oracle.js'

// Production driver support for the hash identity oracles: `realize` builds a
// JavaScript value from a spec of hash-identity-grammar-oracle.ts, choosing
// the representations that D2 identity ignores by a seeded coin, and `MODULES`
// names the two hash modules under test. hash-identity-oracle.property.test.ts
// (acyclic pairs) and hash-identity-cycles-oracle.property.test.ts (cyclic
// pairs) share this file. It holds no model and no law.

// A NaN with payload bits that are not the canonical pattern. V8 keeps the
// bits through a variable, a property, and `DataView.setFloat64`, so a hash
// that fed the raw bits to the stream would tell two NaNs apart.
const PAYLOAD_NAN = (() => {
  const words = new Uint32Array(2)
  words[0] = 0x00000001
  words[1] = 0x7ff80001
  return new Float64Array(words.buffer)[0]!
})()

// Reference leaves are shared by both sides of a pair: equal ids are the same
// object, and different ids are different objects with the same contents.
const refs = new Map<string, object>()
// Plain objects held as RegExp headers: one per id, so a pair that names the
// same id holds the same object and compares equal by `===`.
const objectHeaders = new Map<number, object>()
export function objectHeader(id: number): object {
  let value = objectHeaders.get(id)
  if (value === undefined) {
    value = {}
    objectHeaders.set(id, value)
  }
  return value
}

function refObject(kind: RefKind, id: number): object {
  const name = `${kind}:${id}`
  let value = refs.get(name)
  if (value === undefined) {
    if (kind === `fn`) value = () => 0
    else if (kind === `file`) value = new File([`x`], `f.txt`)
    else if (kind === `bigbin`) value = new Uint8Array(200)
    else {
      value = { state: 1 }
      registerOpaqueHash(value)
      colliding.registerOpaqueHash(value)
    }
    refs.set(name, value)
  }
  return value
}

// ---------------------------------------------------------------------------
// Realization. Each side is built as fresh objects. `seed` varies property
// order, prototypes, hidden properties, carriers, and signed zero; none of
// them changes the identity.

export function realize(spec: Spec, seed: number): unknown {
  let state = seed >>> 0 || 1
  const coin = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % 2 === 1
  }
  const ancestors: Array<object> = []
  const shared = new Map<number, unknown>()

  function build(node: Spec): unknown {
    switch (node.k) {
      case `num`:
        return node.v === 0 && coin()
          ? -0
          : Number.isNaN(node.v) && coin()
            ? PAYLOAD_NAN
            : node.v
      case `str`:
      case `bool`:
      case `big`:
        return node.v
      case `null`:
        return null
      case `undef`:
        return undefined
      case `sym`:
        return SYMBOLS[node.id]
      case `ref`:
        return refObject(node.kind, node.id)
      case `date`:
        return new Date(node.t)
      case `bin`:
        return coin() ? Buffer.from(node.bytes) : new Uint8Array(node.bytes)
      case `temporal`: {
        const [type, text] = TEMPORALS[node.i]!
        return (Temporal[type] as { from: (text: string) => unknown }).from(
          text,
        )
      }
      case `regex`: {
        const value = new RegExp(node.source, node.flags)
        value.lastIndex =
          typeof node.lastIndex === `number`
            ? node.lastIndex
            : (objectHeader(node.lastIndex.id) as never)
        return container(value, () => {
          if (node.p) Object.assign(value, { p: build(node.p) })
        })
      }
      case `array`: {
        const value: Array<unknown> = []
        value.length = node.items.length
        return container(value, () => {
          node.items.forEach((item, index) => {
            if (item !== null) value[index] = build(item)
          })
          if (node.p) Object.assign(value, { p: build(node.p) })
        })
      }
      case `twice`: {
        const first = build(node.child)
        return [first, coin() ? first : build(node.child)]
      }
      case `shared`: {
        if (!shared.has(node.id)) shared.set(node.id, build(node.child))
        return shared.get(node.id)
      }
      case `map`: {
        const value = new Map<unknown, unknown>()
        return container(value, () => {
          for (const [key, child] of node.entries)
            value.set(build(key), build(child))
          if (coin()) Object.assign(value, { extra: 1 })
        })
      }
      case `set`: {
        const value = new Set<unknown>()
        return container(value, () => {
          for (const item of node.items) value.add(build(item))
          if (coin()) Object.assign(value, { extra: 1 })
        })
      }
      case `obj`: {
        const value: Record<PropertyKey, unknown> = coin()
          ? Object.create(coin() ? null : Carrier.prototype)
          : {}
        return container(value, () => {
          const entries = coin() ? [...node.entries].reverse() : node.entries
          for (const [key, child] of entries) value[key] = build(child)
          // Either insertion order: the hash must sort symbol keys by identity.
          const syms = coin() ? [...node.syms].reverse() : node.syms
          for (const [id, child] of syms) value[SYMBOLS[id]!] = build(child)
          // A hidden property is invisible to identity whatever its name. The
          // name `undefined` is the one a comparison that reads one key past
          // the end of a key list would look up, so it is in the grammar.
          if (coin())
            Object.defineProperty(value, coin() ? `hidden` : `undefined`, {
              value: coin(),
            })
        })
      }
      case `back`:
        return ancestors[ancestors.length - node.up]
    }
  }
  function container<T extends object>(value: T, fill: () => void): T {
    ancestors.push(value)
    fill()
    ancestors.pop()
    return value
  }
  return build(spec)
}

class Carrier {}

export type Module = {
  name: string
  hash: (value: unknown) => number
  equalHashValues: (left: unknown, right: unknown) => boolean
}
export const MODULES: ReadonlyArray<Module> = [
  { name: `native`, hash, equalHashValues },
  {
    name: `colliding markers`,
    hash: colliding.hash,
    equalHashValues: colliding.equalHashValues,
  },
]
