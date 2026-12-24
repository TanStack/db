/**
 * This shared oracle owns the promise that a whole-field replacement on a
 * draft survives the next member edit, checked on the draft, its backedge and
 * the changes that `createChangeProxy` and `withChangeTracking` return. Each
 * caller passes its `owns` list; the callers name `src/proxy.ts`.
 *
 * ```ts
 * withChangeTracking(row, (d) => { d.blocks = [2]; d.self.blocks[0] }) // → 2: the backedge sees the new field
 * withChangeTracking(row, (d) => { d.blocks = [2]; d.item.x++ })       // → the same edit through every alias, as on a native graph
 *                                                                      // → row is unchanged, and stays so after a later edit of the returned changes
 * ```
 *
 * A whole-field replacement must survive the first nested access. In
 * particular, an existing backedge must see the new field, and every
 * alias must see a write without changing the stored row.
 *
 *     draft.blocks = [2]
 *     draft.self.blocks[0] // → 2
 *     draft.item.x++       // → the same edit through every container
 *
 * The detachment, iteration and native-method owners supply the access
 * paths. We compare with the same operations on a fresh native graph.
 * Only a scalar is read before the replacement so that the observation
 * itself cannot force a nested read. The caller discards the result after
 * the edit. The Collection confirmation path has its own iteration witness.
 */
import fc from 'fast-check'
import { createChangeProxy, withChangeTracking } from '../src/proxy'
import { asProductionError } from './oracle-error-observation'
import { differs, oracleProperty, pass } from './oracle-config'

type Item = { x: number }
type Row = {
  tick: number
  blocks: Array<number>
  item: Item
  spare: Item
  alias: Item
  list: Array<Item>
  map: Map<number, Item>
  set: Set<Item>
  self: Row
  lookup?: Map<number, Item>
}

// One shared member distinguishes a private graph from independent copies
// per field. The backedge distinguishes the live root from a stale snapshot.
function makeRow(tick: number): Row {
  const item = { x: tick }
  const row = {
    tick,
    blocks: [tick],
    item,
    alias: item,
    spare: { x: tick - 1 },
    list: [item, { x: tick + 3 }],
    map: new Map([[1, item]]),
    set: new Set([item]),
  } as Row
  row.self = row
  return row
}

function values(row: Omit<Row, `self`>) {
  return [
    row.tick,
    ...row.blocks,
    row.item.x,
    row.spare.x,
    row.alias.x,
    row.list.map((item) => item.x),
    row.map.get(1)!.x,
    Array.from(row.set, (v) => v.x),
    row.lookup && Array.from(row.lookup, ([key, item]) => [key, item.x]),
  ]
}

// An equal value per field can still lose sharing after the next edit.
function patchValues(row: Row) {
  return {
    values: values(row),
    aliases: [
      row.item === row.alias,
      row.item === row.list[0],
      row.item === row.map.get(1),
      row.set.has(row.item),
    ],
  }
}

export function registerReplacement(options: {
  id: string
  owns: Array<string>
  edits: Record<string, (draft: Row, original: Row) => void>
}) {
  const states = Object.keys(options.edits)
  type History = { tick: number; path: string }
  // Every path edits the member once. The native graph supplies both
  // the expected draft and the row reconstructed from the change set.
  function run(
    { tick, path }: History,
    original: Row,
    row: Row,
    // Stored references in a replacement denote the corresponding member
    // of the model's private graph. The input stays separate in both runs.
    source: Row,
    patchOf: () => Partial<Row>,
  ) {
    const before = [row.tick, ...values(original)]
    row.blocks = [tick + 1]
    options.edits[path]!(row, source)
    const changes = patchOf()
    // Capture the patch before a trailing read can repair a stale slot.
    const rebuilt = { ...original, ...changes }
    const patch = patchValues(rebuilt)
    const patchedBackedge = path === `cycle` && values(rebuilt.self)
    const after = values(row)
    // A Map entry is not a property. Iterating a replacement that refers
    // to a stored value must leave the Map's own keys alone.
    const lookup = row.lookup && {
      members: Array.from(row.lookup.values(), (item) => item.x),
      keys: Reflect.ownKeys(row.lookup),
    }
    const backedge = values(row.self)
    const stored = values(original)
    // Even a direct caller may mutate a returned member after discarding
    // the draft. None of the original paths may point into that patch.
    changes.item!.x++
    return {
      before,
      after,
      backedge,
      lookup,
      patch,
      patchedBackedge,
      stored,
      discarded: values(original),
    }
  }
  oracleProperty({
    id: options.id,
    owns: options.owns,
    work: { ratio: 1 },
    law: {
      statement: `For every replacement followed by a member edit, the draft, its backedge and the applied changes agree with native writes. The original survives discard.`,
      authority: `The alias, cycle, native method and input isolation laws in proxy-oracle.test.ts and proxy-detachment-contract-oracle.test.ts.`,
      limits: `One plain root with a self reference and one member shared across fields, a list, a Map and a Set. No mutation of Map keys.`,
    },
    histories: {
      arbitrary: fc.record({
        tick: fc.integer(),
        path: fc.constantFrom(...states),
      }),
      states,
      constructed: states.map((path) => ({
        name: path,
        enters: [path],
        build: (base: History) => ({ ...base, path }),
      })),
      fixed: states.map((path) => ({ name: path, history: { tick: 0, path } })),
      fixedSeeds: [2491],
      runs: 100,
    },
    model: (plan) => {
      const row = makeRow(plan.tick)
      const observed = run(plan, makeRow(plan.tick), row, row, () => row)
      return { ...observed, detached: observed.patch }
    },
    driver: (plan, observe) => {
      try {
        const original = makeRow(plan.tick)
        const { proxy, getChanges } = createChangeProxy(original)
        const observed = run(plan, original, proxy, original, getChanges)
        const stored = makeRow(plan.tick)
        const detached = withChangeTracking(stored, (draft) => {
          draft.blocks = [plan.tick + 1]
          options.edits[plan.path]!(draft, stored)
        })
        observe(`reach`, plan.path)
        observe(`discard`, {
          ...observed,
          detached: patchValues({ ...stored, ...detached }),
        })
      } catch (error) {
        observe(`discard`, asProductionError(error))
      }
    },
    check: (_, trace, expected) =>
      differs(`discard`, `replacement`, trace.at(-1)?.value, expected) ?? pass,
    calibrations: [
      {
        name: `stale backedge`,
        law: `replacement`,
        history: { constructed: states[0]! },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `discard`
              ? {
                  ...entry,
                  value: { ...(entry.value as object), backedge: [] },
                }
              : entry,
          ),
      },
    ],
  })
}
