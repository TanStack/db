/**
 * # Does an Index hold exactly the summed multiplicity of each value?
 *
 * Law and source: an `Index` maps each key to a multiset of values. Adding
 * `[value, m]` changes that value's multiplicity by `m`, and `get(key)` returns
 * each value whose summed multiplicity is not zero. Two values are the same
 * when they have the same structural identity, the identity that `hash` and
 * `MultiSet.consolidate` use: `NaN` equals `NaN`, `-0` equals `0`, and values
 * of different types differ. Join, reduce, orderBy, and top-K store their
 * state in an `Index`, so this law carries every operator that keys rows by
 * source key.
 *
 * Why an example can miss the failure: the Index stores an array value whose
 * first element is a string, number, or bigint under that element, the
 * prefix, and compares prefixes before hashing. Integer and string prefixes
 * behave, so a prefix comparison that disagrees with the `Map` holding the
 * prefixes shows only for `NaN`, which a `Map` treats as one key and `===`
 * does not.
 *
 * With `prefixIdentity`, the producer promises that a value's prefix
 * determines it, so values under one key with the same prefix are one value
 * whatever their payloads. Unprefixed values keep their structural identity;
 * merging them would join values that differ. Each history runs in both
 * modes, with and without presence tracking. When tracking is enabled,
 * `getConsolidatedMultiplicity(key)` returns the sum of all value weights for
 * that key. `getPresenceKeys()` contains exactly the keys with nonzero sums.
 * Its key order is unspecified. A key can still hold opposite nonzero value
 * weights when its total is zero, so `has(key)` and presence differ. With
 * tracking disabled, both presence reads reject with the established
 * `does not track presence` error (indexes.test.ts).
 *
 * Model: `expectedIndex` sums multiplicities in plain `Map`s under a string
 * identity built from each value's type and printed value, or from its
 * prefix alone under `prefixIdentity`. It does not call the Index, `hash`, or
 * the prefix helper. Summing each independently modeled value multiset
 * derives consolidated multiplicity; filtering those sums derives presence.
 * Neither observation uses production's cached presence map.
 *
 * History grammar: up to seventeen additions to two keys. Values are prefixed
 * arrays `[prefix, payload]` with prefixes `NaN`, `0`, `-0`, `1`, `'1'`,
 * `1n`, and `'a'`, or unprefixed numbers and strings. Multiplicities are
 * -2, -1, 1, or 2, plus neutral zero-support inputs, so values appear, grow, cancel, and reappear, and one key
 * can hold several values under one prefix, several prefixes, or prefixed and
 * unprefixed values together.
 *
 * Production driver: a fresh `Index` receives each addition through
 * `addValue`.
 *
 * Refinement check: after each addition, `get` and `has` for both keys equal
 * the model. Enumerating `keys()` must find exactly the modeled keys; guarded
 * `get` calls through that traversal must return each key's direct `get` rows,
 * in their order. The former iterator wrappers were retired from production.
 * Under
 * `prefixIdentity` a merged value keeps one of its instances, so `get` is
 * compared through the same prefix identity. Both presence reads are checked
 * at that same cut, including their rejection when tracking is disabled.
 *
 * Calibration: comparing prefixes with `===` kept a cancelled `NaN`-prefixed
 * value, or threw `Mismatching prefixes`, and fails the fixed histories and
 * both campaigns.
 *
 * A separate invariant property in this owner mutates a retained numeric
 * prefix after two rows establish distinct prefix buckets. The existing
 * contradictory-prefix guard and AGENTS.md fail-fast rule require rejection
 * before admitting the new tuple. This fault law observes neither rollback
 * nor consolidated mass or later Index usability.
 *
 * Known omissions: `Index` joins, compaction, and structural
 * payloads other than numbers and strings are outside this owner; the join
 * operator tests and the incrementalization law own the operators.
 */
import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
import { Index } from '../src/indexes.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import {
  historyArbitrary,
  withCancelledMultiplicityPrefix,
  withZeroSupportPrefix,
} from './index-refinement-grammar-oracle.js'
import type { Observation, Verdict } from '../../db/tests/oracle-property.js'
import type {
  Addition,
  Prefix,
  Value,
} from './index-refinement-grammar-oracle.js'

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

type Mode = `structural` | `prefixIdentity`

function identity(value: Value, mode: Mode = `structural`): string {
  if (!Array.isArray(value)) return scalarIdentity(value)
  return mode === `prefixIdentity`
    ? `[${scalarIdentity(value[0])}]`
    : `[${scalarIdentity(value[0])},${scalarIdentity(value[1])}]`
}

function expectedIndex(
  additions: ReadonlyArray<Addition>,
  mode: Mode,
): Map<string, Map<string, number>> {
  const keys = new Map<string, Map<string, number>>()
  for (const { key, value, multiplicity } of additions) {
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

function observedMultiplicities(
  index: Index<string, Value>,
  key: string,
  mode: Mode,
): Map<string, number> {
  const values = new Map<string, number>()
  for (const [value, multiplicity] of index.get(key)) {
    const id = identity(value, mode)
    values.set(id, (values.get(id) ?? 0) + multiplicity)
  }
  return values
}

type PresenceRead<T> =
  { value: T; error?: never } | { error: string; value?: never }

function readPresence<T>(read: () => T): PresenceRead<T> {
  try {
    return { value: read() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

// This is a mathematical projection of the value multiset, not another
// incrementally maintained cache. Opposite weights can sum to zero while the
// value multiset, and therefore Index.has, remains nonempty.
function totalMultiplicity(values: Map<string, number> | undefined): number {
  return [...(values?.values() ?? [])].reduce((sum, weight) => sum + weight, 0)
}

type IndexSnapshot = {
  error?: string
  values: Map<string, number>
  has: boolean
  get: Array<[Value, number]>
  keys: Array<string>
  traversal: Array<[Value, number]>
  consolidatedMultiplicity: PresenceRead<number>
  presenceKeys: PresenceRead<Array<string>>
}

function indexExpectations(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
) {
  const snapshots = new Map<
    string,
    {
      values: Map<string, number>
      has: boolean
      keys: Array<string>
      consolidatedMultiplicity: PresenceRead<number>
      presenceKeys: PresenceRead<Array<string>>
    }
  >()
  const reached = new Set<string>()
  for (const mode of modes)
    for (const trackPresence of [true, false])
      for (const step of additions.keys()) {
        const model = expectedIndex(additions.slice(0, step + 1), mode)
        const addition = additions[step]!
        const before = expectedIndex(additions.slice(0, step), mode)
        if (addition.multiplicity === 0)
          reached.add(
            before.has(addition.key)
              ? `zero support on present key`
              : `zero support on absent key`,
          )
        if (
          totalMultiplicity(before.get(addition.key)) !== 0 &&
          totalMultiplicity(model.get(addition.key)) === 0
        ) {
          reached.add(`cancelled consolidated multiplicity`)
          if (model.has(addition.key))
            reached.add(`zero consolidated multiplicity with retained values`)
        }
        const presenceKeys = [...model]
          .filter(([, values]) => totalMultiplicity(values) !== 0)
          .map(([key]) => key)
          .sort()
        for (const key of [`k1`, `k2`])
          snapshots.set(
            `${mode} presence=${trackPresence}: after addition ${step} for ${key}`,
            {
              values: model.get(key) ?? new Map(),
              has: model.has(key),
              keys: [...model.keys()].sort(),
              consolidatedMultiplicity: trackPresence
                ? { value: totalMultiplicity(model.get(key)) }
                : { error: `does not track presence` },
              presenceKeys: trackPresence
                ? { value: presenceKeys }
                : { error: `does not track presence` },
            },
          )
      }
  return { snapshots, reached }
}

// Copy every public observation at its original per-addition cut, so later
// index changes cannot rewrite a prior get/traversal result.
function driveIndex(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  for (const mode of modes)
    for (const trackPresence of [true, false]) {
      let checkpoint = `${mode} presence=${trackPresence}: construction`
      try {
        const index = new Index<string, Value>({
          prefixIdentity: mode === `prefixIdentity`,
          trackPresence,
        })
        for (const [step, addition] of additions.entries()) {
          checkpoint = `${mode} presence=${trackPresence}: after addition ${step} for k1`
          const beforeHas = index.has(addition.key)
          const beforeMultiplicity = trackPresence
            ? readPresence(() =>
                index.getConsolidatedMultiplicity(addition.key),
              ).value
            : undefined
          index.addValue(addition.key, [addition.value, addition.multiplicity])
          if (addition.multiplicity === 0)
            observe(
              `reach`,
              beforeHas
                ? `zero support on present key`
                : `zero support on absent key`,
            )
          const keys = [...index.keys()]
          for (const key of [`k1`, `k2`]) {
            checkpoint = `${mode} presence=${trackPresence}: after addition ${step} for ${key}`
            const consolidatedMultiplicity = readPresence(() =>
              index.getConsolidatedMultiplicity(key),
            )
            const presenceKeys = readPresence(() =>
              [...index.getPresenceKeys()].sort(),
            )
            if (
              trackPresence &&
              key === addition.key &&
              consolidatedMultiplicity.value === 0 &&
              beforeMultiplicity !== undefined &&
              beforeMultiplicity !== 0
            ) {
              observe(`reach`, `cancelled consolidated multiplicity`)
              if (index.has(key))
                observe(
                  `reach`,
                  `zero consolidated multiplicity with retained values`,
                )
            }
            observe(checkpoint, {
              consolidatedMultiplicity,
              presenceKeys,
              values: observedMultiplicities(index, key, mode),
              has: index.has(key),
              get: structuredClone(index.get(key)),
              keys: [...keys].sort(),
              traversal: structuredClone(
                keys
                  .filter((candidate) => candidate === key)
                  .flatMap((candidate) =>
                    index.has(candidate) ? index.get(candidate) : [],
                  ),
              ),
            })
          }
        }
      } catch (error) {
        // Every generated addition is legal. An exception is a failed required
        // observation, not a successful run with a shorter trace.
        observe(checkpoint, { error: String(error) })
        return
      }
    }
}

function checkIndex(
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof indexExpectations>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as IndexSnapshot
    const completion = differs(
      checkpoint,
      `legal Index operation completed`,
      actual.error,
      undefined,
    )
    if (completion) return completion
    const model = expected.snapshots.get(checkpoint)!
    const mismatch =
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
      )
    if (mismatch) return mismatch
    for (const field of [`consolidatedMultiplicity`, `presenceKeys`] as const) {
      const actualRead = actual[field]
      const expectedRead = model[field]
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
  // This history-only prediction also checks constructed outputs drawn during
  // generated campaigns. A builder label alone cannot establish its states.
  const reached = new Set(
    trace
      .filter((entry) => entry.checkpoint === `reach`)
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

// The refinement law is declared with its model, the multiset of values per
// key, and its grammar, the generated addition histories.
// What this oracle owns: the gap report judges these entries, and their
// reference trees within the package, by this file's tests.

// ---------------------------------------------------------------------------
// Campaigns. The fixed and random campaigns run the same property, grammar,
// check, and budget. A seed alone reseeds the random campaign. A path replay
// of INDEX_REFINEMENT_PROPERTY runs its recorded history, and every other
// test in this file stands aside.

describe(`Index refinement oracle`, () => {
  // Preserve both storage modes and every get/has/traversal cut. The model
  // recomputes each prefix without reading the production Index.
  oracleProperty({
    id: `ivm.index-refinement`,
    law: {
      statement: `After each addition Index values, key existence, consolidated multiplicities and nonzero presence keys refine the independent weighted multiset; key traversal agrees with direct get in order, and disabled presence reads reject.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `Up to seventeen signed additions including neutral zero support over two keys in the original primitive/prefixed domain; joins, compaction and richer structural payloads remain outside this owner.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.keys`,
      `src/indexes.ts#Index.getConsolidatedMultiplicity`,
      `src/indexes.ts#Index.getPresenceKeys`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 300,
      fixedSeeds: [20260930],
      states: [
        `zero support on absent key`,
        `zero support on present key`,
        `cancelled consolidated multiplicity`,
        `zero consolidated multiplicity with retained values`,
      ],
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
    model: (additions) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: (additions, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
    calibrations: [
      {
        name: `rejects an omitted key during enumeration`,
        law: `Index key enumeration`,
        history: {
          constructed: `opposite value weights cancel their key's multiplicity`,
        },
        corrupt: (trace, history) =>
          trace.map((entry) => {
            if (!entry.checkpoint.includes(`after addition 1 for k1`))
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
              if (
                !entry.checkpoint.includes(
                  `presence=true: after addition 1 for k1`,
                )
              )
                return entry
              const snapshot = entry.value as IndexSnapshot
              return {
                ...entry,
                value: {
                  ...snapshot,
                  [field]: {
                    value:
                      field === `presenceKeys`
                        ? [
                            ...(snapshot.presenceKeys.value ?? []),
                            history[0]!.key,
                          ]
                        : (snapshot.consolidatedMultiplicity.value ?? 0) + 1,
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

  // The fixed regressions run through the same production driver, model, and
  // comparison as the generated campaign, with no hand-written expected
  // answer. Their enumerated property preserves the original regression
  // execution scope.
  oracleProperty({
    id: `ivm.index-refinement-fixed`,
    law: {
      statement: `After each addition Index values, key existence, consolidated multiplicities and nonzero presence keys refine the independent weighted multiset; key traversal agrees with direct get in order, and disabled presence reads reject.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `The named NaN-prefix cancellation and merge regressions only.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.keys`,
      `src/indexes.ts#Index.getConsolidatedMultiplicity`,
      `src/indexes.ts#Index.getPresenceKeys`,
    ],
    histories: fixedHistories,
    label: ({ name }) => `matches the multiset model when ${name}`,
    model: ({ additions }) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: ({ additions }, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe),
    check: (_history, trace, expected) => checkIndex(trace, expected),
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
