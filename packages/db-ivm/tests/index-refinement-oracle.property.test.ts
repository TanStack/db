/**
 * # Does an Index hold exactly the summed multiplicity of each value?
 *
 * Law and source: an `Index` maps each key to a consolidated multiset of
 * values. Adding `[value, m]` changes that value's multiplicity by `m` (a
 * zero multiplicity is a no-op), and `get(key)` returns one entry per distinct
 * value whose summed multiplicity is not zero, with no duplicate identities
 * and no zero-multiplicity entries. Presence (`hasPresence`,
 * `getConsolidatedMultiplicity`, `getPresenceKeys`) tracks the non-zero sum of
 * multiplicities per key. Two values are the same when they have the same D2
 * value identity (`equalHashValues`): `NaN` equals `NaN`, `-0` equals `0`,
 * values of different types differ, and distinct values that share a 32-bit
 * hash digest remain distinct. Join, reduce, orderBy, and top-K store their
 * state in an `Index`, so this law carries every operator that keys rows by
 * source key.
 *
 * Why an example can miss the failure: the Index stores an array value whose
 * first element is a string, number, or bigint under that element, the
 * prefix, and compares prefixes before falling back to a `ValueMap`. Integer
 * and string prefixes behave, so a prefix comparison that disagrees with `Map`
 * shows only for `NaN`. A promoted hash store that keys by 32-bit digest alone
 * passes uncollided tests and silently merges distinct values on a hash
 * collision. A large linear bucket passes when rows differ in their first field
 * and degrades to O(N^2) structural walks when a large shared-structure field
 * precedes the differing field. A `get` that returns the list that the Index
 * stores passes until a caller changes the Index while it walks the result,
 * as `reduce` does.
 *
 * With `prefixIdentity`, the producer promises that a value's prefix
 * determines it, so values under one key with the same prefix are one value
 * whatever their payloads. Unprefixed values keep their structural identity;
 * merging them would join values that differ. Each history runs in both
 * modes, with and without presence tracking. `keys()` enumerates exactly
 * the retained keys, even when opposite nonzero value weights sum to zero.
 * `getPresenceKeys()` enumerates exactly the nonzero key sums. Every disabled
 * presence method is read independently, so one rejection cannot hide another.
 *
 * Model: `expectedIndex` sums multiplicities in plain `Map`s under a string
 * identity built from each value's type and printed value, or from its
 * prefix alone under `prefixIdentity`, and derives presence from the summed
 * key multiplicity. It does not call the Index, `hash`, or the prefix helper.
 * An `untracked` Index (`trackPresence: false`, as a reduce index is) keeps
 * its values under the structural identity and answers `get` and `has`; the
 * model expects every presence read of it to throw. A `default` Index
 * (`new Index()`, as `join` builds its indexes) has the structural identity
 * and tracks presence: the constructor's defaults are part of the contract.
 *
 * Acceptance law (`ivm.index-refinement`, `ivm.index-bucket-promotion`, and
 * their fixed replays): a legal addition, and the `get`, `has`, and presence
 * reads after it, complete. A throw from any of them, or a `get` result that
 * is not an array of entries, ends the mode at a `rejection` checkpoint that
 * holds the error's text; the model expects no such checkpoint. Without this
 * cut a design that throws fails the test by its exception, which proves
 * nothing about a law; with it the failure is a verdict under
 * `legal operations complete`.
 *
 * History grammar: `ivm.index-refinement` extends the two-key grammar to
 * seventeen additions, including neutral zero-support inputs. Constructed
 * histories reach zero support on absent and present keys, cancellation of a
 * consolidated key multiplicity, and zero total with retained opposite weights. `ivm.index-bucket-promotion` adds up to twenty-four signed
 * additions (including zero multiplicity) across mixed and single-bucket
 * concentrated histories so generated runs and constructed histories both
 * exercise small linear buckets (`small-bucket`, <= 2 entries), hash-promoted
 * buckets (`hash-promoted-bucket`, > 2 entries), and full drains without
 * promotion. Its constructed mixed-prefix history builds one key whose prefixes
 * hold a promoted bucket beside a single value and a two-entry bucket
 * (`mixed-prefix-bucket-promoted`), demotes one promoted prefix while another
 * stays promoted (`promoted-prefix-demoted-beside-promoted`), and drains and
 * refills the key (`mixed-prefix-key-refilled`). These states are read from
 * each key's `get` result: a bucket is the entries that share a prefix, a
 * bucket of three or more entries is promoted, and it stays promoted until it
 * shrinks to one entry.
 *
 * Read-snapshot law (`ivm.index-get-snapshot`): `get` returns the entries
 * that the key holds at the call, and that array and its entries stay as they
 * were whatever the caller then adds to the Index. `reduce` relies on this: it
 * reads a key of its output Index and then changes that key while it walks the
 * result. The history chooses the bucket size, the position in the result at
 * which the caller changes the Index, the entry it changes, and whether it
 * removes that entry or raises its multiplicity. `get` is the only read of a
 * key's entries: the iterator methods that `main` had are gone, and `join`
 * reads `get` too. The history also chooses how many prefixes the rows sit
 * under (`spread`, one to three), so `get` concatenates several bucket lists,
 * and whether the caller reads the key again after its change (`reread`). The
 * law covers that second array too: it holds the entries the key holds after
 * the change, and the first array stays as it was returned.
 *
 * Collision-safety law (`ivm.index-hash-collision`): two distinct values can
 * share a 32-bit digest. Each history runs under one of two digests. The
 * `forced` digest replaces `hash` with a constant, so every value collides.
 * The `real` digest leaves `hash` alone and uses a pair of rows that a
 * birthday search found to collide: the reported `item-51277` / `item-90754`
 * pair when the module's random constants make it collide, another pair
 * otherwise. Under both, `Index`, `D2` `reduce`, and `D2` `join` must keep
 * distinct structural values separate on both sides of promotion, cancel
 * matching copies, and emit each reduce summary and join row at its signed
 * multiplicity. Each addition hashes nothing while the bucket holds at most
 * two values, every value once at the promotion, and its own value once in a
 * promoted bucket, which stays promoted until one value remains. A `shrink`
 * history opens with four rows and two retractions, so generated steps often
 * meet a promoted bucket of two values.
 * A fresh `RegExp` with a `NaN` `lastIndex` is one such row kind: its
 * hash ignores nothing that equality reads, but `lastIndex` compares with
 * `===`, so every addition is its own value that never cancels another.
 * Under the `real` digest these RegExps share a hash, because their `id` is
 * shared; the Index must keep them apart by equality.
 *
 * Update, threshold, reversed-field, and demotion work law
 * (`ivm.index-update-work`): a two-entry prefixed join update delta, its
 * initial insert, and `Index.append` must read `0` untouched trailing fields.
 * Small buckets (<= 2 distinct values) read `0` untouched trailing fields;
 * buckets past 2 promote to collision-safe hashed lookup with `0` peer reads
 * on retraction and bounded linear `O(N)` reads even when a heavy field
 * precedes the differing field; buckets that shrink back to 1 entry demote
 * back to the linear store so subsequent 2-entry updates again read `0`
 * untouched trailing fields.
 *
 * Atomic rejection law (`ivm.index-atomic-promotion`): `hash()` rejects a
 * cyclic value with a `TypeError` and a value nested deeper than its limit
 * with a `RangeError`. The Index hashes a value only when a bucket needs a
 * hashed lookup, so it does not promise which addition of such a value it
 * rejects, or that it rejects one at all. It promises two things. An addition
 * that throws leaves every entry, key, and presence observation as it was. An
 * addition that returns changes the multiset as any other addition does. A
 * history with neither kind of value never throws. The history mixes ordinary,
 * cyclic, and deep values in any order, so a rejection happens at promotion
 * and inside a bucket that is already promoted.
 *
 * Throwing-append observation (`ivm.index-append-rejection`): `join` appends a
 * whole delta `Index` with `append`, which calls `addValue` once per delta
 * entry, so a rejected entry can arrive after applied ones. No law in the
 * repository promises what a throwing `append` leaves behind: atomicity is an
 * internal invariant of the Index, not a public guarantee (maintainer decision,
 * 2026-11-30), and `ivm.index-atomic-promotion` covers one `addValue` only. The
 * property records the state after each `append` and judges only what the
 * multiset contract already promises. A non-throwing append adds the whole
 * delta. A throwing append changes no entry outside the delta, leaves each delta
 * entry at its prior or fully applied multiplicity, and leaves `has` and
 * presence equal to the entries it holds. Which delta entries stay applied is
 * internal: the throw leaves the join step and `graph.run()`, and both graph
 * owners fail closed on it. A live query crashes (the crash path of
 * collection-config-builder.ts) and never runs its graph again; an Effect
 * reports the throw once through its source-error path and disposes
 * (`effect-crash.graph-step-throws`, crash-only programming, maintainer
 * decision 2026-12-01). So no public read sees the Index after a throwing
 * `append`, and the `measured` states count the outcomes that the current
 * code produces without judging them.
 *
 * Production driver: a fresh `Index` receives each addition through
 * `addValue`, `ivm.index-update-work` also exercises `append`, and
 * `ivm.index-hash-collision` also exercises `D2` `reduce` and `join`.
 *
 * Refinement check: after each addition, `get` holds consolidated entries (no
 * duplicate identities, no zero weights), `get`, `has`, exact key enumeration,
 * and the complete presence-key set equal the model. Guarded key traversal
 * agrees with direct `get` in its order. A separate invariant property mutates
 * a retained numeric prefix and requires the next addition under its old
 * prefix to reject before admission. This fault law promises no rollback,
 * consolidated mass, existing-row preservation, or later Index usability.
 *
 * Calibrations: executable bound `calibrations` verify rejection of duplicate
 * unmerged entries, wrong multiplicities, stale presence keys, a `get` result
 * that loses an entry or shows a later multiplicity,
 * merged colliding entries across `Index`/`reduce`/`join` under both digests,
 * untouched-field reads, eager hashing below 2, unpromoted peer scans past 2,
 * O(N^2) reversed-field reads, missing demotion, and state loss or
 * multiplicity drift after a rejected addition.
 *
 * Known omissions: compaction and structural payloads beyond scalars, prefixed
 * tuples, the update-work row shapes, colliding objects other than the rows
 * named above, and cyclic or deep rejected objects remain outside this owner.
 * The reversed-field bound runs at one bucket size. The ordinary test in
 * indexes.test.ts keeps a fixed `NaN`-`lastIndex` example as a supplemental
 * unit test. Work counting,
 * memory use, and speed are laws of the Index
 * (maintainer decision, 2026-11-30): `ivm.index-update-work` and the work
 * bound of `ivm.index-bucket-promotion` enforce the work laws, and
 * `ivm.index-bucket-promotion` counts the Maps a history allocates for the
 * memory law.
 */
import { afterAll, describe, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { D2 } from '../src/d2.js'
import { MultiSet } from '../src/multiset.js'
import * as hashing from '../src/hashing/index.js'
import * as hashModule from '../src/hashing/hash.js'
import { join, output, reduce } from '../src/operators/index.js'
import { Index } from '../src/indexes.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import { distinctCollisionValues } from './distinct-incrementalization-oracle.js'
import {
  historyArbitrary,
  withCancelledMultiplicityPrefix,
  withZeroSupportPrefix,
} from './index-refinement-grammar-oracle.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../db/tests/oracle-property.js'
import type {
  Addition,
  Prefix,
  Value,
} from './index-refinement-grammar-oracle.js'

// The memory instrument of the Index laws (memory use is a law of the Index,
// maintainer decision 2026-11-30): the number of `Map`s the Index allocates.
// `PrefixMap` in indexes.ts extends the `Map` that is global when the module
// loads, so the counting class must be global before the imports above run;
// `vi.hoisted` runs first. Counting is off until `driveIndex` turns it on
// around the Index calls it measures, and the file restores the real `Map`
// when it ends. The replacement builds real Maps (it constructs `RealMap`
// with the caller's `new.target` and shares its prototype), so the Index's
// subclass, the model's Maps, and observation data are all the intrinsic
// `Map` that the framework recognizes; only the count is new.
const mapCounter = vi.hoisted(() => {
  const RealMap = globalThis.Map
  const state = { RealMap, counting: false, allocations: 0 }
  function CountingMap(
    this: unknown,
    entries?: Iterable<readonly [unknown, unknown]> | null,
  ): Map<unknown, unknown> {
    if (state.counting) state.allocations++
    // Only `new` reaches here (a Map constructor throws without it), so
    // `new.target` is the class being built: Map itself or a subclass.
    return Reflect.construct(RealMap, [entries], new.target)
  }
  CountingMap.prototype = RealMap.prototype
  Object.setPrototypeOf(CountingMap, RealMap)
  globalThis.Map = CountingMap as unknown as MapConstructor
  return state
})
afterAll(() => {
  globalThis.Map = mapCounter.RealMap
})

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// `NaN` equals `NaN` and `-0` equals `0`; the type keeps 1, '1', and 1n apart.
function scalarIdentity(value: Prefix): string {
  if (typeof value === `number`) {
    return `number:${Number.isNaN(value) ? `NaN` : String(value === 0 ? 0 : value)}`
  }
  return `${typeof value}:${String(value)}`
}

// `untracked` is an Index built with `trackPresence: false`, as a reduce index
// is. Its values use the structural identity, and every presence read throws.
// `default` is `new Index()` with no options, as `join` builds its indexes:
// the constructor's defaults, structural identity with presence tracked, are
// part of the contract.
type Mode =
  | `structural`
  | `prefixIdentity`
  | `untracked`
  | `prefixIdentityUntracked`
  | `default`

function prefixIdentityMode(mode: Mode): boolean {
  return mode === `prefixIdentity` || mode === `prefixIdentityUntracked`
}

function tracksPresence(mode: Mode): boolean {
  return mode !== `untracked` && mode !== `prefixIdentityUntracked`
}

function identity(value: Value, mode: Mode = `structural`): string {
  if (!Array.isArray(value)) return scalarIdentity(value)
  return prefixIdentityMode(mode)
    ? `[${scalarIdentity(value[0])}]`
    : `[${scalarIdentity(value[0])},${scalarIdentity(value[1])}]`
}

function expectedIndex(
  additions: ReadonlyArray<Addition>,
  mode: Mode,
): Map<string, Map<string, number>> {
  const keys = new Map<string, Map<string, number>>()
  for (const { key, value, multiplicity } of additions) {
    if (multiplicity === 0) continue
    const values = keys.get(key) ?? new Map<string, number>()
    const id = identity(value, mode)
    const sum = (values.get(id) ?? 0) + multiplicity
    if (sum === 0) values.delete(id)
    else values.set(id, sum)
    if (values.size === 0) keys.delete(key)
    else keys.set(key, values)
  }
  return keys
}

// ---------------------------------------------------------------------------
// History grammar: `historyArbitrary`, in index-refinement-grammar-oracle.ts.
// Its fixed-seed census is in index-refinement-grammar.test.ts.
// ---------------------------------------------------------------------------

const add = (value: Value, multiplicity: number): Addition => ({
  key: `k1`,
  value,
  multiplicity,
})

// Each history cancels or merges `NaN`-prefixed values in a different layout.
const fixedHistories: ReadonlyArray<{
  name: string
  additions: Array<Addition>
}> = [
  {
    name: `a single NaN-prefixed value cancels`,
    additions: [add([Number.NaN, 0], 1), add([Number.NaN, 0], -1)],
  },
  {
    name: `two NaN-prefixed values share one prefix`,
    additions: [
      add([Number.NaN, 0], 1),
      add([Number.NaN, 1], 1),
      add([Number.NaN, 0], -1),
    ],
  },
  {
    name: `a NaN-prefixed value beside an unprefixed value`,
    additions: [add(5, 1), add([Number.NaN, 0], 1), add([Number.NaN, 0], -1)],
  },
  {
    name: `negative zero and zero share a prefix`,
    additions: [add([-0, 0], 1), add([0, 0], -1)],
  },
]

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

type IndexPresence = {
  hasPresence: boolean
  consolidatedMultiplicity: number
  inPresenceKeys: boolean
}

// The presence cut of an untracked Index is the throw of its presence read.
type PresenceCut = IndexPresence | `untracked`

type PresenceRead<T> =
  { value: T; error?: never } | { error: string; value?: never }

type PresenceReads = {
  consolidatedMultiplicity: PresenceRead<number>
  presenceKeys: PresenceRead<Array<string>>
}

type IndexSnapshot = {
  values: Map<string, number>
  duplicates: Array<string>
  zeroEntries: number
  has: boolean
  presence: PresenceCut
  keys: Array<string>
  get: Array<[Value, number]>
  traversal: Array<[Value, number]>
  presenceReads: PresenceReads
}

type ExpectedIndexCut = {
  values: Map<string, number>
  has: boolean
  presence: PresenceCut
  keys: Array<string>
  presenceReads: PresenceReads
}

// Memory use is a law of the Index (maintainer decision, 2026-11-30). The
// deterministic instrument is the number of `Map`s a history allocates. An
// Index allocates two when it is built, for its keys and its presence. A
// bucket allocates one more only when a third distinct value promotes it: a
// bucket of at most two values is a list, and a bucket that shrinks to one
// value gives its Map up, so promoting it again allocates again. A key
// allocates one prefix level, a `PrefixMap`, the first time it holds two
// distinct values of which at least one carries a prefix (the storage layout
// in the header: unprefixed values share a direct list, prefixed values need
// the level), and keeps it until the key drains; a drained key that refills
// allocates again. The hashing module allocates Maps of its own while it
// hashes or compares, which the driver leaves out of the count.
type IndexExpectation = ExpectedIndexCut | { mapAllocations: number }

function expectedPromotions(
  additions: ReadonlyArray<Addition>,
  mode: Mode,
): number {
  // A bucket is the values of one key that share a prefix, or lack one. With
  // `prefixIdentity`, values under one prefix are one value, so a prefixed
  // bucket never holds a third distinct value.
  const buckets = new Map<
    string,
    { values: Map<string, number>; promoted: boolean }
  >()
  let promotions = 0
  for (const { key, value, multiplicity } of additions) {
    if (multiplicity === 0) continue
    const name = `${key} ${Array.isArray(value) ? scalarIdentity(value[0]) : `unprefixed`}`
    const bucket = buckets.get(name) ?? { values: new Map(), promoted: false }
    buckets.set(name, bucket)
    const id = identity(value, mode)
    const next = (bucket.values.get(id) ?? 0) + multiplicity
    if (next === 0) bucket.values.delete(id)
    else bucket.values.set(id, next)
    if (bucket.values.size >= 3 && !bucket.promoted) {
      promotions++
      bucket.promoted = true
    }
    if (bucket.values.size <= 1) bucket.promoted = false
  }
  return promotions
}

// The prefix levels a history allocates, from the layout law above: a key
// with entries and no level gains one when an addition brings a new distinct
// value and either it or a held value carries a prefix. A value merging into
// a held one (its identity, under the mode) allocates nothing, and nor do
// unprefixed values beside unprefixed values. The level goes when the key
// drains.
function expectedPrefixLevels(
  additions: ReadonlyArray<Addition>,
  mode: Mode,
): number {
  const keys = new Map<
    string,
    {
      held: Map<string, { multiplicity: number; prefixed: boolean }>
      level: boolean
    }
  >()
  let levels = 0
  for (const { key, value, multiplicity } of additions) {
    if (multiplicity === 0) continue
    const state = keys.get(key) ?? { held: new Map(), level: false }
    keys.set(key, state)
    const id = identity(value, mode)
    const prefixed = Array.isArray(value)
    const existing = state.held.get(id)
    if (existing === undefined && state.held.size > 0 && !state.level) {
      const anyPrefixed = [...state.held.values()].some((v) => v.prefixed)
      if (prefixed || anyPrefixed) {
        levels++
        state.level = true
      }
    }
    const next = (existing?.multiplicity ?? 0) + multiplicity
    if (next === 0) state.held.delete(id)
    else state.held.set(id, { multiplicity: next, prefixed })
    if (state.held.size === 0) state.level = false
  }
  return levels
}

function indexExpectations(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
): Map<string, IndexExpectation> {
  const expected = new Map<string, IndexExpectation>()
  for (const mode of modes)
    expected.set(`${mode}: map allocations`, {
      mapAllocations:
        (tracksPresence(mode) ? 2 : 1) +
        expectedPromotions(additions, mode) +
        expectedPrefixLevels(additions, mode),
    })
  for (const mode of modes)
    for (const step of additions.keys()) {
      const model = expectedIndex(additions.slice(0, step + 1), mode)
      for (const key of [`k1`, `k2`]) {
        const values = model.get(key) ?? new Map<string, number>()
        let consolidatedMultiplicity = 0
        for (const mult of values.values()) consolidatedMultiplicity += mult
        const hasPresence = consolidatedMultiplicity !== 0
        const presenceKeys = [...model]
          .filter(
            ([, held]) =>
              [...held.values()].reduce((sum, weight) => sum + weight, 0) !== 0,
          )
          .map(([heldKey]) => heldKey)
          .sort()
        expected.set(`${mode}: after addition ${step} for ${key}`, {
          values,
          has: model.has(key),
          keys: [...model.keys()].sort(),
          presence: tracksPresence(mode)
            ? {
                hasPresence,
                consolidatedMultiplicity,
                inPresenceKeys: hasPresence,
              }
            : `untracked`,
          presenceReads: tracksPresence(mode)
            ? {
                consolidatedMultiplicity: { value: consolidatedMultiplicity },
                presenceKeys: { value: presenceKeys },
              }
            : {
                consolidatedMultiplicity: { error: `does not track presence` },
                presenceKeys: { error: `does not track presence` },
              },
        })
      }
    }
  return expected
}

// Mixed-prefix storage reach, read from one key's `get` result after each
// addition. A bucket is the entries under one prefix; unprefixed values form
// one bucket. A bucket of three or more entries is promoted, it stays promoted
// while it holds two or more, and one entry demotes it. A key whose buckets
// hold a promoted, a single, and a two-entry bucket at once is mixed.
type MixedPrefixEvent =
  | `mixed-prefix-bucket-promoted`
  | `promoted-prefix-demoted-beside-promoted`
  | `mixed-prefix-key-refilled`

type MixedPrefixReach = {
  promoted: Set<string>
  wasMixed: boolean
  drained: boolean
}

function trackMixedPrefixes(
  reach: MixedPrefixReach,
  entries: ReadonlyArray<[Value, number]>,
): Array<MixedPrefixEvent> {
  const events: Array<MixedPrefixEvent> = []
  const counts = new Map<string, number>()
  for (const [value] of entries) {
    const bucket = Array.isArray(value)
      ? scalarIdentity(value[0])
      : `unprefixed`
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
  }
  const sizes = [...counts.values()]
  if (sizes.some((n) => n >= 3) && sizes.includes(1) && sizes.includes(2)) {
    events.push(`mixed-prefix-bucket-promoted`)
    reach.wasMixed = true
  }
  for (const [bucket, n] of counts) if (n >= 3) reach.promoted.add(bucket)
  for (const bucket of [...reach.promoted]) {
    const n = counts.get(bucket) ?? 0
    if (n === 0) reach.promoted.delete(bucket)
    else if (n === 1) {
      reach.promoted.delete(bucket)
      const stays = [...reach.promoted].some((o) => (counts.get(o) ?? 0) >= 2)
      if (stays) events.push(`promoted-prefix-demoted-beside-promoted`)
    }
  }
  if (entries.length === 0) {
    if (reach.wasMixed) reach.drained = true
  } else if (reach.drained) {
    events.push(`mixed-prefix-key-refilled`)
    reach.drained = false
  }
  return events
}

// The presence reads of one key. An Index built without presence tracking
// throws on them; any other error propagates as a defect.
function presenceCut(index: Index<string, Value>, key: string): PresenceCut {
  try {
    return {
      hasPresence: index.hasPresence(key),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(key),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(key),
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes(`does not track`))
      return `untracked`
    throw error
  }
}

// Read each method separately: one disabled read throwing cannot stand in
// for the other method's rejection, and membership cannot hide extra keys.
function readPresence<T>(read: () => T): PresenceRead<T> {
  try {
    return { value: read() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

// Consolidated mass is a projection of the value multiset. It can be zero
// while distinct values still hold opposite nonzero multiplicities.
function totalMultiplicity(values: ReadonlyArray<[Value, number]>): number {
  return values.reduce((sum, [, weight]) => sum + weight, 0)
}

// Record every public observation at its original per-addition cut, so later
// index changes cannot rewrite it. Record duplicate
// identities and zero-weight entries separately so consolidation bugs fail
// instead of being summed away.
function driveIndex(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
  observe: (checkpoint: string, value: unknown) => void,
  trackReach = false,
) {
  let sawSmallBucket = false
  let sawPromotedBucket = false
  // The memory instrument of `IndexExpectation` (`mapCounter`, installed
  // before the Index module loaded): count the Maps the Index allocates while
  // it is built and while it adds, and pause the count while the hashing
  // module runs.
  const RealMap = mapCounter.RealMap
  const sawMixed = new Set<MixedPrefixEvent>()
  const paused =
    <A extends Array<unknown>, R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      const was = mapCounter.counting
      mapCounter.counting = false
      try {
        return fn(...args)
      } finally {
        mapCounter.counting = was
      }
    }
  const realHash = hashing.hash
  const realEqual = hashModule.equalHashValues
  const hashSpy = vi.spyOn(hashing, `hash`).mockImplementation(paused(realHash))
  const equalSpy = vi
    .spyOn(hashModule, `equalHashValues`)
    .mockImplementation(paused(realEqual))
  try {
    driveIndexModes()
  } finally {
    mapCounter.counting = false
    hashSpy.mockRestore()
    equalSpy.mockRestore()
  }

  function driveIndexModes() {
    for (const mode of modes) {
      // The acceptance law's cut: a throw ends this mode at its rejection
      // checkpoint, and the other modes still run.
      try {
        driveMode(mode)
      } catch (error) {
        mapCounter.counting = false
        observe(`${mode}: rejection`, rejectionText(error))
      }
    }
    if (trackReach) {
      if (sawSmallBucket) observe(`reach`, `small-bucket`)
      if (sawPromotedBucket) observe(`reach`, `hash-promoted-bucket`)
      for (const state of sawMixed) observe(`reach`, state)
    }
  }

  function driveMode(mode: Mode) {
    mapCounter.allocations = 0
    mapCounter.counting = true
    const index =
      mode === `default`
        ? new Index<string, Value>()
        : new Index<string, Value>({
            prefixIdentity: prefixIdentityMode(mode),
            trackPresence: tracksPresence(mode),
          })
    mapCounter.counting = false
    const mixedReach = new RealMap<string, MixedPrefixReach>()
    for (const [step, addition] of additions.entries()) {
      const beforeHas = index.has(addition.key)
      const beforeMultiplicity = totalMultiplicity(index.get(addition.key))
      mapCounter.counting = true
      index.addValue(addition.key, [addition.value, addition.multiplicity])
      mapCounter.counting = false
      // Each caller records its own declared states. Promotion histories keep
      // the same full observations, but declare the storage states below.
      if (!trackReach) {
        if (addition.multiplicity === 0)
          observe(
            `reach`,
            beforeHas
              ? `zero support on present key`
              : `zero support on absent key`,
          )
        if (
          beforeMultiplicity !== 0 &&
          totalMultiplicity(index.get(addition.key)) === 0
        ) {
          observe(`reach`, `cancelled consolidated multiplicity`)
          if (index.has(addition.key))
            observe(
              `reach`,
              `zero consolidated multiplicity with retained values`,
            )
        }
      }
      const keys = [...index.keys()]
      for (const key of [`k1`, `k2`]) {
        const rawEntries = index.get(key)
        // Observation data is built from the real Map: the counting
        // replacement is for the Index alone.
        const values = new RealMap<string, number>()
        const duplicates: Array<string> = []
        let zeroEntries = 0
        for (const [value, multiplicity] of rawEntries) {
          if (multiplicity === 0) zeroEntries++
          const id = identity(value, mode)
          if (values.has(id)) duplicates.push(id)
          values.set(id, (values.get(id) ?? 0) + multiplicity)
        }
        if (trackReach && mode === `structural`) {
          const reach = mixedReach.get(key) ?? {
            promoted: new Set<string>(),
            wasMixed: false,
            drained: false,
          }
          mixedReach.set(key, reach)
          for (const event of trackMixedPrefixes(reach, rawEntries))
            sawMixed.add(event)
          const perPrefix = new RealMap<string, number>()
          for (const [entryValue] of rawEntries) {
            const bucket = Array.isArray(entryValue)
              ? scalarIdentity(entryValue[0])
              : `unprefixed`
            const count = (perPrefix.get(bucket) ?? 0) + 1
            perPrefix.set(bucket, count)
            if (count === 2) sawSmallBucket = true
            if (count > 2) sawPromotedBucket = true
          }
        }
        observe(`${mode}: after addition ${step} for ${key}`, {
          values,
          duplicates,
          zeroEntries,
          has: index.has(key),
          presence: presenceCut(index, key),
          keys: [...keys].sort(),
          get: structuredClone(rawEntries),
          traversal: structuredClone(
            keys
              .filter((candidate) => candidate === key)
              .flatMap((candidate) =>
                index.has(candidate) ? index.get(candidate) : [],
              ),
          ),
          presenceReads: {
            consolidatedMultiplicity: readPresence(() =>
              index.getConsolidatedMultiplicity(key),
            ),
            presenceKeys: readPresence(() =>
              [...index.getPresenceKeys()].sort(),
            ),
          },
        } satisfies IndexSnapshot)
      }
    }
    observe(`${mode}: map allocations`, mapCounter.allocations)
  }
}

// The text of a production throw, as the acceptance law's observation.
function rejectionText(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error)
}

function checkIndex(
  trace: ReadonlyArray<Observation>,
  expected: Map<string, IndexExpectation>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (checkpoint.endsWith(`: rejection`)) {
      const mismatch = differs(
        checkpoint,
        `legal operations complete`,
        value,
        null,
      )
      if (mismatch) return mismatch
      continue
    }
    const model = expected.get(checkpoint)!
    if (`mapAllocations` in model) {
      const mismatch = differs(
        checkpoint,
        `bucket map allocations`,
        value,
        model.mapAllocations,
      )
      if (mismatch) return mismatch
      continue
    }
    const actual = value as IndexSnapshot
    const mismatch =
      differs(
        checkpoint,
        `consolidated entries`,
        { duplicates: actual.duplicates, zeroEntries: actual.zeroEntries },
        { duplicates: [], zeroEntries: 0 },
      ) ??
      differs(
        checkpoint,
        `summed multiplicities`,
        actual.values,
        model.values,
      ) ??
      differs(checkpoint, `key presence`, actual.has, model.has) ??
      differs(checkpoint, `Index key enumeration`, actual.keys, model.keys) ??
      differs(
        checkpoint,
        `key traversal agreement`,
        actual.get,
        actual.traversal,
      ) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        model.presence,
      )
    if (mismatch) return mismatch
    for (const field of [`consolidatedMultiplicity`, `presenceKeys`] as const) {
      const actualRead = actual.presenceReads[field]
      const expectedRead = model.presenceReads[field]
      const readFailure =
        expectedRead.error === undefined
          ? differs(
              checkpoint,
              `${field} read completed`,
              actualRead.error,
              undefined,
            )
          : differs(
              checkpoint,
              `${field} rejects disabled presence`,
              actualRead.error?.includes(expectedRead.error),
              true,
            )
      if (readFailure) return readFailure
      const presenceMismatch = differs(
        checkpoint,
        field,
        actualRead.value,
        expectedRead.value,
      )
      if (presenceMismatch) return presenceMismatch
    }
  }
  return pass
}

const refinementStates = [
  `zero support on absent key`,
  `zero support on present key`,
  `cancelled consolidated multiplicity`,
  `zero consolidated multiplicity with retained values`,
]

const refinementModes: ReadonlyArray<Mode> = [
  `structural`,
  `prefixIdentity`,
  `untracked`,
  `prefixIdentityUntracked`,
  `default`,
]

// Reach is predicted from independently recomputed before and after value
// multisets, and compared with the driver's observations in generated units
// as well as in the framework's constructed-history units.
function refinementExpectations(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
) {
  const reached = new Set<string>()
  for (const mode of modes)
    for (const [step, addition] of additions.entries()) {
      const before = expectedIndex(additions.slice(0, step), mode)
      const after = expectedIndex(additions.slice(0, step + 1), mode)
      if (addition.multiplicity === 0)
        reached.add(
          before.has(addition.key)
            ? `zero support on present key`
            : `zero support on absent key`,
        )
      const total = (model: Map<string, Map<string, number>>) =>
        [...(model.get(addition.key)?.values() ?? [])].reduce(
          (sum, weight) => sum + weight,
          0,
        )
      if (total(before) !== 0 && total(after) === 0) {
        reached.add(`cancelled consolidated multiplicity`)
        if (after.has(addition.key))
          reached.add(`zero consolidated multiplicity with retained values`)
      }
    }
  return { snapshots: indexExpectations(additions, modes), reached }
}

function checkIndexRefinement(
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof refinementExpectations>,
): Verdict {
  const mismatch = checkIndex(trace, expected.snapshots)
  if (mismatch !== pass) return mismatch
  const reached = new Set(
    trace
      .filter(
        (entry) =>
          entry.checkpoint === `reach` &&
          refinementStates.includes(entry.value as string),
      )
      .map((entry) => entry.value),
  )
  return (
    differs(
      `reach`,
      `declared Index state observed`,
      reached,
      expected.reached,
    ) ?? pass
  )
}

// Keep generated base noise isolated on `k2` so `k1` deterministically builds
// a direct unprefixed or prefixed ValueMap, crosses the hash threshold, and
// drains all the way back to empty (`has('k1') === false`).
function buildPromotedAdditions(
  base: ReadonlyArray<Addition>,
  prefixed: boolean,
): Array<Addition> {
  const values: Array<Value> = Array.from({ length: 5 }, (_, idx) =>
    prefixed ? [`a`, idx] : idx,
  )
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    ...values.map((value) => add(value, 1)),
    // Update an entry inside the promoted hash bucket, then drain all five.
    add(values[0]!, 1),
    add(values[0]!, -1),
    ...values.map((value) => add(value, -1)),
  ]
}

function buildSmallDrainedAdditions(
  base: ReadonlyArray<Addition>,
): Array<Addition> {
  const unprefixed: Array<Value> = [0, 1]
  const prefixed: Array<Value> = [
    [`a`, 0],
    [`a`, 1],
  ]
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    // Zero-multiplicity no-op on an absent key before building small buckets.
    add(0, 0),
    ...unprefixed.map((value) => add(value, 1)),
    add(unprefixed[0]!, 0),
    ...unprefixed.map((value) => add(value, -1)),
    ...prefixed.map((value) => add(value, 1)),
    ...prefixed.map((value) => add(value, -1)),
  ]
}

// One key whose prefixes are a string, a number, `NaN`, and a bigint. The
// `a` and `1n` buckets promote; `1` stays single and `NaN` holds two entries
// when the `a` bucket is promoted, so the key is mixed. Then `a` demotes to one
// entry while `1n` stays promoted, the key drains, and it refills. Only `k2`
// takes generated noise, as in the builders above.
function buildMixedPrefixAdditions(
  base: ReadonlyArray<Addition>,
): Array<Addition> {
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    add([`a`, 0], 1),
    add([`a`, 1], 1),
    add([`a`, 2], 1),
    add([1, 0], 1),
    add([Number.NaN, 0], 1),
    add([Number.NaN, 1], 1),
    add([BigInt(1), 0], 1),
    add([BigInt(1), 1], 1),
    add([BigInt(1), 2], 1),
    add([`a`, 1], -1),
    add([`a`, 2], -1),
    add([1, 0], -1),
    add([Number.NaN, 0], -1),
    add([`a`, 0], -1),
    add([Number.NaN, 1], -1),
    add([BigInt(1), 0], -1),
    add([BigInt(1), 1], -1),
    add([BigInt(1), 2], -1),
    add([`a`, 3], 1),
  ]
}

const promotedBucketValueArb: fc.Arbitrary<Value> = fc.oneof(
  fc.tuple(
    fc.constantFrom<Prefix>(Number.NaN, 0, -0, 1, `1`, BigInt(1), `a`),
    fc.oneof(fc.integer({ min: 0, max: 15 }), fc.constantFrom(`x`)),
  ),
  fc.integer({ min: 0, max: 15 }),
  fc.constantFrom<Value>(`u`),
)

const concentratedBucketArb = (
  value: fc.Arbitrary<Value>,
): fc.Arbitrary<Array<Addition>> =>
  fc.array(
    fc.record({
      key: fc.constant(`k1` as const),
      value,
      multiplicity: fc.constantFrom(-1, 0, 1, 2),
    }),
    { minLength: 6, maxLength: 16 },
  )

// Pure combinators without `.map`/`.chain` keep every branch shrinkable while
// letting generated histories enter both mixed multi-key buckets and
// single-bucket promotions past the hash threshold.
const promotedBucketArbitrary: fc.Arbitrary<Array<Addition>> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.array(
      fc.record({
        key: fc.constantFrom(`k1` as const, `k2` as const),
        value: promotedBucketValueArb,
        multiplicity: fc.constantFrom(-2, -1, 0, 1, 2),
      }),
      { maxLength: 24 },
    ),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(
      fc.tuple(fc.constant(`a` as Prefix), fc.integer({ min: 0, max: 15 })),
    ),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(fc.integer({ min: 0, max: 15 })),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(
      fc.tuple(
        fc.constant(Number.NaN as Prefix),
        fc.integer({ min: 0, max: 15 }),
      ),
    ),
  },
  // Several prefixes of different kinds in one key, so buckets promote beside
  // singles and pairs and demote while others stay promoted.
  {
    weight: 1,
    arbitrary: concentratedBucketArb(
      fc.tuple(
        fc.constantFrom<Prefix>(`a`, 1, Number.NaN, BigInt(1)),
        fc.integer({ min: 0, max: 2 }),
      ),
    ),
  },
)

// The direct-storage shortcut. `indexes.ts` promises a storage shortcut that
// no `get` or `has` result shows: a key whose values all lack a prefix holds
// them without a prefix level ("Several unprefixed values: Direct ValueMap").
// A branch that exists only for speed is owed a cost law (work counting is a
// law of the Index, maintainer decision 2026-11-30), so
// `ivm.index-bucket-promotion` declares a work bound: under the gap report, a
// change whose work in one of its tests is more than 1.01 times the unchanged
// code's fails law `work bound`. Dropping the direct storage sends every
// unprefixed bucket through a prefix level and fails it.

const promotionConstructed: ReadonlyArray<ConstructedHistory<Array<Addition>>> =
  [
    {
      name: `prefixed bucket promoted past hash threshold and drained`,
      enters: [`small-bucket`, `hash-promoted-bucket`],
      build: (base) => buildPromotedAdditions(base, true),
    },
    {
      name: `unprefixed bucket promoted past hash threshold and drained`,
      enters: [`small-bucket`, `hash-promoted-bucket`],
      build: (base) => buildPromotedAdditions(base, false),
    },
    {
      name: `small linear buckets drained to empty without promotion`,
      enters: [`small-bucket`],
      build: (base) => buildSmallDrainedAdditions(base),
    },
    {
      name: `mixed prefixes: promoted, demoted beside promoted, drained, and refilled`,
      enters: [
        `mixed-prefix-bucket-promoted`,
        `promoted-prefix-demoted-beside-promoted`,
        `mixed-prefix-key-refilled`,
      ],
      build: (base) => buildMixedPrefixAdditions(base),
    },
  ]

// Corrupt the first or last `k1` cut that `select` accepts.
function corruptIndexCut(
  trace: ReadonlyArray<Observation>,
  select: (snapshot: IndexSnapshot) => boolean,
  mutate: (snapshot: IndexSnapshot) => IndexSnapshot,
  pick: `first` | `last`,
): Array<Observation> {
  const selected = trace.flatMap((entry, index) =>
    entry.checkpoint !== `reach` &&
    entry.checkpoint.endsWith(` for k1`) &&
    select(entry.value as IndexSnapshot)
      ? [index]
      : [],
  )
  const target = pick === `first` ? selected[0] : selected.at(-1)
  return trace.map((entry, index) =>
    index === target
      ? { ...entry, value: mutate(entry.value as IndexSnapshot) }
      : entry,
  )
}

function corruptFirstIndexCut(
  trace: ReadonlyArray<Observation>,
  mutate: (snapshot: IndexSnapshot) => IndexSnapshot,
): Array<Observation> {
  let corrupted = false
  return trace.map((entry) => {
    if (corrupted || entry.checkpoint === `reach`) return entry
    corrupted = true
    return { ...entry, value: mutate(entry.value as IndexSnapshot) }
  })
}

// ---------------------------------------------------------------------------
// Update, threshold, reversed-field, and demotion work oracle:
// 1. A 2-entry update delta and reference-identical retraction must not read
//    untouched trailing fields of row objects (including initial insert).
// 2. Small buckets (<= 2 distinct values) must not read untouched trailing
//    fields; buckets past 2 promote to hashed lookup (0 peer reads on
//    retraction) and bound worst-case reversed-field reads to O(N).
// 3. A promoted bucket that shrinks back to 1 entry demotes back to linear
//    storage so subsequent 2-entry updates again read 0 untouched fields.
// ---------------------------------------------------------------------------

type UpdateWorkHistory = {
  prefix: Prefix
  before: number
  after: number
  retractFirst: boolean
  bucketSize: number
  // Demotion: the bucket grows to `peak` distinct rows, then shrinks to the
  // one row at `survivor`, taken modulo `peak`.
  peak: number
  survivor: number
}

const updateWorkArbitrary: fc.Arbitrary<UpdateWorkHistory> = fc.record({
  prefix: fc.constantFrom<Prefix>(Number.NaN, 1, `row-1`, BigInt(1), 0, -0),
  before: fc.integer({ min: 0, max: 50 }),
  after: fc.integer({ min: 51, max: 100 }),
  retractFirst: fc.boolean(),
  bucketSize: fc.integer({ min: 2, max: 10 }),
  peak: fc.integer({ min: 3, max: 8 }),
  survivor: fc.integer({ min: 0, max: 7 }),
})

// An entry of the update delta or the appended state, as
// `prefix/version/row/join-key`: the tuple's prefix, the row version, which
// fixture row the tuple refers to (`old`, `new`, or `other`), and its trailing
// join key. The Index stores the tuples it is given, so every part must come
// back as added; the version alone would pass a tuple stored under another
// prefix or join key.
type UpdateWorkCut = {
  entries: Array<[string, number]>
  has: boolean
  untouchedReads: number
}

function updateEntryLabel(
  prefix: Prefix,
  version: number,
  row: `old` | `new` | `other`,
  joinKey: string,
): string {
  return `${String(prefix)}/${version}/${row}/${joinKey}`
}

type BucketWorkCut = {
  size: number
  smallBucketHeavyReads: number
  postPromotionPeerReads: number
}

// After the demotion history: the heavy reads of the last addition, and the
// versions the bucket then holds, so a demotion that loses its surviving row
// cannot pass on a cheap first-entry insert.
type ReversedAndDemotionCut = {
  reversedBounded: boolean
  demotedHeavyReads: number
  entries: Array<[number, number]>
}

type UpdateWorkExpected = {
  delta: UpdateWorkCut
  appended: UpdateWorkCut
  bucket: BucketWorkCut
  reversedAndDemotion: ReversedAndDemotionCut
  kindTests: number
}

// Hashing and comparison classify each object before they read it. A plain
// array or a plain object needs none of the kind tests behind the prototype
// gate of `objectParts` (Date, RegExp, Map, Set, and the binary and Temporal
// tests), and `hash.ts` promises to skip them for those two. A
// `Symbol.hasInstance` method on each of `Date`, `RegExp`, `Map`, and `Set`
// sees its test, so a test moved above the gate fails for any of them. The
// binary, `File`, and `Array` tests are not counted: `isReferenceHashedObject`
// asks them of every object a comparison or hash meets, before it knows the
// kind, so they are reference tests, not kind tests behind the gate. Every
// row and tuple of this driver is a plain object or a plain array.
const KIND_TESTED: ReadonlyArray<new (...args: Array<never>) => unknown> = [
  Date,
  RegExp,
  Map,
  Set,
]
function driveUpdateWork(
  history: UpdateWorkHistory,
  record: (checkpoint: string, value: unknown) => void,
) {
  let kindTests = 0
  for (const kind of KIND_TESTED)
    Object.defineProperty(kind, Symbol.hasInstance, {
      configurable: true,
      value(value: unknown) {
        kindTests++
        return Function.prototype[Symbol.hasInstance].call(kind, value)
      },
    })
  // The framework may test a recorded value's kind; that is not Index work.
  const observe = (checkpoint: string, value: unknown) => {
    const counted = kindTests
    record(checkpoint, value)
    kindTests = counted
  }
  try {
    driveUpdateWorkCounted(history, observe)
    observe(`after all additions`, kindTests)
  } finally {
    for (const kind of KIND_TESTED)
      delete (kind as { [Symbol.hasInstance]?: unknown })[Symbol.hasInstance]
  }
}

function driveUpdateWorkCounted(
  history: UpdateWorkHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let untouchedReads = 0
  const makeRow = (version: number) => ({
    id: history.prefix,
    version,
    get heavy() {
      untouchedReads++
      return `untouched-payload`
    },
  })
  const oldRow = makeRow(history.before)
  const newRow = makeRow(history.after)
  type Tuple = [Prefix, { doc: ReturnType<typeof makeRow> }, string]

  const entriesOf = (index: Index<string, Tuple>): Array<[string, number]> =>
    index
      .get(`join-key`)
      .map(([tuple, mult]): [string, number] => [
        updateEntryLabel(
          tuple[0],
          tuple[1].doc.version,
          tuple[1].doc === oldRow
            ? `old`
            : tuple[1].doc === newRow
              ? `new`
              : `other`,
          tuple[2],
        ),
        mult,
      ])
      .sort(byLabel)

  const stateIndex = new Index<string, Tuple>()
  stateIndex.addValue(`join-key`, [
    [history.prefix, { doc: oldRow }, `join-key`],
    1,
  ])

  const deltaIndex = new Index<string, Tuple>()
  const retract: [Tuple, number] = [
    [history.prefix, { doc: oldRow }, `join-key`],
    -1,
  ]
  const insert: [Tuple, number] = [
    [history.prefix, { doc: newRow }, `join-key`],
    1,
  ]
  for (const entry of history.retractFirst
    ? [retract, insert]
    : [insert, retract]) {
    deltaIndex.addValue(`join-key`, entry)
  }

  observe(`after delta`, {
    entries: entriesOf(deltaIndex),
    has: deltaIndex.has(`join-key`),
    untouchedReads,
  } satisfies UpdateWorkCut)

  stateIndex.append(deltaIndex)

  observe(`after append`, {
    entries: entriesOf(stateIndex),
    has: stateIndex.has(`join-key`),
    untouchedReads,
  } satisfies UpdateWorkCut)

  // Threshold work check: up to 2 distinct rows stay linear (0 heavy reads);
  // past 2 distinct rows, promotion hashes so retracting the last row reads 0
  // peer entries' version fields.
  let smallBucketHeavyReads = 0
  let postPromotionPeerReads = 0
  let measuringSmall = true
  let measuringPeers = false
  type BucketRow = {
    id: Prefix
    readonly version: number
    readonly heavy: string
  }
  type BucketTuple = [Prefix, BucketRow]
  const bucketIndex = new Index<string, BucketTuple>()

  for (let i = 0; i < history.bucketSize; i++) {
    if (i === 2) measuringSmall = false
    const isPeer = i < history.bucketSize - 1
    const row: BucketRow = {
      id: history.prefix,
      get version() {
        if (measuringPeers && isPeer) postPromotionPeerReads++
        return i
      },
      get heavy() {
        if (measuringSmall) smallBucketHeavyReads++
        return `heavy-${i}`
      },
    }
    bucketIndex.addValue(`bucket-key`, [[history.prefix, row], 1])
  }

  if (history.bucketSize >= 3) {
    const targetVersion = history.bucketSize - 1
    const probeRow: BucketRow = {
      id: history.prefix,
      version: targetVersion,
      heavy: `heavy-${targetVersion}`,
    }
    measuringPeers = true
    bucketIndex.addValue(`bucket-key`, [[history.prefix, probeRow], -1])
    measuringPeers = false
  }

  observe(`after bucket`, {
    size: bucketIndex.get(`bucket-key`).length,
    smallBucketHeavyReads,
    postPromotionPeerReads,
  } satisfies BucketWorkCut)

  // Reversed field order `{ heavy, version }` (fresh copies without shared ref)
  // must stay linear O(N) instead of O(N^2) structural scans across 8 rows.
  let reversedHeavyReads = 0
  const reversedIndex = new Index<
    string,
    [Prefix, { heavy: string; version: number }]
  >()
  const reversedCount = 8
  for (let i = 0; i < reversedCount; i++) {
    reversedIndex.addValue(`rev-key`, [
      [
        history.prefix,
        {
          get heavy() {
            reversedHeavyReads++
            return `shared-payload`
          },
          version: i,
        },
      ],
      1,
    ])
  }

  // Demotion work check: promote to `peak` entries, shrink back to the one
  // entry at `survivor`, then verify a subsequent 2-entry update avoids
  // hashing untouched trailing fields.
  let demotedHeavyReads = 0
  const demoteIndex = new Index<string, BucketTuple>()
  const promotedRows = Array.from({ length: history.peak }, (_, i) => ({
    id: history.prefix,
    version: i,
    get heavy() {
      return `heavy-${i}`
    },
  }))
  for (const row of promotedRows) {
    demoteIndex.addValue(`demote-key`, [[history.prefix, row], 1])
  }
  const survivor = history.survivor % history.peak
  for (const [i, row] of promotedRows.entries()) {
    if (i !== survivor)
      demoteIndex.addValue(`demote-key`, [[history.prefix, row], -1])
  }
  demoteIndex.addValue(`demote-key`, [
    [
      history.prefix,
      {
        id: history.prefix,
        version: 999,
        get heavy() {
          demotedHeavyReads++
          return `heavy-999`
        },
      },
    ],
    1,
  ])

  observe(`after reversed and demotion`, {
    reversedBounded: reversedHeavyReads <= reversedCount * 2,
    demotedHeavyReads,
    entries: demoteIndex
      .get(`demote-key`)
      .map(([tuple, mult]): [number, number] => [tuple[1].version, mult])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  } satisfies ReversedAndDemotionCut)

  observe(
    `reach`,
    history.retractFirst ? `retract-first-update` : `insert-first-update`,
  )
  observe(
    `reach`,
    history.bucketSize <= 2 ? `small-bucket-work` : `promoted-bucket-work`,
  )
}

function checkUpdateWork(
  _history: UpdateWorkHistory,
  trace: ReadonlyArray<Observation>,
  expected: UpdateWorkExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (checkpoint === `after delta` || checkpoint === `after append`) {
      const actual = value as UpdateWorkCut
      const model =
        checkpoint === `after delta` ? expected.delta : expected.appended
      const versionLaw =
        checkpoint === `after delta` ? `delta versions` : `state versions`
      const mismatch =
        differs(checkpoint, versionLaw, actual.entries, model.entries) ??
        differs(checkpoint, `key presence`, actual.has, model.has) ??
        differs(
          checkpoint,
          `bounded update work`,
          actual.untouchedReads,
          model.untouchedReads,
        )
      if (mismatch) return mismatch
    } else if (checkpoint === `after bucket`) {
      const actual = value as BucketWorkCut
      const mismatch =
        differs(checkpoint, `bucket size`, actual.size, expected.bucket.size) ??
        differs(
          checkpoint,
          `bounded small-bucket work`,
          actual.smallBucketHeavyReads,
          expected.bucket.smallBucketHeavyReads,
        ) ??
        differs(
          checkpoint,
          `bounded promoted lookup`,
          actual.postPromotionPeerReads,
          expected.bucket.postPromotionPeerReads,
        )
      if (mismatch) return mismatch
    } else if (checkpoint === `after all additions`) {
      const mismatch = differs(
        checkpoint,
        `plain rows skip kind tests`,
        value,
        expected.kindTests,
      )
      if (mismatch) return mismatch
    } else if (checkpoint === `after reversed and demotion`) {
      const actual = value as ReversedAndDemotionCut
      const mismatch =
        differs(
          checkpoint,
          `bounded reversed-field work`,
          actual.reversedBounded,
          expected.reversedAndDemotion.reversedBounded,
        ) ??
        differs(
          checkpoint,
          `demoted bucket work`,
          actual.demotedHeavyReads,
          expected.reversedAndDemotion.demotedHeavyReads,
        ) ??
        differs(
          checkpoint,
          `demoted bucket entries`,
          actual.entries,
          expected.reversedAndDemotion.entries,
        )
      if (mismatch) return mismatch
    }
  }
  return pass
}

// ---------------------------------------------------------------------------
// Atomic rejection oracle. `hash()` rejects a cyclic value and a value nested
// deeper than its limit. The Index hashes only when a bucket needs a hashed
// lookup, so the law does not say which addition of such a value throws. It
// says that an addition that throws changes nothing, and that an addition
// that returns is an ordinary addition.
// ---------------------------------------------------------------------------

// `row` is an ordinary value. `cyclic` refers to itself. `deep` nests one
// object per level past the structural depth that `hash()` accepts (768;
// hash-work.test.ts owns that limit).
type AtomicKind = `row` | `cyclic` | `deep`

const REJECTED_DEPTH = 800

type AtomicStep = { id: number; kind: AtomicKind; multiplicity: number }

type AtomicPromotionHistory = {
  prefixed: boolean
  steps: Array<AtomicStep>
}

const atomicPromotionArbitrary: fc.Arbitrary<AtomicPromotionHistory> =
  fc.record({
    prefixed: fc.boolean(),
    steps: fc.array(
      fc.record({
        id: fc.integer({ min: 0, max: 5 }),
        // Ordinary rows are weighted so that buckets promote before a
        // rejected value arrives.
        kind: fc.constantFrom<AtomicKind>(
          `row`,
          `row`,
          `row`,
          `cyclic`,
          `deep`,
        ),
        multiplicity: fc.constantFrom(-2, -1, 1, 2),
      }),
      { minLength: 1, maxLength: 10 },
    ),
  })

type AtomicStepCut = {
  // The name of the thrown error, or null when the addition returned.
  threw: string | null
  entries: Array<[string, number]>
  has: boolean
  presence: IndexPresence
}

type AtomicRow = { id: number; self?: AtomicRow; next?: AtomicRow }
type AtomicValue = AtomicRow | [`p`, AtomicRow]

// Each step builds a fresh value, so two steps with one id and kind are
// structural copies and share D2 value identity.
function makeAtomicRow({ id, kind }: AtomicStep): AtomicRow {
  const row: AtomicRow = { id }
  if (kind === `cyclic`) row.self = row
  if (kind === `deep`) {
    let node = row
    for (let level = 0; level < REJECTED_DEPTH; level++) {
      node.next = { id }
      node = node.next
    }
  }
  return row
}

const atomicStepLabel = ({ kind, id }: AtomicStep): string => `${kind}-${id}`

function atomicValueLabel(value: AtomicValue): string {
  const row = Array.isArray(value) ? value[1] : value
  return `${row.self ? `cyclic` : row.next ? `deep` : `row`}-${row.id}`
}

const byLabel = (a: [string, number], b: [string, number]): number =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]

function projectAtomicEntries(
  entries: Iterable<[AtomicValue, number]>,
): Array<[string, number]> {
  const projected: Array<[string, number]> = []
  for (const [value, mult] of entries)
    projected.push([atomicValueLabel(value), mult])
  return projected.sort(byLabel)
}

// Record every public observation after each addition, whether it threw or
// returned, so a rejection that wipes or drifts state shows at its own cut.
function driveAtomicPromotion(
  history: AtomicPromotionHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const index = new Index<string, AtomicValue>()
  for (const [position, step] of history.steps.entries()) {
    const row = makeAtomicRow(step)
    const stored = index.get(`k1`).map(([value]) => atomicValueLabel(value))

    let threw: string | null = null
    try {
      index.addValue(`k1`, [
        history.prefixed ? [`p`, row] : row,
        step.multiplicity,
      ])
    } catch (error) {
      threw = error instanceof Error ? error.name : `not an Error`
    }

    observe(`after addition ${position}`, {
      threw,
      entries: projectAtomicEntries(index.get(`k1`)),
      has: index.has(`k1`),
      presence: {
        hasPresence: index.hasPresence(`k1`),
        consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
        inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
      },
    } satisfies AtomicStepCut)

    if (threw === null) {
      if (stored.length >= 3 && history.steps.every((s) => s.kind === `row`))
        observe(`reach`, `ordinary-promotion`)
      continue
    }
    if (stored.length >= 3) observe(`reach`, `throw-in-promoted-bucket`)
    if (stored.some((label) => label.startsWith(`cyclic`)))
      observe(
        `reach`,
        history.prefixed
          ? `existing-cyclic-prefixed`
          : `existing-cyclic-unprefixed`,
      )
    else if (step.kind === `cyclic`) observe(`reach`, `incoming-cyclic`)
    if (
      step.kind === `deep` ||
      stored.some((label) => label.startsWith(`deep`))
    )
      observe(`reach`, `deep-value-rejected`)
  }
}

type AtomicExpectedStep = {
  label: string
  multiplicity: number
}

function expectedAtomicPromotion(
  history: AtomicPromotionHistory,
): Array<AtomicExpectedStep> {
  return history.steps.map((step) => ({
    label: atomicStepLabel(step),
    multiplicity: step.multiplicity,
  }))
}

// `hash()` rejects only cyclic and deep values, so an addition may throw only
// when the incoming value is one, or the key holds one at that moment. A value
// that an earlier addition rejected was never stored, so it authorizes
// nothing later.
const ordinary = (label: string): boolean => label.startsWith(`row-`)

// The model sums the additions that returned. An addition that threw adds
// nothing, so the expected observations after it are the ones before it. The
// check reads `threw` from the trace because the law leaves that choice to
// the Index.
function checkAtomicPromotion(
  _history: AtomicPromotionHistory,
  trace: ReadonlyArray<Observation>,
  expected: Array<AtomicExpectedStep>,
): Verdict {
  const sums = new Map<string, number>()
  let position = 0
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as AtomicStepCut
    const { label, multiplicity } = expected[position++]!
    const mayThrow =
      !ordinary(label) || [...sums.keys()].some((held) => !ordinary(held))
    if (actual.threw === null) {
      const sum = (sums.get(label) ?? 0) + multiplicity
      if (sum === 0) sums.delete(label)
      else sums.set(label, sum)
    }
    const entries = [...sums].sort(byLabel)
    let consolidatedMultiplicity = 0
    for (const [, mult] of entries) consolidatedMultiplicity += mult
    const hasPresence = consolidatedMultiplicity !== 0
    const mismatch =
      differs(
        checkpoint,
        `no spurious rejection`,
        actual.threw !== null && !mayThrow,
        false,
      ) ??
      differs(
        checkpoint,
        `hash boundary error`,
        actual.threw === null ||
          actual.threw === `TypeError` ||
          actual.threw === `RangeError`,
        true,
      ) ??
      differs(checkpoint, `atomic entry retention`, actual.entries, entries) ??
      differs(checkpoint, `key presence`, actual.has, entries.length > 0) ??
      differs(checkpoint, `atomic presence retention`, actual.presence, {
        hasPresence,
        consolidatedMultiplicity,
        inPresenceKeys: hasPresence,
      } satisfies IndexPresence)
    if (mismatch) return mismatch
  }
  return pass
}

const atomicSteps = (...kinds: ReadonlyArray<AtomicKind>): Array<AtomicStep> =>
  kinds.map((kind, id): AtomicStep => ({ id, kind, multiplicity: 1 }))

function corruptFirstRejection(
  trace: ReadonlyArray<Observation>,
  mutate: (cut: AtomicStepCut) => AtomicStepCut,
): Array<Observation> {
  let corrupted = false
  return trace.map((entry) => {
    if (
      corrupted ||
      entry.checkpoint === `reach` ||
      (entry.value as AtomicStepCut).threw === null
    )
      return entry
    corrupted = true
    return { ...entry, value: mutate(entry.value as AtomicStepCut) }
  })
}

// ---------------------------------------------------------------------------
// Deep cached-hash value oracle: deep structural values whose hashes were
// cached bottom-up (exceeding JS call-stack recursion depth, in both
// single-key and multi-key chains) must retract cleanly against equal copies
// and remain distinct from leaf-differing copies across single-value
// transitions, PrefixMap entries, linear ValueMaps, and promoted ValueMaps.
// ---------------------------------------------------------------------------

type DeepCachedHistory = {
  depth: number
  shape: `chain` | `multi-key`
  prefixed: boolean
  mode: `retract-equal` | `keep-distinct` | `promote-and-retract`
}

const deepCachedArbitrary: fc.Arbitrary<DeepCachedHistory> = fc.record({
  depth: fc.constantFrom(3000, 4000),
  shape: fc.constantFrom(`chain`, `multi-key`),
  prefixed: fc.boolean(),
  mode: fc.constantFrom(
    `retract-equal`,
    `keep-distinct`,
    `promote-and-retract`,
  ),
})

type DeepCachedNode = {
  leaf?: number
  next?: DeepCachedNode
  tag?: number
}

type DeepCachedValue = DeepCachedNode | [`p`, DeepCachedNode]

// An entry of the deep history as `prefix:depth:tags:leaf`: whether the value
// carries the `p` prefix, how many links the chain has, how many of them carry
// a multi-key tag, and the leaf. The Index stores the values it is given, so
// the whole shape must come back; the leaf alone would pass a copy returned
// under another prefix or with a shortened chain.
type DeepCachedExpected = {
  threw: boolean
  entries: Array<[string, number]>
  has: boolean
  presence: IndexPresence
}

function deepEntryLabel(
  prefixed: boolean,
  depth: number,
  tags: number,
  leaf: number,
): string {
  return `${prefixed ? `p` : `-`}:${depth}:${tags}:${leaf}`
}

function buildDeepCached(
  depth: number,
  shape: `chain` | `multi-key`,
  leaf: number,
): DeepCachedNode {
  let node: DeepCachedNode = { leaf }
  hashing.hash(node)
  for (let i = 0; i < depth; i++) {
    node = shape === `multi-key` ? { next: node, tag: i } : { next: node }
    if (i % 500 === 0) hashing.hash(node)
  }
  hashing.hash(node)
  return node
}

// Walk a stored value iteratively (the chain is deeper than the call stack
// allows) and label its shape.
function readDeepEntry(value: DeepCachedValue): string {
  let node: DeepCachedNode = Array.isArray(value) ? value[1] : value
  let depth = 0
  let tags = 0
  while (node.next !== undefined) {
    depth++
    if (node.tag !== undefined) tags++
    node = node.next
  }
  return deepEntryLabel(Array.isArray(value), depth, tags, node.leaf!)
}

function expectedDeepCached(history: DeepCachedHistory): DeepCachedExpected {
  // Every value of the history has the history's prefix, depth, and shape; a
  // multi-key chain tags each of its links.
  const entry = (leaf: number): [string, number] => [
    deepEntryLabel(
      history.prefixed,
      history.depth,
      history.shape === `multi-key` ? history.depth : 0,
      leaf,
    ),
    1,
  ]
  if (history.mode === `retract-equal`) {
    return {
      threw: false,
      entries: [],
      has: false,
      presence: {
        hasPresence: false,
        consolidatedMultiplicity: 0,
        inPresenceKeys: false,
      },
    }
  }
  if (history.mode === `keep-distinct`) {
    return {
      threw: false,
      entries: [entry(2)],
      has: true,
      presence: {
        hasPresence: true,
        consolidatedMultiplicity: 1,
        inPresenceKeys: true,
      },
    }
  }
  return {
    threw: false,
    entries: [entry(1), entry(3)],
    has: true,
    presence: {
      hasPresence: true,
      consolidatedMultiplicity: 2,
      inPresenceKeys: true,
    },
  }
}

function driveDeepCached(
  history: DeepCachedHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const wrap = (leaf: number): DeepCachedValue => {
    const deep = buildDeepCached(history.depth, history.shape, leaf)
    return history.prefixed ? [`p`, deep] : deep
  }

  const index = new Index<string, DeepCachedValue>()
  let threw = false
  try {
    if (history.mode === `retract-equal`) {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(1), -1])
    } else if (history.mode === `keep-distinct`) {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(2), 1])
      index.addValue(`k1`, [wrap(1), -1])
    } else {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(2), 1])
      index.addValue(`k1`, [wrap(3), 1])
      index.addValue(`k1`, [wrap(2), -1])
    }
  } catch {
    threw = true
  }

  const entries: Array<[string, number]> = index
    .get(`k1`)
    .map(([v, m]): [string, number] => [readDeepEntry(v), m])
    .sort(byLabel)

  observe(`after deep cached history`, {
    threw,
    entries,
    has: index.has(`k1`),
    presence: {
      hasPresence: index.hasPresence(`k1`),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
    },
  } satisfies DeepCachedExpected)

  observe(`reach`, history.mode)
  if (history.shape === `multi-key`) observe(`reach`, `multi-key-stack`)
}

function checkDeepCached(
  _history: DeepCachedHistory,
  trace: ReadonlyArray<Observation>,
  expected: DeepCachedExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as DeepCachedExpected
    const mismatch =
      differs(checkpoint, `no stack overflow`, actual.threw, expected.threw) ??
      differs(
        checkpoint,
        `deep multiset entries`,
        actual.entries,
        expected.entries,
      ) ??
      differs(checkpoint, `key presence`, actual.has, expected.has) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        expected.presence,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// ---------------------------------------------------------------------------
// Hash-collision safety oracle: when distinct values share a 32-bit digest,
// Index, D2 reduce, and D2 join must keep them separate on both sides of
// promotion and preserve RegExp lastIndex: NaN distinctness.
// ---------------------------------------------------------------------------

// `forced` replaces `hash` with a constant. `real` leaves `hash` alone and
// uses rows whose actual digests are equal.
type CollisionDigest = `forced` | `real`

type CollisionStep = {
  id: number
  multiplicity: number
}

// `shrink` opens the history with four distinct rows and two retractions, so a
// promoted bucket that holds two values is a common starting point for the
// generated steps; `free` starts empty.
type CollisionShape = `free` | `shrink`

type CollisionHistory = {
  prefixed: boolean
  digest: CollisionDigest
  shape: CollisionShape
  steps: Array<CollisionStep>
}

const shrinkOpening: ReadonlyArray<CollisionStep> = [
  { id: 0, multiplicity: 1 },
  { id: 1, multiplicity: 1 },
  { id: 2, multiplicity: 1 },
  { id: 3, multiplicity: 1 },
  { id: 0, multiplicity: -1 },
  { id: 1, multiplicity: -1 },
]

// The additions of a history, as the model and the driver both read them.
function collisionSteps(
  history: CollisionHistory,
): ReadonlyArray<CollisionStep> {
  return history.shape === `shrink`
    ? [...shrinkOpening, ...history.steps]
    : history.steps
}

// Step ids 0 to 9 add the object rows of `collisionRows`. Step id
// `NAN_REGEXP_STEP` adds a fresh RegExp whose `lastIndex` is NaN. Such RegExps
// share one `id`, so under the `real` digest they hash alike, yet equality
// reads `lastIndex` with `===`, so each one is its own value.
const NAN_REGEXP_STEP = 10

const collisionArbitrary: fc.Arbitrary<CollisionHistory> = fc.record({
  prefixed: fc.boolean(),
  digest: fc.constantFrom<CollisionDigest>(`forced`, `real`),
  shape: fc.constantFrom<CollisionShape>(`free`, `free`, `shrink`),
  steps: fc.array(
    fc.record({
      id: fc.integer({ min: 0, max: NAN_REGEXP_STEP }),
      multiplicity: fc.constantFrom(-2, -1, 1, 2),
    }),
    { minLength: 1, maxLength: 16 },
  ),
})

type CollisionRow = { id: string; value: number }
type CollisionEntry = CollisionRow | RegExp
type CollisionValue = CollisionEntry | [`p`, CollisionEntry]

const forcedCollisionRows: ReadonlyArray<CollisionRow> = Array.from(
  { length: 10 },
  (_, id) => ({ id: `item-${id}`, value: id }),
)

// Rows 0 and 1 of the `real` table have equal digests under the unreplaced
// `hash`. The birthday search tries the reported pair first. It only selects
// inputs: the model reads row ids and never a digest. A search that finds no
// collision throws, which is a setup error and not a verdict.
let realCollisionRows: ReadonlyArray<CollisionRow> | undefined

function collisionRows(digest: CollisionDigest): ReadonlyArray<CollisionRow> {
  if (digest === `forced`) return forcedCollisionRows
  if (!realCollisionRows) {
    const [left, right] = distinctCollisionValues((value) =>
      hashing.hash(value),
    )
    realCollisionRows = [
      left!,
      right!,
      ...Array.from({ length: 8 }, (_, offset) => ({
        id: `item-${-(offset + 1)}`,
        value: -(offset + 1),
      })),
    ]
  }
  return realCollisionRows
}

// The observation after a colliding history. `reduceEntries` and
// `joinEntries` are the consolidated outputs of the two operators, each
// summary or row with its signed multiplicity, so a dropped negative result or
// a doubled emission fails. `hashCalls` counts the `hash` calls of each
// addition of the history, in order: the work law of the bucket.
type CollisionExpected = {
  indexEntries: Array<[string, number]>
  has: boolean
  presence: IndexPresence
  reduceEntries: Array<[string, number]>
  joinEntries: Array<[string, number]>
  hashCalls: Array<number>
  // `join` refuses a stream of another graph (join.ts), before it connects
  // either side.
  crossGraphJoinRejected: boolean
}

type CollisionObserved = CollisionExpected

// Hash work per addition (work counting is a law of the Index, maintainer
// decision 2026-11-30). While a bucket holds at most two values, no addition
// hashes: values compare directly. The third distinct value promotes the
// bucket and hashes every value once. In a promoted bucket every addition
// hashes its own value once, and the bucket stays promoted until one value
// remains, so one that shrank to two still hashes once. These are the counts
// the storage strategy of `indexes.ts` promises; the thresholds 3 and 1 are
// where it draws the lines.
function expectedHashCalls(
  held: number,
  promoted: boolean,
  known: boolean,
): number {
  if (promoted) return 1
  if (known || held < 2) return 0
  return 3
}

function expectedCollision(history: CollisionHistory): CollisionExpected {
  const rows = collisionRows(history.digest)
  const counts = new Map<string, number>()
  const hashCalls: Array<number> = []
  let promoted = false
  collisionSteps(history).forEach(({ id, multiplicity }, step) => {
    // Equal-valued rows share a label and cancel by it. Each NaN-lastIndex
    // RegExp addition takes the label of its own step, so it never cancels.
    const label = id === NAN_REGEXP_STEP ? `nan-regexp#${step}` : rows[id]!.id
    hashCalls.push(expectedHashCalls(counts.size, promoted, counts.has(label)))
    const next = (counts.get(label) ?? 0) + multiplicity
    if (next === 0) counts.delete(label)
    else counts.set(label, next)
    if (counts.size >= 3) promoted = true
    if (counts.size <= 1) promoted = false
  })
  const indexEntries = [...counts.entries()].sort(byLabel)
  let consolidatedMultiplicity = 0
  for (const [, mult] of indexEntries) consolidatedMultiplicity += mult
  const hasPresence = consolidatedMultiplicity !== 0
  // The reducer summarizes the key's entries, in the order of their sorted
  // `label:multiplicity` strings; its output holds the current summary once,
  // earlier summaries having been retracted. The inner join pairs each entry
  // with the one right row at +1, so it repeats the entries.
  const summary = indexEntries.map(([label, mult]) => `${label}:${mult}`).sort()
  return {
    indexEntries,
    has: indexEntries.length > 0,
    presence: {
      hasPresence,
      consolidatedMultiplicity,
      inPresenceKeys: hasPresence,
    },
    reduceEntries: indexEntries.length > 0 ? [[summary.join(`,`), 1]] : [],
    joinEntries: indexEntries,
    hashCalls,
    crossGraphJoinRejected: true,
  }
}

// A production throw anywhere in the colliding history is its rejection cut
// (law `legal operations complete`), as in `driveIndex`.
function driveCollision(
  history: CollisionHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  try {
    driveCollisionSteps(history, observe)
  } catch (error) {
    observe(`after colliding history`, { rejection: rejectionText(error) })
  }
}

function driveCollisionSteps(
  history: CollisionHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  // Select the rows before the spy counts or replaces any `hash` call.
  const rows = collisionRows(history.digest)
  const spy = vi.spyOn(hashing, `hash`)
  if (history.digest === `forced`) spy.mockReturnValue(7)
  try {
    const index = new Index<string, CollisionValue>()
    let maxBucket = 0
    let heldBefore = 0
    let promotedNow = false
    let shrunkToTwo = false
    const hashCalls: Array<number> = []
    let drained = false
    let heldRealPair = false
    let heldNanRegExpPair = false
    let promotedNanRegExps = false

    // A NaN-lastIndex RegExp is labeled by the step that added it, so each
    // entry it leaves in an observation has a label of its own.
    const labels = new WeakMap<RegExp, string>()
    const freshEntry = (id: number, step: number): CollisionEntry => {
      if (id !== NAN_REGEXP_STEP) return { ...rows[id]! }
      const regexp = Object.assign(/same/g, {
        lastIndex: Number.NaN,
        id: `nan-regexp`,
      })
      labels.set(regexp, `nan-regexp#${step}`)
      return regexp
    }
    const labelOf = (entry: CollisionEntry): string =>
      entry instanceof RegExp ? labels.get(entry)! : entry.id
    const labelOfValue = (value: CollisionValue): string =>
      labelOf(Array.isArray(value) ? value[1] : value)

    // Also drive D2 reduce and D2 join as receiving witnesses under the same
    // forced hash collisions.
    const reduceGraph = new D2()
    const reduceInput = reduceGraph.newInput<[string, CollisionEntry]>()
    const reduceOut = new Map<string, number>()
    reduceInput.pipe(
      reduce((values) => {
        if (values.length === 0) return []
        const key = values
          .map(([row, mult]) => `${labelOf(row)}:${mult}`)
          .sort()
          .join(`,`)
        return [[key, 1]]
      }),
      output((msg) => {
        for (const [[, summary], mult] of msg.getInner()) {
          const next = (reduceOut.get(summary) ?? 0) + mult
          if (next === 0) reduceOut.delete(summary)
          else reduceOut.set(summary, next)
        }
      }),
    )
    reduceGraph.finalize()

    const joinGraph = new D2()
    const leftInput = joinGraph.newInput<[string, CollisionEntry]>()
    const rightInput = joinGraph.newInput<[string, string]>()
    const joinOut = new Map<string, number>()
    leftInput.pipe(
      join(rightInput, `inner`),
      output((msg) => {
        for (const [[, [row]], mult] of msg.getInner()) {
          if (row === null) continue
          const label = labelOf(row)
          const next = (joinOut.get(label) ?? 0) + mult
          if (next === 0) joinOut.delete(label)
          else joinOut.set(label, next)
        }
      }),
    )
    // The guard of `join`: a stream of another graph is refused. Its public
    // obligations are the throw, observed below, and a graph that still runs
    // and emits every join row afterwards, which every following step of this
    // history compares (`collision-safe join`). A refusal that first connected
    // a reader or added an operator would have to leave those outputs
    // unchanged to pass; a reader that no operator drains is reachable from
    // no public cut (the writer's queues are private), so it is not promised.
    const otherInput = new D2().newInput<[string, string]>()
    let crossGraphJoinRejected = false
    try {
      leftInput.pipe(join(otherInput, `inner`))
    } catch (error) {
      crossGraphJoinRejected =
        error instanceof Error &&
        error.message === `Cannot join streams from different graphs`
    }
    joinGraph.finalize()
    rightInput.sendData(
      new MultiSet([[`k1`, `R`]].map((x) => [x as [string, string], 1])),
    )
    joinGraph.run()

    // Every step sends a fresh structural copy of its row, so a retraction
    // never cancels by reference.
    for (const [step, { id, multiplicity }] of collisionSteps(
      history,
    ).entries()) {
      const entry: CollisionValue = history.prefixed
        ? [`p`, freshEntry(id, step)]
        : freshEntry(id, step)
      // A promoted bucket that holds two values is the state where demoting
      // too early would show: the next addition must still hash once.
      if (promotedNow && heldBefore === 2) shrunkToTwo = true
      const hashCallsBefore = spy.mock.calls.length
      index.addValue(`k1`, [entry, multiplicity])
      hashCalls.push(spy.mock.calls.length - hashCallsBefore)
      const held = index.get(`k1`).map(([value]) => labelOfValue(value))
      const heldNanRegExps = held.filter((label) =>
        label.startsWith(`nan-regexp#`),
      ).length
      if (held.length > maxBucket) maxBucket = held.length
      if (maxBucket > 0 && held.length === 0) drained = true
      if (held.length >= 3) promotedNow = true
      if (held.length <= 1) promotedNow = false
      heldBefore = held.length
      if (
        history.digest === `real` &&
        held.includes(rows[0]!.id) &&
        held.includes(rows[1]!.id)
      )
        heldRealPair = true
      if (heldNanRegExps >= 2) heldNanRegExpPair = true
      if (held.length >= 3 && heldNanRegExps >= 2) promotedNanRegExps = true

      reduceInput.sendData(
        new MultiSet([[[`k1`, freshEntry(id, step)], multiplicity]]),
      )
      reduceGraph.run()

      leftInput.sendData(
        new MultiSet([[[`k1`, freshEntry(id, step)], multiplicity]]),
      )
      joinGraph.run()
    }

    const indexEntries: Array<[string, number]> = index
      .get(`k1`)
      .map(([v, m]): [string, number] => [labelOfValue(v), m])
      .sort(byLabel)
    const has = index.has(`k1`)
    const presence: IndexPresence = {
      hasPresence: index.hasPresence(`k1`),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
    }

    observe(`after colliding history`, {
      indexEntries,
      has,
      presence,
      reduceEntries: [...reduceOut.entries()].sort(byLabel),
      joinEntries: [...joinOut.entries()].sort(byLabel),
      hashCalls,
      crossGraphJoinRejected,
    } satisfies CollisionObserved)

    if (maxBucket === 2) observe(`reach`, `colliding-small-bucket`)
    if (maxBucket >= 3) {
      observe(`reach`, `colliding-small-bucket`)
      observe(`reach`, `colliding-promoted-bucket`)
    }
    if (shrunkToTwo) observe(`reach`, `colliding-promoted-shrunk-to-two`)
    if (drained) observe(`reach`, `colliding-drain`)
    if (heldRealPair) observe(`reach`, `real-digest-collision`)
    if (heldNanRegExpPair) observe(`reach`, `nan-regexp-held-together`)
    if (promotedNanRegExps) observe(`reach`, `nan-regexp-promoted`)
  } finally {
    spy.mockRestore()
  }
}

function checkCollision(
  _history: CollisionHistory,
  trace: ReadonlyArray<Observation>,
  expected: CollisionExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (typeof value === `object` && value !== null && `rejection` in value) {
      const mismatch = differs(
        checkpoint,
        `legal operations complete`,
        value.rejection,
        null,
      )
      if (mismatch) return mismatch
      continue
    }
    const actual = value as CollisionObserved
    const mismatch =
      differs(
        checkpoint,
        `cross-graph join rejected`,
        actual.crossGraphJoinRejected,
        true,
      ) ??
      differs(
        checkpoint,
        `collision-safe index entries`,
        actual.indexEntries,
        expected.indexEntries,
      ) ??
      differs(checkpoint, `key presence`, actual.has, expected.has) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        expected.presence,
      ) ??
      differs(
        checkpoint,
        `collision-safe reduce`,
        actual.reduceEntries,
        expected.reduceEntries,
      ) ??
      differs(
        checkpoint,
        `collision-safe join`,
        actual.joinEntries,
        expected.joinEntries,
      ) ??
      differs(
        checkpoint,
        `hash calls per addition`,
        actual.hashCalls,
        expected.hashCalls,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// ---------------------------------------------------------------------------
// Read-snapshot oracle: a caller reads a key with `get`, then changes the
// Index while it walks the result. The result must stay as `get` returned it.
// ---------------------------------------------------------------------------

type SnapshotHistory = {
  // Distinct rows under the key when the caller reads it.
  size: number
  prefixed: boolean
  // With `collide`, a constant replaces `hash`, so every row shares a digest.
  collide: boolean
  // The caller changes the Index when it reaches this position of the result,
  // counted from zero and taken modulo `size`.
  visit: number
  // The entry that the caller changes, by insertion position modulo `size`;
  // an `insert` adds a fresh row instead, as `reduce` does when it adds a new
  // summary while it walks the key.
  target: number
  action: `remove` | `raise` | `insert`
  // With `prefixed`, the number of prefixes the rows sit under, so `get`
  // concatenates that many bucket lists. Row i sits under prefix i modulo it.
  spread: number
  // The caller reads the key again with `get` after its change.
  reread: boolean
}

const snapshotArbitrary: fc.Arbitrary<SnapshotHistory> = fc.record({
  size: fc.integer({ min: 1, max: 8 }),
  prefixed: fc.boolean(),
  collide: fc.boolean(),
  visit: fc.integer({ min: 0, max: 7 }),
  target: fc.integer({ min: 0, max: 7 }),
  action: fc.constantFrom(
    `remove` as const,
    `raise` as const,
    `insert` as const,
  ),
  spread: fc.integer({ min: 1, max: 3 }),
  reread: fc.boolean(),
})

// A row, or a row under its bucket's prefix. The prefix is any string, since
// `spread` builds `p0`, `p1`, and `p2`.
type SnapshotValue = CollisionRow | [string, CollisionRow]

type SnapshotCut = {
  // The `get` result as returned, before the walk, in its own order.
  returned: Array<[string, number]>
  // Each entry of the `get` result as the caller's walk read it, in order.
  walked: Array<[string, number]>
  // The same array, read again after the walk, in order.
  after: Array<[string, number]>
  entries: Array<[string, number]>
  // The key read again after the change, when the history rereads it.
  reread: Array<[string, number]> | null
}

type SnapshotExpected = {
  // The key holds each row once when the caller reads it.
  read: Array<[string, number]>
  entries: Array<[string, number]>
}

// Model: the rows are distinct, so the read holds each once. A `remove` takes
// the target out of the Index, a `raise` leaves it at two, and an `insert`
// adds a row the read did not hold; none reaches the array that `get`
// already returned.
function expectedSnapshot(history: SnapshotHistory): SnapshotExpected {
  const read = Array.from(
    { length: history.size },
    (_, i): [string, number] => [`item-${i}`, 1],
  )
  const target = `item-${history.target % history.size}`
  return {
    read,
    entries:
      history.action === `remove`
        ? read.filter(([label]) => label !== target)
        : history.action === `insert`
          ? [...read, [`item-${history.size}`, 1]]
          : read.map(([label]): [string, number] => [
              label,
              label === target ? 2 : 1,
            ]),
  }
}

// The driver fills one key, reads it with `get`, and applies the change
// through `addValue` inside its walk of the result, at the chosen position.
// It reads each entry at its own step, so an entry that the change removed
// or rewrote in the result stays visible.
function driveSnapshot(
  history: SnapshotHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const spy = vi.spyOn(hashing, `hash`)
  if (history.collide) spy.mockReturnValue(7)
  try {
    // Snapshot rows are object rows only; the RegExp rows belong to the
    // collision driver.
    const index = new Index<string, SnapshotValue>()
    const project = ([value, mult]: [SnapshotValue, number]): [
      string,
      number,
    ] => [Array.isArray(value) ? value[1].id : value.id, mult]
    // A bucket is the rows under one prefix; `get` lists each bucket in turn.
    const bucketOf = (value: SnapshotValue): string =>
      Array.isArray(value) ? value[0] : ``
    const values = Array.from({ length: history.size }, (_, i) => {
      const row: CollisionRow = { id: `item-${i}`, value: i }
      return (
        history.prefixed ? [`p${i % history.spread}`, row] : row
      ) satisfies SnapshotValue
    })
    for (const value of values) index.addValue(`k1`, [value, 1])

    const visit = history.visit % history.size
    // An `insert` adds the row after the last one the key holds, under the
    // prefix its position gives it.
    const fresh: CollisionRow = {
      id: `item-${history.size}`,
      value: history.size,
    }
    const target: SnapshotValue =
      history.action === `insert`
        ? history.prefixed
          ? [`p${history.size % history.spread}`, fresh]
          : fresh
        : values[history.target % history.size]!
    const read = index.get(`k1`)
    const returned = read.map(project)
    const walked: Array<[string, number]> = []
    let reread: Array<[string, number]> | null = null
    for (let position = 0; position < read.length; position++) {
      walked.push(project(read[position]!))
      if (position !== visit) continue
      const targetId = project([target, 0])[0]
      const relation =
        targetId === walked[position]![0]
          ? `current`
          : walked.some(([id]) => id === targetId)
            ? `earlier`
            : `later`
      // The change lands in another bucket than the walked entry's.
      const otherBucket =
        history.prefixed && bucketOf(read[position]![0]) !== bucketOf(target)
      if (history.action === `remove`)
        observe(`reach`, `removes-${relation}-entry`)
      else if (history.action === `insert`)
        observe(`reach`, `inserts-new-entry`)
      else if (relation === `later`) observe(`reach`, `raises-later-entry`)
      if (otherBucket && history.action !== `insert`)
        observe(
          `reach`,
          history.action === `remove`
            ? `removes-other-prefix-entry`
            : `raises-other-prefix-entry`,
        )
      index.addValue(`k1`, [target, history.action === `remove` ? -1 : 1])
      if (history.reread) {
        reread = index.get(`k1`).map(project).sort(byLabel)
        observe(`reach`, `reread-after-change`)
      }
    }

    observe(`after walk`, {
      returned,
      walked,
      after: read.map(project),
      entries: index.get(`k1`).map(project).sort(byLabel),
      reread,
    } satisfies SnapshotCut)
    observe(
      `reach`,
      history.size <= 2 ? `small-bucket-read` : `promoted-bucket-read`,
    )
    if (history.prefixed && history.spread >= 2 && history.size >= 2)
      observe(`reach`, `multi-bucket-read`)
    // A bucket of two never hashes, so only a promoted bucket reads colliding
    // storage.
    if (history.collide && history.size >= 3)
      observe(`reach`, `colliding-bucket-read`)
  } finally {
    spy.mockRestore()
  }
}

function checkSnapshot(
  _history: SnapshotHistory,
  trace: ReadonlyArray<Observation>,
  expected: SnapshotExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as SnapshotCut
    // The result holds each row once (model), and the walk and the reread see
    // it exactly as returned, entry for entry and in order (stability).
    const mismatch =
      differs(
        checkpoint,
        `read entries`,
        [...actual.returned].sort(byLabel),
        expected.read,
      ) ??
      differs(
        checkpoint,
        `stable get result`,
        actual.walked,
        actual.returned,
      ) ??
      differs(checkpoint, `stable get result`, actual.after, actual.returned) ??
      differs(
        checkpoint,
        `summed multiplicities`,
        actual.entries,
        expected.entries,
      ) ??
      // A reread after the change holds the entries that the change left.
      (actual.reread === null
        ? undefined
        : differs(
            checkpoint,
            `summed multiplicities`,
            actual.reread,
            expected.entries,
          ))
    if (mismatch) return mismatch
  }
  return pass
}

// Each builder fixes the bucket kind or the position of the removed entry and
// keeps the rest of the generated history. The positions assume that `get`
// returns rows in insertion order; if it did not, the builder's state would
// not be entered and its unit would fail.
const snapshotConstructed: ReadonlyArray<ConstructedHistory<SnapshotHistory>> =
  [
    {
      name: `current entry removed from a small bucket`,
      enters: [`small-bucket-read`, `removes-current-entry`],
      build: (history) => ({
        ...history,
        spread: 1,
        size: 2,
        visit: history.visit % 2,
        target: history.visit % 2,
        action: `remove`,
      }),
    },
    {
      name: `current entry removed from a promoted bucket`,
      enters: [`promoted-bucket-read`, `removes-current-entry`],
      build: (history) => {
        const size = 3 + (history.size % 6)
        return {
          ...history,
          spread: 1,
          size,
          collide: false,
          visit: history.visit % size,
          target: history.visit % size,
          action: `remove`,
        }
      },
    },
    {
      name: `current entry removed from a colliding promoted bucket`,
      enters: [
        `promoted-bucket-read`,
        `colliding-bucket-read`,
        `removes-current-entry`,
      ],
      build: (history) => {
        const size = 3 + (history.size % 6)
        return {
          ...history,
          spread: 1,
          size,
          collide: true,
          visit: history.visit % size,
          target: history.visit % size,
          action: `remove`,
        }
      },
    },
    {
      name: `earlier entry removed during the walk`,
      enters: [`removes-earlier-entry`],
      build: (history) => {
        const size = 2 + (history.size % 7)
        const visit = 1 + (history.visit % (size - 1))
        return {
          ...history,
          spread: 1,
          size,
          visit,
          target: history.target % visit,
          action: `remove`,
        }
      },
    },
    {
      name: `later entry removed during the walk`,
      enters: [`removes-later-entry`],
      build: (history) => {
        const size = 2 + (history.size % 7)
        const visit = history.visit % (size - 1)
        return {
          ...history,
          spread: 1,
          size,
          visit,
          target: visit + 1 + (history.target % (size - 1 - visit)),
          action: `remove`,
        }
      },
    },
    {
      name: `later entry raised during the walk`,
      enters: [`raises-later-entry`],
      build: (history) => {
        const size = 2 + (history.size % 7)
        const visit = history.visit % (size - 1)
        return {
          ...history,
          spread: 1,
          size,
          visit,
          target: visit + 1 + (history.target % (size - 1 - visit)),
          action: `raise`,
        }
      },
    },
    // With two prefixes, `get` lists the rows of prefix p0 (rows 0 and 2) and
    // then of p1 (rows 1 and 3), so the first walked entry is row 0. Row 1 is
    // then in another bucket, which the walk reaches next.
    {
      name: `entry removed from another prefix bucket, then reread`,
      enters: [
        `multi-bucket-read`,
        `removes-other-prefix-entry`,
        `reread-after-change`,
      ],
      build: (history) => ({
        ...history,
        prefixed: true,
        spread: 2,
        size: 4,
        collide: false,
        visit: 0,
        target: 1,
        action: `remove`,
        reread: true,
      }),
    },
    {
      name: `entry raised in another prefix bucket during the walk`,
      enters: [`multi-bucket-read`, `raises-other-prefix-entry`],
      build: (history) => ({
        ...history,
        prefixed: true,
        spread: 2,
        size: 4,
        collide: false,
        visit: 0,
        target: 1,
        action: `raise`,
        reread: false,
      }),
    },
    // Promoted buckets: each prefix holds four rows, so the first walked row
    // (row 0, prefix p0) and the removed row (row 1, prefix p1) sit in buckets
    // that are both promoted.
    {
      name: `entry removed from another promoted prefix bucket`,
      enters: [
        `multi-bucket-read`,
        `promoted-bucket-read`,
        `removes-other-prefix-entry`,
      ],
      build: (history) => ({
        ...history,
        prefixed: true,
        spread: 2,
        size: 8,
        collide: false,
        visit: 0,
        target: 1,
        action: `remove`,
        reread: false,
      }),
    },
    // Three prefixes: the walk lists p0 (rows 0 and 3), p1 (rows 1 and 4), and
    // p2 (rows 2 and 5). The first walked row is row 0 and the removed row,
    // row 2, is in the third bucket.
    {
      name: `three prefixes: entry removed from a third bucket`,
      enters: [`multi-bucket-read`, `removes-other-prefix-entry`],
      build: (history) => ({
        ...history,
        prefixed: true,
        spread: 3,
        size: 6,
        collide: false,
        visit: 0,
        target: 2,
        action: `remove`,
        reread: false,
      }),
    },
    {
      name: `new row inserted during a promoted-bucket walk and reread`,
      enters: [
        `promoted-bucket-read`,
        `inserts-new-entry`,
        `reread-after-change`,
      ],
      build: (history) => ({
        ...history,
        size: 4,
        visit: 1,
        action: `insert`,
        reread: true,
      }),
    },
  ]

// ---------------------------------------------------------------------------
// Throwing append, `ivm.index-append-rejection`. `join` appends a delta Index,
// and `Index.append` calls `addValue` for each delta entry in the order that
// `get` returns the delta. A rejected entry can therefore arrive after applied
// ones, and the state that a throwing append leaves is measured here.
// ---------------------------------------------------------------------------

type AppendHistory = {
  prefixed: boolean
  // Rows that the key holds before the append.
  target: Array<AtomicStep>
  // One or two delta entries, in the order the delta holds them.
  delta: Array<AtomicStep>
}

const appendStep = (id: number, kind: AtomicKind): AtomicStep => ({
  id,
  kind,
  multiplicity: 1,
})

const appendArbitrary: fc.Arbitrary<AppendHistory> = fc.record({
  prefixed: fc.boolean(),
  target: fc.array(
    fc.record({
      id: fc.integer({ min: 0, max: 5 }),
      kind: fc.constant<AtomicKind>(`row`),
      multiplicity: fc.constantFrom(-1, 1, 2),
    }),
    { maxLength: 4 },
  ),
  delta: fc.array(
    fc.record({
      id: fc.integer({ min: 0, max: 5 }),
      kind: fc.constantFrom<AtomicKind>(`row`, `cyclic`, `deep`),
      multiplicity: fc.constantFrom(-2, -1, 1, 2),
    }),
    { minLength: 1, maxLength: 2 },
  ),
})

type AppendCut = {
  // The name of the thrown error, or null when the append returned.
  threw: string | null
  before: Array<[string, number]>
  // The delta's labels in the order that `get` returned them.
  deltaOrder: Array<string>
  entries: Array<[string, number]>
  has: boolean
  presence: IndexPresence
}

type AppendExpected = {
  before: Map<string, number>
  delta: Map<string, number>
  // The entries after a full append: the target plus the whole delta.
  applied: Array<[string, number]>
  // A throw is legal only when the delta holds a value that `hash` rejects.
  mayThrow: boolean
}

// The model sums each side by label, as the multiset contract does. It says
// nothing about which delta entries a throwing append applies.
function sumByLabel(steps: ReadonlyArray<AtomicStep>): Map<string, number> {
  const sums = new Map<string, number>()
  for (const step of steps) {
    const label = atomicStepLabel(step)
    const sum = (sums.get(label) ?? 0) + step.multiplicity
    if (sum === 0) sums.delete(label)
    else sums.set(label, sum)
  }
  return sums
}

function expectedAppend(history: AppendHistory): AppendExpected {
  const before = sumByLabel(history.target)
  const delta = sumByLabel(history.delta)
  const applied = new Map(before)
  for (const [label, mult] of delta) {
    const sum = (applied.get(label) ?? 0) + mult
    if (sum === 0) applied.delete(label)
    else applied.set(label, sum)
  }
  return {
    before,
    delta,
    applied: [...applied].sort(byLabel),
    mayThrow: history.delta.some((step) => step.kind !== `row`),
  }
}

function appendValue(step: AtomicStep, prefixed: boolean): AtomicValue {
  const row = makeAtomicRow(step)
  return prefixed ? [`p`, row] : row
}

// The target and the delta are built with `addValue`. The delta holds at most
// two entries, so building it never promotes a bucket and never hashes.
function driveAppend(
  history: AppendHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const target = new Index<string, AtomicValue>()
  for (const step of history.target)
    target.addValue(`k1`, [
      appendValue(step, history.prefixed),
      step.multiplicity,
    ])
  const delta = new Index<string, AtomicValue>()
  for (const step of history.delta)
    delta.addValue(`k1`, [
      appendValue(step, history.prefixed),
      step.multiplicity,
    ])
  const before = projectAtomicEntries(target.get(`k1`))
  const deltaOrder = delta.get(`k1`).map(([value]) => atomicValueLabel(value))

  let threw: string | null = null
  try {
    target.append(delta)
  } catch (error) {
    threw = error instanceof Error ? error.name : `not an Error`
  }
  const entries = projectAtomicEntries(target.get(`k1`))
  observe(`after append`, {
    threw,
    before,
    deltaOrder,
    entries,
    has: target.has(`k1`),
    presence: {
      hasPresence: target.hasPresence(`k1`),
      consolidatedMultiplicity: target.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(target.getPresenceKeys()).has(`k1`),
    },
  } satisfies AppendCut)

  // Measured outcome: whether a throwing append kept any delta entry.
  const beforeSums = new Map(before)
  const afterSums = new Map(entries)
  const keptDelta = deltaOrder.some(
    (label) => (afterSums.get(label) ?? 0) !== (beforeSums.get(label) ?? 0),
  )
  if (threw !== null)
    observe(
      `reach`,
      keptDelta
        ? `rejected-append-keeps-delta-entry`
        : `rejected-append-keeps-no-delta-entry`,
    )
  const firstRejected = deltaOrder.findIndex((label) => !ordinary(label))
  if (threw !== null && firstRejected > 0)
    observe(`reach`, `throw-after-ordinary-delta-entry`)
  if (
    threw !== null &&
    firstRejected === 0 &&
    deltaOrder.slice(1).some(ordinary)
  )
    observe(`reach`, `throw-before-ordinary-delta-entry`)
  if (threw === null && deltaOrder.every(ordinary))
    observe(`reach`, `ordinary-append-applies-delta`)
}

// The laws that the multiset contract promises after a throwing append, not
// the ones it leaves open. Each entry label is either held before or in the
// delta; a label outside the delta keeps its prior multiplicity; a delta label
// is at its prior or its fully applied multiplicity. Presence and `has` follow
// the entries that `get` returns.
function checkAppend(
  _history: AppendHistory,
  trace: ReadonlyArray<Observation>,
  expected: AppendExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as AppendCut
    const got = new Map(actual.entries)
    const labels = new Set([
      ...expected.before.keys(),
      ...expected.delta.keys(),
    ])
    const lawHolds =
      [...got.keys()].every((label) => labels.has(label)) &&
      [...labels].every((label) => {
        const current = got.get(label) ?? 0
        const prior = expected.before.get(label) ?? 0
        const delta = expected.delta.get(label) ?? 0
        return current === prior || (delta !== 0 && current === prior + delta)
      })
    const sum = actual.entries.reduce((total, [, mult]) => total + mult, 0)
    const mismatch =
      differs(
        checkpoint,
        `no spurious rejection`,
        actual.threw !== null && !expected.mayThrow,
        false,
      ) ??
      differs(
        checkpoint,
        `hash boundary error`,
        actual.threw === null ||
          actual.threw === `TypeError` ||
          actual.threw === `RangeError`,
        true,
      ) ??
      (actual.threw === null
        ? differs(
            checkpoint,
            `appended multiset`,
            actual.entries,
            expected.applied,
          )
        : differs(
            checkpoint,
            `append entries from before or delta`,
            lawHolds,
            true,
          )) ??
      differs(
        checkpoint,
        `append presence consistency`,
        actual.has,
        actual.entries.length > 0,
      ) ??
      differs(checkpoint, `append presence consistency`, actual.presence, {
        hasPresence: sum !== 0,
        consolidatedMultiplicity: sum,
        inPresenceKeys: sum !== 0,
      } satisfies IndexPresence)
    if (mismatch) return mismatch
  }
  return pass
}

function corruptAppendCut(
  trace: ReadonlyArray<Observation>,
  mutate: (cut: AppendCut) => AppendCut,
): Array<Observation> {
  return trace.map((entry) =>
    entry.checkpoint === `after append`
      ? { ...entry, value: mutate(entry.value as AppendCut) }
      : entry,
  )
}

// ---------------------------------------------------------------------------
// Campaigns. The fixed and random campaigns run the same property, grammar,
// check, and budget. A seed alone reseeds the random campaign. A path replay
// of INDEX_REFINEMENT_PROPERTY runs its recorded history, and every other
// test in this file stands aside.

describe(`Index refinement oracle`, () => {
  // Preserve both storage modes and every get/has/presence cut.
  oracleProperty({
    id: `ivm.index-refinement`,
    law: {
      statement: `After each addition the Index get/has/presence observations and exact key enumeration hold consolidated entries matching independently summed multiplicities; guarded key traversal agrees with direct get in order, in both structural and prefixIdentity modes. An Index built without presence tracking (trackPresence: false, as a reduce index is) keeps get and has, and each presence read throws. An Index built with no options has the structural identity and tracks presence. Every legal addition and every get, has, and presence read completes without a throw.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above; the trackPresence option and its presence error in indexes.ts (a reduce index is built without presence, indexes.ts Index class comment).`,
      limits: `Up to seventeen signed additions including neutral zero support to two keys over the original primitive/prefixed domain; bucket promotion across the hash threshold is covered by ivm.index-bucket-promotion. Untracked mode is checked only for the get, has, and presence cuts, not its work.`,
    },
    owns: [
      `src/indexes.ts#Index.constructor`,
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.keys`,
      `src/indexes.ts#Index.hasPresence`,
      `src/indexes.ts#Index.getConsolidatedMultiplicity`,
      `src/indexes.ts#Index.getPresenceKeys`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 300,
      fixedSeeds: [20260930],
      states: refinementStates,
      constructed: [
        {
          name: `neutral zero support before generated additions`,
          enters: [
            `zero support on absent key`,
            `zero support on present key`,
            `cancelled consolidated multiplicity`,
          ],
          build: withZeroSupportPrefix,
        },
        {
          name: `opposite value weights cancel their key's multiplicity`,
          enters: [
            `cancelled consolidated multiplicity`,
            `zero consolidated multiplicity with retained values`,
          ],
          build: withCancelledMultiplicityPrefix,
        },
      ],
    },
    model: (additions) => refinementExpectations(additions, refinementModes),
    driver: (additions, observe) =>
      driveIndex(additions, refinementModes, observe),
    check: (_additions, trace, expected) =>
      checkIndexRefinement(trace, expected),
    calibrations: [
      {
        name: `rejects a legal addition that throws`,
        law: `legal operations complete`,
        corrupt: (trace) => [
          ...trace,
          {
            checkpoint: `structural: rejection`,
            value: `TypeError: existing.addValue is not a function`,
          },
        ],
      },
      {
        name: `rejects an omitted key during enumeration`,
        law: `Index key enumeration`,
        history: {
          constructed: `opposite value weights cancel their key's multiplicity`,
        },
        corrupt: (trace, history) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `structural: after addition 1 for k1`)
              return entry
            const snapshot = entry.value as IndexSnapshot
            return {
              ...entry,
              value: {
                ...snapshot,
                keys: snapshot.keys.filter((key) => key !== history[0]!.key),
              },
            }
          }),
      },
      ...([`consolidatedMultiplicity`, `presenceKeys`] as const).map(
        (field) => ({
          name: `rejects incorrect ${field} after opposite weights cancel`,
          law: field,
          history: {
            constructed: `opposite value weights cancel their key's multiplicity`,
          },
          corrupt: (
            trace: ReadonlyArray<Observation>,
            history: Array<Addition>,
          ) =>
            trace.map((entry) => {
              if (entry.checkpoint !== `structural: after addition 1 for k1`)
                return entry
              const snapshot = entry.value as IndexSnapshot
              return {
                ...entry,
                value: {
                  ...snapshot,
                  presenceReads: {
                    ...snapshot.presenceReads,
                    [field]: {
                      value:
                        field === `presenceKeys`
                          ? [
                              ...(snapshot.presenceReads.presenceKeys.value ??
                                []),
                              history[0]!.key,
                            ]
                          : (snapshot.presenceReads.consolidatedMultiplicity
                              .value ?? 0) + 1,
                    },
                  },
                },
              }
            }),
        }),
      ),
      {
        name: `rejects a generated construction missing retained zero-mass reach`,
        law: `declared Index state observed`,
        history: {
          constructed: `opposite value weights cancel their key's multiplicity`,
        },
        corrupt: (trace) =>
          trace.filter(
            (entry) =>
              !(
                entry.checkpoint === `reach` &&
                entry.value ===
                  `zero consolidated multiplicity with retained values`
              ),
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-bucket-promotion`,
    law: {
      statement: `After each addition the Index get/has/presence observations hold consolidated entries matching independently summed multiplicities, across small linear buckets, hash-promoted buckets, and drains to empty; an Index allocates two Maps when built and one more only when a third distinct value promotes a bucket.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above; memory use is a law of the Index (maintainer decision, 2026-11-30). The promotion threshold (3 distinct values) and demotion threshold (1) are implementation parameters of indexes.ts that the model names, as the hash caps are for hash.ts; a design that moves them changes this law's expected counts, not the contract.`,
      limits: `Up to twenty-four signed additions (including zero multiplicity) with sixteen distinct payloads per prefix or unprefixed key; hash collisions are covered by ivm.index-hash-collision, and a get result under later changes to the Index by ivm.index-get-snapshot. The memory law counts Map allocations of the Index alone and leaves out the Maps the hashing module allocates and the PrefixMap, which extends the Map that was global at module load.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
    ],
    histories: {
      arbitrary: promotedBucketArbitrary,
      runs: 100,
      fixedSeeds: [20261127],
      states: [
        `small-bucket`,
        `hash-promoted-bucket`,
        `mixed-prefix-bucket-promoted`,
        `promoted-prefix-demoted-beside-promoted`,
        `mixed-prefix-key-refilled`,
      ],
      constructed: promotionConstructed,
    },
    // The cost law for the direct-storage shortcut, explained above.
    work: { ratio: 1.01 },
    model: (additions) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: (additions, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe, true),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
    calibrations: [
      {
        name: `rejects a bucket that allocates a map below the threshold`,
        law: `bucket map allocations`,
        history: {
          constructed: `small linear buckets drained to empty without promotion`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `structural: map allocations`
              ? { ...entry, value: (entry.value as number) + 1 }
              : entry,
          ),
      },
      {
        name: `rejects duplicate unmerged entries in get`,
        law: `consolidated entries`,
        history: {
          constructed: `prefixed bucket promoted past hash threshold and drained`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            duplicates: [`[string:a]`],
          })),
      },
      {
        name: `rejects wrong summed multiplicity`,
        law: `summed multiplicities`,
        history: {
          constructed: `prefixed bucket promoted past hash threshold and drained`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            values: new Map([[`wrong`, 99]]),
          })),
      },
      {
        name: `rejects stale presence key`,
        law: `consolidated presence`,
        history: {
          constructed: `small linear buckets drained to empty without promotion`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => {
            // This cut is tracked, so its presence is a value, not `untracked`.
            const presence = snap.presence as IndexPresence
            return {
              ...snap,
              presence: {
                ...presence,
                inPresenceKeys: !presence.inPresenceKeys,
              },
            }
          }),
      },
      {
        name: `rejects a mixed-prefix get that drops an entry of a promoted prefix`,
        law: `summed multiplicities`,
        history: {
          constructed: `mixed prefixes: promoted, demoted beside promoted, drained, and refilled`,
        },
        corrupt: (trace) =>
          corruptIndexCut(
            trace,
            (snap) => snap.values.size >= 6,
            (snap) => ({
              ...snap,
              values: new Map([...snap.values].slice(1)),
            }),
            `first`,
          ),
      },
      {
        name: `rejects a stale presence key after a mixed key drains`,
        law: `consolidated presence`,
        history: {
          constructed: `mixed prefixes: promoted, demoted beside promoted, drained, and refilled`,
        },
        corrupt: (trace) =>
          corruptIndexCut(
            trace,
            (snap) => snap.values.size === 0 && !snap.has,
            (snap) => ({
              ...snap,
              presence: {
                ...(snap.presence as IndexPresence),
                inPresenceKeys: true,
              },
            }),
            `last`,
          ),
      },
      {
        name: `rejects a refilled mixed key reported as absent`,
        law: `key presence`,
        history: {
          constructed: `mixed prefixes: promoted, demoted beside promoted, drained, and refilled`,
        },
        corrupt: (trace) =>
          corruptIndexCut(
            trace,
            (snap) => snap.has,
            (snap) => ({ ...snap, has: false }),
            `last`,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-update-work`,
    law: {
      statement: `Initial insert, a two-entry prefixed row update delta, and its append preserve multiset entries without reading untouched trailing fields; small buckets (<= 2) avoid trailing reads, buckets past 2 promote with 0 peer reads and O(N) reversed-field work, buckets shrinking to 1 demote so later 2-entry updates again read 0 trailing fields, and no plain row or tuple takes a kind test.`,
      authority: `Work counting, memory use, and speed are laws of the Index (maintainer decision, 2026-11-30); the incremental join delta update and ValueMap promotion/demotion work contract documented above.`,
      limits: `Single-key prefixed update deltas whose rows differ in an early scalar field and share a reference on retraction, single-prefix buckets of 2..10 distinct rows, 8-row reversed-field buckets, and demotion from a peak of 3..8 rows to any one surviving row. The laws are the work counts; the bucket sizes at which storage promotes (3) and demotes (1) are where the implementation meets them, and the reversed-field bound of 16 reads for 8 rows runs at one bucket size. Memory use is owned by ivm.index-bucket-promotion.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.append`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/hashing/hash.ts#objectParts`,
    ],
    histories: {
      arbitrary: updateWorkArbitrary,
      runs: 100,
      fixedSeeds: [20261128],
      states: [
        `retract-first-update`,
        `insert-first-update`,
        `small-bucket-work`,
        `promoted-bucket-work`,
      ],
      constructed: [
        {
          name: `retract-first row update`,
          enters: [`retract-first-update`],
          build: (history) => ({ ...history, retractFirst: true }),
        },
        {
          name: `insert-first row update`,
          enters: [`insert-first-update`],
          build: (history) => ({ ...history, retractFirst: false }),
        },
        {
          name: `small-bucket boundary at 2 distinct rows`,
          enters: [`small-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 2 }),
        },
        {
          name: `promoted-bucket boundary at 3 distinct rows`,
          enters: [`promoted-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 3 }),
        },
      ],
    },
    model: (history): UpdateWorkExpected => ({
      delta: {
        entries: (
          [
            [
              updateEntryLabel(
                history.prefix,
                history.before,
                `old`,
                `join-key`,
              ),
              -1,
            ],
            [
              updateEntryLabel(
                history.prefix,
                history.after,
                `new`,
                `join-key`,
              ),
              1,
            ],
          ] as Array<[string, number]>
        ).sort(byLabel),
        has: true,
        untouchedReads: 0,
      },
      appended: {
        entries: [
          [
            updateEntryLabel(history.prefix, history.after, `new`, `join-key`),
            1,
          ],
        ],
        has: true,
        untouchedReads: 0,
      },
      bucket: {
        size:
          history.bucketSize >= 3 ? history.bucketSize - 1 : history.bucketSize,
        smallBucketHeavyReads: 0,
        postPromotionPeerReads: 0,
      },
      reversedAndDemotion: {
        reversedBounded: true,
        demotedHeavyReads: 0,
        // The surviving row and the one added after demotion.
        entries: [
          [history.survivor % history.peak, 1],
          [999, 1],
        ],
      },
      kindTests: 0,
    }),
    driver: driveUpdateWork,
    check: checkUpdateWork,
    calibrations: [
      {
        name: `rejects a delta tuple stored under another join key`,
        law: `delta versions`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after delta`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    entries: (entry.value as UpdateWorkCut).entries.map(
                      ([label, mult]): [string, number] => [
                        label.replace(/join-key$/, `other-key`),
                        mult,
                      ],
                    ),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a demotion that loses the surviving row`,
        law: `demoted bucket entries`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after reversed and demotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReversedAndDemotionCut),
                    entries: [[999, 1]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects an update that reads untouched trailing fields`,
        law: `bounded update work`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after delta`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    untouchedReads: 1,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unconsolidated duplicate delta entries`,
        law: `delta versions`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace, history) =>
          trace.map((entry) =>
            entry.checkpoint === `after delta`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    entries: [
                      [history.before, -2],
                      [history.before, 1],
                      [history.after, 1],
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects wrong appended state versions`,
        law: `state versions`,
        history: { constructed: `insert-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after append`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    entries: [],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects eager hashing below threshold 2`,
        law: `bounded small-bucket work`,
        history: { constructed: `small-bucket boundary at 2 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after bucket`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BucketWorkCut),
                    smallBucketHeavyReads: 1,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unpromoted linear scan past threshold 2`,
        law: `bounded promoted lookup`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after bucket`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BucketWorkCut),
                    postPromotionPeerReads: 2,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unbounded reversed-field reads`,
        law: `bounded reversed-field work`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after reversed and demotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReversedAndDemotionCut),
                    reversedBounded: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a kind test on a plain row`,
        law: `plain rows skip kind tests`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after all additions`
              ? { ...entry, value: 1 }
              : entry,
          ),
      },
      {
        name: `rejects one-way promotion that fails to demote at size 1`,
        law: `demoted bucket work`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after reversed and demotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReversedAndDemotionCut),
                    demotedHeavyReads: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-atomic-promotion`,
    law: {
      statement: `An Index.addValue that throws a hash boundary error leaves every entry, key, and presence observation unchanged; one that returns changes the multiset as any addition does; and a history without cyclic or deep values never throws.`,
      authority: `Index multiset and presence contract documented above; hash.ts rejects cyclic values with a TypeError (hash-identity-oracle.property.test.ts) and values past its depth limit with a RangeError (hash-work.test.ts). Atomicity is an internal invariant of the Index, not a public guarantee (maintainer decision, 2026-11-30): no caller promises to continue after a throw.`,
      limits: `Up to ten signed additions to one key of six ids in ordinary, self-cyclic, and 800-deep forms, prefixed or unprefixed. Does not promise which addition of a cyclic or deep value is rejected, or that such values are legal Index payloads.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
    ],
    histories: {
      arbitrary: atomicPromotionArbitrary,
      runs: 50,
      fixedSeeds: [20261129],
      states: [
        `existing-cyclic-prefixed`,
        `existing-cyclic-unprefixed`,
        `incoming-cyclic`,
        `throw-in-promoted-bucket`,
        `deep-value-rejected`,
        `ordinary-promotion`,
      ],
      constructed: [
        {
          name: `existing cyclic entry throws on unprefixed promotion`,
          enters: [`existing-cyclic-unprefixed`],
          build: (history) => ({
            prefixed: false,
            steps: [
              ...atomicSteps(`cyclic`, `row`, `row`),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `existing cyclic entry throws on prefixed promotion`,
          enters: [`existing-cyclic-prefixed`],
          build: (history) => ({
            prefixed: true,
            steps: [
              ...atomicSteps(`cyclic`, `row`, `row`),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `incoming 3rd cyclic entry throws on promotion`,
          enters: [`incoming-cyclic`],
          build: (history) => ({
            ...history,
            steps: [
              ...atomicSteps(`row`, `row`, `cyclic`),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `incoming cyclic entry throws in a promoted bucket`,
          enters: [`incoming-cyclic`, `throw-in-promoted-bucket`],
          build: (history) => ({
            ...history,
            steps: [
              ...atomicSteps(`row`, `row`, `row`, `row`, `cyclic`),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `deep entry throws on promotion`,
          enters: [`deep-value-rejected`],
          build: (history) => ({
            ...history,
            steps: [
              ...atomicSteps(`row`, `deep`, `row`),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `ordinary rows promote without a rejection`,
          enters: [`ordinary-promotion`],
          build: (history) => ({
            ...history,
            steps: [
              ...atomicSteps(`row`, `row`, `row`, `row`),
              ...history.steps
                .slice(0, 2)
                .map((step): AtomicStep => ({ ...step, kind: `row` })),
            ],
          }),
        },
      ],
    },
    model: expectedAtomicPromotion,
    driver: driveAtomicPromotion,
    check: checkAtomicPromotion,
    calibrations: [
      {
        name: `rejects shifted entry weights after a rejected addition`,
        law: `atomic entry retention`,
        history: {
          constructed: `existing cyclic entry throws on unprefixed promotion`,
        },
        corrupt: (trace) =>
          corruptFirstRejection(trace, (cut) => ({
            ...cut,
            entries: cut.entries.map(([label, mult], position) => [
              label,
              position === 0 ? mult + 1 : mult,
            ]),
          })),
      },
      {
        name: `rejects drifted consolidated multiplicity after a rejected addition`,
        law: `atomic presence retention`,
        history: {
          constructed: `incoming cyclic entry throws in a promoted bucket`,
        },
        corrupt: (trace) =>
          corruptFirstRejection(trace, (cut) => ({
            ...cut,
            presence: {
              ...cut.presence,
              consolidatedMultiplicity:
                cut.presence.consolidatedMultiplicity + 1,
            },
          })),
      },
      {
        name: `rejects a rejection in a history of ordinary rows`,
        law: `no spurious rejection`,
        history: {
          constructed: `ordinary rows promote without a rejection`,
        },
        corrupt: (trace) =>
          trace.map((entry, position) =>
            position === 0
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as AtomicStepCut),
                    threw: `TypeError`,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-hash-collision`,
    law: {
      statement: `Under 32-bit hash collisions, forced by a constant digest and real between a birthday-searched pair of rows, Index, D2 reduce, and D2 join keep distinct structural values separate on both sides of promotion, cancel equal values, and emit each reduce summary and join row at its signed multiplicity; each addition hashes nothing while the bucket holds at most two values, every value once at the promotion, and its own value once in a promoted bucket, which stays promoted until one value remains.`,
      authority: `D2 value identity (glossary.md, hash-identity-oracle.property.test.ts), D2 Index storage collision defect (oracle-coverage.md), and work counting as a law of the Index (maintainer decision, 2026-11-30). The hash counts 0, 3, and 1 follow the same named thresholds (promote at 3 distinct values, demote at 1), implementation parameters of indexes.ts`,
      limits: `Up to 16 signed additions of 10 distinct object payloads and fresh NaN-lastIndex RegExp rows (one shared id, so one hash under the real digest) under a forced constant digest or under the unreplaced hash with one colliding pair. A get result under later changes to the Index is covered by ivm.index-get-snapshot.`,
    },
    // The driver builds a real D2 join graph, so this property owns the
    // `join` builder: its graph guard and its wiring are judged here by
    // `cross-graph join rejected` and the rejection cut.
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/operators/join.ts#join`,
    ],
    histories: {
      arbitrary: collisionArbitrary,
      runs: 60,
      fixedSeeds: [20261130],
      states: [
        `colliding-small-bucket`,
        `colliding-promoted-bucket`,
        `colliding-promoted-shrunk-to-two`,
        `colliding-drain`,
        `real-digest-collision`,
        `nan-regexp-held-together`,
        `nan-regexp-promoted`,
      ],
      constructed: [
        {
          // A promoted bucket that shrank to two values stays promoted, so one
          // more value hashes once; a bucket that demoted at two would hash
          // all three.
          name: `promoted colliding bucket shrunk to two values`,
          enters: [
            `colliding-small-bucket`,
            `colliding-promoted-bucket`,
            `colliding-promoted-shrunk-to-two`,
          ],
          build: (history) => ({
            prefixed: history.prefixed,
            digest: history.digest,
            shape: `shrink`,
            steps: [
              {
                id: 2,
                multiplicity:
                  Math.abs(history.steps[0]?.multiplicity ?? 1) || 1,
              },
            ],
          }),
        },
        {
          name: `unprefixed colliding rows promoted past threshold and drained`,
          enters: [
            `colliding-small-bucket`,
            `colliding-promoted-bucket`,
            `colliding-drain`,
          ],
          build: (history) => ({
            prefixed: false,
            digest: `forced`,
            shape: `free`,
            steps: [
              { id: 0, multiplicity: 1 },
              { id: 1, multiplicity: 1 },
              { id: 2, multiplicity: 1 },
              { id: 3, multiplicity: 1 },
              { id: 0, multiplicity: 1 },
              { id: 0, multiplicity: -2 },
              { id: 1, multiplicity: -1 },
              { id: 2, multiplicity: -1 },
              { id: 3, multiplicity: -1 },
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `prefixed colliding rows promoted past threshold`,
          enters: [`colliding-small-bucket`, `colliding-promoted-bucket`],
          build: (history) => ({
            prefixed: true,
            digest: `forced`,
            shape: `free`,
            steps: [
              ...Array.from({ length: 9 }, (_, id) => ({
                id,
                multiplicity: 1,
              })),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          // Rows 0 and 1 share a real digest. They sit together in a small
          // bucket, then in one chain of a promoted bucket, and a fresh copy
          // of row 0 cancels it there.
          name: `real colliding pair kept apart across promotion and cancelled`,
          enters: [
            `real-digest-collision`,
            `colliding-small-bucket`,
            `colliding-promoted-bucket`,
          ],
          build: (history) => ({
            prefixed: history.prefixed,
            digest: `real`,
            shape: `free`,
            steps: [
              { id: 0, multiplicity: 1 },
              { id: 1, multiplicity: 1 },
              { id: 2, multiplicity: 1 },
              { id: 3, multiplicity: 1 },
              { id: 0, multiplicity: -1 },
              { id: 1, multiplicity: 1 },
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          // Three NaN-lastIndex RegExp rows share a hash under the real digest
          // and sit in one bucket. Equality keeps them apart, so the bucket
          // promotes with all three still held; a hash hit must not merge them.
          name: `NaN-lastIndex RegExp rows promoted past threshold under the real digest`,
          enters: [`nan-regexp-held-together`, `nan-regexp-promoted`],
          build: (history) => ({
            prefixed: history.prefixed,
            digest: `real`,
            shape: `free`,
            steps: [
              { id: NAN_REGEXP_STEP, multiplicity: 1 },
              { id: NAN_REGEXP_STEP, multiplicity: 1 },
              { id: NAN_REGEXP_STEP, multiplicity: 1 },
              { id: NAN_REGEXP_STEP, multiplicity: -1 },
              ...history.steps.slice(0, 2),
            ],
          }),
        },
      ],
    },
    model: expectedCollision,
    driver: driveCollision,
    check: checkCollision,
    calibrations: [
      {
        name: `rejects merged colliding index entries`,
        law: `collision-safe index entries`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    indexEntries: [[`item-1`, 2]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged colliding reduce output`,
        law: `collision-safe reduce`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    reduceEntries: [[`item-1:2`, 1]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a reduce summary emitted at weight 2`,
        law: `collision-safe reduce`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    reduceEntries: (
                      entry.value as CollisionObserved
                    ).reduceEntries.map(([summary]): [string, number] => [
                      summary,
                      2,
                    ]),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a promoted bucket that rehashes every value`,
        law: `hash calls per addition`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    hashCalls: (entry.value as CollisionObserved).hashCalls.map(
                      (calls) => (calls === 1 ? 3 : calls),
                    ),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a real colliding pair merged into one entry`,
        law: `collision-safe index entries`,
        history: {
          constructed: `real colliding pair kept apart across promotion and cancelled`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    indexEntries: (
                      entry.value as CollisionObserved
                    ).indexEntries.slice(1),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged colliding join output`,
        law: `collision-safe join`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    joinEntries: [[`item-1`, 2]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects join output whose multiplicities are off by one`,
        law: `collision-safe join`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    joinEntries: (
                      entry.value as CollisionObserved
                    ).joinEntries.map(([label, mult]): [string, number] => [
                      label,
                      mult + 1,
                    ]),
                  },
                }
              : entry,
          ),
      },
      {
        // The first three NaN-lastIndex RegExp rows merge into one entry, as a
        // hash hit without an equality check would make them. The fourth row
        // and the others stay, so the wrong answer differs from the model.
        name: `rejects NaN-lastIndex RegExp rows merged by a hash hit`,
        law: `collision-safe index entries`,
        history: {
          constructed: `NaN-lastIndex RegExp rows promoted past threshold under the real digest`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    indexEntries: [
                      [`nan-regexp#0`, 3],
                      [`nan-regexp#3`, -1],
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a NaN-lastIndex RegExp reduce summary that merges its rows`,
        law: `collision-safe reduce`,
        history: {
          constructed: `NaN-lastIndex RegExp rows promoted past threshold under the real digest`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    reduceEntries: [[`nan-regexp#0:3`, 1]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a NaN-lastIndex RegExp join output that merges its rows`,
        law: `collision-safe join`,
        history: {
          constructed: `NaN-lastIndex RegExp rows promoted past threshold under the real digest`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    joinEntries: [[`nan-regexp#0`, 3]],
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-deep-cached-values`,
    law: {
      statement: `Deep structural values whose hashes were cached bottom-up retract cleanly against structurally equal copies and remain distinct from leaf-differing copies across single-value transitions, PrefixMap entries, linear ValueMaps, and promoted ValueMaps without overflowing the call stack.`,
      authority: `D2 value identity (glossary.md, hash-identity-oracle.property.test.ts) and Index multiset refinement (index-refinement-oracle.property.test.ts).`,
      limits: `Single-key and multi-key deep chains of depth 3,000–4,000 with bottom-up cached hashes, in prefixed and unprefixed forms across retract-equal, keep-distinct, and promote-and-retract histories.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#compareHashValues`,
    ],
    histories: {
      arbitrary: deepCachedArbitrary,
      runs: 16,
      fixedSeeds: [20261201],
      states: [
        `retract-equal`,
        `keep-distinct`,
        `promote-and-retract`,
        `multi-key-stack`,
      ],
      constructed: [
        {
          name: `unprefixed deep chain retracts equal copy without stack overflow`,
          enters: [`retract-equal`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `chain`,
            prefixed: false,
            mode: `retract-equal`,
          }),
        },
        {
          name: `prefixed multi-key deep chain keeps leaf-differing copy distinct`,
          enters: [`keep-distinct`, `multi-key-stack`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `multi-key`,
            prefixed: true,
            mode: `keep-distinct`,
          }),
        },
        {
          name: `multi-key deep chain promotes past threshold and retracts equal copy`,
          enters: [`promote-and-retract`, `multi-key-stack`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `multi-key`,
            prefixed: false,
            mode: `promote-and-retract`,
          }),
        },
      ],
    },
    model: expectedDeepCached,
    driver: driveDeepCached,
    check: checkDeepCached,
    calibrations: [
      {
        name: `rejects stack overflow on deep retraction`,
        law: `no stack overflow`,
        history: {
          constructed: `unprefixed deep chain retracts equal copy without stack overflow`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after deep cached history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as DeepCachedExpected),
                    threw: true,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged leaf-differing deep entries`,
        law: `deep multiset entries`,
        history: {
          constructed: `prefixed multi-key deep chain keeps leaf-differing copy distinct`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after deep cached history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as DeepCachedExpected),
                    entries: [],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a deep entry returned without its prefix`,
        law: `deep multiset entries`,
        history: {
          constructed: `prefixed multi-key deep chain keeps leaf-differing copy distinct`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after deep cached history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as DeepCachedExpected),
                    entries: (entry.value as DeepCachedExpected).entries.map(
                      ([label, mult]): [string, number] => [
                        label.replace(/^p:/, `-:`),
                        mult,
                      ],
                    ),
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-get-snapshot`,
    law: {
      statement: `The array that Index.get returns holds the entries that the key held at the call, and it and its entries stay unchanged when the caller then removes an entry, raises a multiplicity, or inserts a new row, in small, promoted, and colliding buckets.`,
      authority: `Index.get on main returned a fresh array of entries that later additions replaced and never rewrote; reduce.ts reads a key of its output Index with get and adds to that key while it walks the result.`,
      limits: `One key of one to eight distinct rows and one change, a removal, a raised multiplicity, or one inserted row, at one position of the walk.`,
    },
    owns: [`src/indexes.ts#Index.addValue`, `src/indexes.ts#Index.get`],
    histories: {
      arbitrary: snapshotArbitrary,
      runs: 100,
      fixedSeeds: [20261202],
      states: [
        `small-bucket-read`,
        `promoted-bucket-read`,
        `colliding-bucket-read`,
        `removes-current-entry`,
        `removes-earlier-entry`,
        `removes-later-entry`,
        `raises-later-entry`,
        `multi-bucket-read`,
        `removes-other-prefix-entry`,
        `raises-other-prefix-entry`,
        `inserts-new-entry`,
        `reread-after-change`,
      ],
      constructed: snapshotConstructed,
    },
    model: expectedSnapshot,
    driver: driveSnapshot,
    check: checkSnapshot,
    calibrations: [
      {
        name: `rejects a get result that loses a removed entry`,
        law: `stable get result`,
        history: { constructed: `later entry removed during the walk` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    walked: (entry.value as SnapshotCut).walked.slice(1),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a get result that shows a later multiplicity`,
        law: `stable get result`,
        history: { constructed: `later entry raised during the walk` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    after: (entry.value as SnapshotCut).after.map(
                      ([label, mult]): [string, number] => [label, mult + 1],
                    ),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a get result whose order changed after the walk`,
        law: `stable get result`,
        history: { constructed: `later entry removed during the walk` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    after: [...(entry.value as SnapshotCut).after].reverse(),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a reread get whose result shows the removed entry`,
        law: `summed multiplicities`,
        history: {
          constructed: `entry removed from another prefix bucket, then reread`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    reread: (entry.value as SnapshotCut).returned,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a first get result that changed under a reread from another bucket`,
        law: `stable get result`,
        history: {
          constructed: `entry removed from another prefix bucket, then reread`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    after: (entry.value as SnapshotCut).after.map(
                      ([label, mult]): [string, number] => [label, mult + 1],
                    ),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a get after a raise in another prefix bucket that shows the old multiplicity`,
        law: `summed multiplicities`,
        history: {
          constructed: `entry raised in another prefix bucket during the walk`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after walk`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SnapshotCut),
                    entries: (entry.value as SnapshotCut).entries.map(
                      ([label]): [string, number] => [label, 1],
                    ),
                  },
                }
              : entry,
          ),
      },
    ],
  })

  // A throwing `append` is judged only on what the multiset contract promises;
  // see the header for the part no public read observes.
  oracleProperty({
    id: `ivm.index-append-rejection`,
    law: {
      statement: `After Index.append, get, has, and presence agree with each other. A non-throwing append adds every delta entry. A throwing append changes no entry outside the delta and leaves each delta entry at its prior or its fully applied multiplicity; which delta entries stay applied is internal, because the live query that owns the join crashes on the throw and never reads the Index again.`,
      authority: `Consolidated multiset and presence contract (the Index header: presence tracks the non-zero sum of multiplicities per key); atomicity is an internal invariant of the Index, not a public guarantee (maintainer decision, 2026-11-30); hash.ts rejects cyclic values with a TypeError and deep values with a RangeError.`,
      limits: `One key, a target of up to four ordinary rows, and a delta of one or two entries that are each ordinary, cyclic, or deep. The delta is built without promotion, so only the target's promotion can reject. Covers Index.append only, not join or reduce. The outcome of a throwing append is measured, not judged.`,
    },
    owns: [
      `src/indexes.ts#Index.append`,
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
    ],
    histories: {
      arbitrary: appendArbitrary,
      runs: 50,
      fixedSeeds: [20261203],
      states: [
        `throw-after-ordinary-delta-entry`,
        `throw-before-ordinary-delta-entry`,
        `ordinary-append-applies-delta`,
      ],
      measured: [
        `rejected-append-keeps-delta-entry`,
        `rejected-append-keeps-no-delta-entry`,
      ],
      constructed: [
        {
          name: `ordinary delta entry precedes a rejected entry at promotion`,
          enters: [`throw-after-ordinary-delta-entry`],
          build: (history) => ({
            prefixed: history.prefixed,
            target: [appendStep(0, `row`), appendStep(1, `row`)],
            delta: [appendStep(2, `row`), appendStep(3, `cyclic`)],
          }),
        },
        {
          name: `rejected delta entry precedes an ordinary one at promotion`,
          enters: [`throw-before-ordinary-delta-entry`],
          build: (history) => ({
            prefixed: history.prefixed,
            target: [appendStep(0, `row`), appendStep(1, `row`)],
            delta: [appendStep(3, `cyclic`), appendStep(2, `row`)],
          }),
        },
        {
          name: `ordinary append applies every delta entry`,
          enters: [`ordinary-append-applies-delta`],
          build: (history) => ({
            prefixed: history.prefixed,
            target: [appendStep(0, `row`), appendStep(1, `row`)],
            delta: [appendStep(2, `row`), appendStep(3, `row`)],
          }),
        },
      ],
    },
    model: expectedAppend,
    driver: driveAppend,
    check: checkAppend,
    calibrations: [
      {
        name: `rejects a throwing append that loses an entry it held`,
        law: `append entries from before or delta`,
        history: {
          constructed: `ordinary delta entry precedes a rejected entry at promotion`,
        },
        corrupt: (trace) =>
          corruptAppendCut(trace, (cut) => ({
            ...cut,
            entries: cut.entries.slice(1),
          })),
      },
      {
        name: `rejects a throwing append that adds an entry outside the delta`,
        law: `append entries from before or delta`,
        history: {
          constructed: `ordinary delta entry precedes a rejected entry at promotion`,
        },
        corrupt: (trace) =>
          corruptAppendCut(trace, (cut) => ({
            ...cut,
            entries: [...cut.entries, [`ghost-9`, 1]],
          })),
      },
      {
        name: `rejects a presence key out of step with the entries after a throwing append`,
        law: `append presence consistency`,
        history: {
          constructed: `ordinary delta entry precedes a rejected entry at promotion`,
        },
        corrupt: (trace) =>
          corruptAppendCut(trace, (cut) => ({ ...cut, has: !cut.has })),
      },
      {
        name: `rejects a non-throwing append that drops a delta entry`,
        law: `appended multiset`,
        history: {
          constructed: `ordinary append applies every delta entry`,
        },
        corrupt: (trace) =>
          corruptAppendCut(trace, (cut) => ({
            ...cut,
            entries: cut.entries.slice(1),
          })),
      },
    ],
  })

  // The fixed regressions run through the same production driver, model, and
  // comparison as the generated campaign, with no hand-written expected
  // answer. The mapped grammar cannot take them back, so they form one
  // enumerated property.
  oracleProperty({
    id: `ivm.index-refinement-fixed`,
    law: {
      statement: `After each addition the Index get/has/presence observations and exact key enumeration hold consolidated entries matching independently summed multiplicities; guarded key traversal agrees with direct get in order, in both structural and prefixIdentity modes. An Index built without presence tracking keeps get and has, and each presence read throws.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above; the trackPresence option and its presence error in indexes.ts.`,
      limits: `The named NaN-prefix cancellation and merge regressions only, plus the untracked mode's presence cut.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.keys`,
      `src/indexes.ts#Index.hasPresence`,
      `src/indexes.ts#Index.getConsolidatedMultiplicity`,
      `src/indexes.ts#Index.getPresenceKeys`,
    ],
    histories: fixedHistories,
    label: ({ name }) => `matches the multiset model when ${name}`,
    model: ({ additions }) =>
      refinementExpectations(additions, refinementModes),
    driver: ({ additions }, observe) =>
      driveIndex(additions, refinementModes, observe),
    check: (_history, trace, expected) => checkIndexRefinement(trace, expected),
    calibrations: [
      {
        name: `rejects an untracked Index that reports presence`,
        law: `consolidated presence`,
        history: {
          enumerated: `matches the multiset model when negative zero and zero share a prefix`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint.startsWith(`untracked: `)
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as IndexSnapshot),
                    presence: {
                      hasPresence: false,
                      consolidatedMultiplicity: 0,
                      inPresenceKeys: false,
                    },
                  },
                }
              : entry,
          ),
      },
    ],
  })
})

// The multiset law above judges legal additions. This separate boundary law
// judges a contradictory retained prefix: Index.addValue already rejects it,
// and AGENTS.md requires invariant violations to fail at the boundary before
// admitting the incoming tuple. Neither that guard nor this model promises an
// atomic rollback, unchanged consolidated mass, or later Index usability.
type PrefixFaultPlan = {
  key: `k1` | `k2`
  prefix: number
  payload: string
  weight: number
}
type PrefixFaultObservation = {
  rejected?: boolean
  incomingAdmitted?: boolean
  setupError?: string
}
const prefixFaultModes = [`structural`, `prefixIdentity`] as const
const prefixFaultStates = prefixFaultModes.map(
  (mode) => `contradictory retained prefix in ${mode}`,
)
const prefixFaultArbitrary = fc.record({
  key: fc.constantFrom(`k1` as const, `k2` as const),
  prefix: fc.integer({ min: -8, max: 8 }),
  payload: fc.string({ maxLength: 4 }),
  weight: fc.integer({ min: 1, max: 2 }),
})

// Every plan derives three distinct finite prefixes. Two initial rows promote
// the key to separate prefix buckets; the fault changes the retained row's
// prefix, and the attempted admission still targets its original bucket.
function drivePrefixFault(
  plan: PrefixFaultPlan,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  for (const mode of prefixFaultModes) {
    const index = new Index<string, [number, string]>({
      prefixIdentity: mode === `prefixIdentity`,
      trackPresence: false,
    })
    const first: [number, string] = [plan.prefix, `a:${plan.payload}`]
    const peer: [number, string] = [plan.prefix + 1, `b:${plan.payload}`]
    const incoming: [number, string] = [plan.prefix, `c:${plan.payload}`]
    let retained: [number, string] | undefined
    try {
      index.addValue(plan.key, [first, plan.weight])
      index.addValue(plan.key, [peer, plan.weight])
      retained = index
        .get(plan.key)
        .find(([value]) => value[0] === plan.prefix)?.[0]
    } catch (error) {
      observe(mode, { setupError: String(error) })
      continue
    }
    if (retained !== undefined) {
      retained[0] = plan.prefix + 2
      // The fault counts only when the value returned by the real Index is
      // still retained with its changed prefix before the attempted admission.
      if (
        index.get(plan.key).some(([value]) => value === retained) &&
        retained[0] !== incoming[0]
      )
        observe(`reach`, `contradictory retained prefix in ${mode}`)
    }
    let rejected = false
    try {
      index.addValue(plan.key, [incoming, plan.weight])
    } catch {
      rejected = true
    }
    // Inspect only incoming admission. Existing rows, cached mass, and later
    // mutations have no expected post-fault value under this boundary law.
    observe(mode, {
      rejected,
      incomingAdmitted: index
        .get(plan.key)
        .some(
          ([value, weight]) =>
            value[0] === incoming[0] &&
            value[1] === incoming[1] &&
            weight !== 0,
        ),
    })
  }
}

function checkPrefixFault(
  trace: ReadonlyArray<Observation>,
  expected: { rejected: boolean; incomingAdmitted: boolean },
): Verdict {
  for (const mode of prefixFaultModes) {
    const actual = trace.find(({ checkpoint }) => checkpoint === mode)
      ?.value as PrefixFaultObservation | undefined
    const mismatch =
      differs(mode, `prefix fault setup`, actual?.setupError, undefined) ??
      differs(
        mode,
        `contradictory prefix rejected before admission`,
        actual?.rejected,
        expected.rejected,
      ) ??
      differs(
        mode,
        `contradictory prefix rejected before admission`,
        actual?.incomingAdmitted,
        expected.incomingAdmitted,
      )
    if (mismatch) return mismatch
  }
  const reached = new Set(
    trace
      .filter(({ checkpoint }) => checkpoint === `reach`)
      .map(({ value }) => value),
  )
  // Every generated plan constructs this fault. Its required reach is checked
  // here too, not only in the framework's named constructed-history units.
  return (
    differs(
      `reach`,
      `contradictory prefix state observed`,
      reached,
      new Set(prefixFaultStates),
    ) ?? pass
  )
}

oracleProperty({
  id: `ivm.index-prefix-invariant`,
  law: {
    statement: `When a retained value contradicts its admitted prefix bucket, Index.addValue rejects before admitting the incoming tuple.`,
    authority: `AGENTS.md, Separate Valid Edge Cases from Contract Contradictions; existing Index.addValue Mismatching prefixes invariant guard.`,
    limits: `Two retained prefixed rows, then one mutated retained numeric prefix and an addition under its old prefix; both identity modes with presence tracking disabled. No rollback, consolidated-mass, existing-row-preservation, or post-fault usability guarantee.`,
  },
  owns: [`src/indexes.ts#Index.addValue`],
  histories: {
    arbitrary: prefixFaultArbitrary,
    runs: 100,
    fixedSeeds: [409035],
    states: prefixFaultStates,
    constructed: [
      {
        name: `retained prefix contradicts its admitted bucket`,
        enters: prefixFaultStates,
        build: (generated: PrefixFaultPlan): PrefixFaultPlan => ({
          ...generated,
        }),
      },
    ],
  },
  model: () => ({ rejected: true, incomingAdmitted: false }),
  driver: drivePrefixFault,
  check: (_plan, trace, expected) => checkPrefixFault(trace, expected),
  calibrations: [
    {
      name: `rejects acceptance of the contradictory bucket`,
      law: `contradictory prefix rejected before admission`,
      history: {
        constructed: `retained prefix contradicts its admitted bucket`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `structural`
            ? {
                ...entry,
                value: {
                  ...(entry.value as PrefixFaultObservation),
                  rejected: false,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects admission before the contradictory bucket rejects`,
      law: `contradictory prefix rejected before admission`,
      history: {
        constructed: `retained prefix contradicts its admitted bucket`,
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `structural`
            ? {
                ...entry,
                value: {
                  ...(entry.value as PrefixFaultObservation),
                  incomingAdmitted: true,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects a missing contradictory-prefix observation`,
      law: `contradictory prefix state observed`,
      history: {
        constructed: `retained prefix contradicts its admitted bucket`,
      },
      corrupt: (trace) =>
        trace.filter(
          (entry) =>
            entry.checkpoint !== `reach` ||
            entry.value !== prefixFaultStates[0],
        ),
    },
  ],
})
