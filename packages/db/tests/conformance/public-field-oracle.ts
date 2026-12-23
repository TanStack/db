/**
 * This oracle owns a binding's promise that selected source fields reach the
 * user as data: in its data rows and keyed `state` rows, at the first row and
 * after each full source write, and unchanged once published. Each
 * framework's conformance oracle file registers it and owns the hook that
 * driver mounts.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ row }).select(({ row }) => ({ id: row.id, toString: { ...row.payload } })))
 *   .data[0].toString                       // → the payload's own fields, __proto__, constructor and symbol keys too
 * select(({ row }) => ({ ...row, toString: { value: row.version } }))
 *                                           // → toString holds only { value }; the spread field is replaced
 * select(({ row }) => ({ ...row, [`wrapper.toString.value`]: row.version }))
 *                                           // → only that path changes; its siblings stay
 * source.update(row)                        // → the borrowed source row is unchanged by any projection
 * source.update(row)                        // → a row published earlier stays as published (live data rows follow the current row)
 * ```
 *
 * Enumerable own source fields survive selection as data. Authority:
 * live-queries.md, "Include all user fields", and live/ARCHITECTURE.md's
 * public-boundary preservation. Accepted destinations such as `toString` name
 * ordinary output fields. Unsafe authored alias paths keep their restrictions.
 *
 * This is the public-field family of includes-context-transport-oracle.test.ts,
 * shared with real framework receivers. Scalar stages independently construct
 * source and selected rows. The grammar crosses source keys, root/nested
 * selection, and accepted nested destinations. It bounds values to strings and
 * own undefined, and does not judge arbitrary descriptors or notification-only
 * changes. A version field makes every stage a distinct source update.
 *
 * Two rules hold for every history below, by maintainer decision (Kyle
 * Mathews, 2026-12-18). First, a row that the framework already handed to the
 * user must stay unchanged after later source writes: each stage retains the
 * rows it selected and every later stage rechecks them against what they were
 * when published. A binding that publishes live rows (Solid's stable store
 * rows, accepted design S2 of 2026-10-30) is judged by the live form of this
 * rule instead: each row it handed out follows the current selected row while
 * its query stays mounted. Second, the oracle explores the input space as far as it
 * can: overlap operations also run in chains, where a later stage applies a
 * different operation or destination to the same source row than an earlier
 * stage did, and the earlier stage's query either is retired first or stays
 * mounted beside the later one, so that queries borrowing one source row run
 * together.
 *
 * A binding shows the selected rows by two public paths: its data rows
 * (`current().data`) and its keyed `state` map. Both are judged at every cut,
 * at the same destinations, and the rows published at earlier cuts are
 * rechecked on both. Keyed `state` rows are snapshot rows for every binding,
 * Solid's too (it publishes a new state row for each change, D6 of
 * docs/contributing/oracle-reviews/2026-12-18-conformance-suite-retirement.md),
 * so the live form of the rule applies to data rows only. A binding whose
 * `state` rows alone lose a field is rejected by its own comparison.
 *
 * Each history's failures name their comparisons in the violation's
 * difference, so a calibration can require the comparison that must reject it.
 * A checkpoint counts as reached only when a comparison ran on at least one
 * row.
 */
import { expect } from 'vitest'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter'
import { oracleProperty } from '../oracle-property'
import { expectRowSnapshot, withResultRows } from './row-snapshot-oracle'
import { ScenarioLifetime } from './scenario-lifetime'
import type {
  LiveQueryDriver,
  LiveQueryHandle,
  QueryBuild,
  SourceHandle,
} from './contract'

export const publicFieldSymbol = Symbol(`user field`)
export const publicFieldGrammar = {
  keys: [
    `__proto__`,
    `constructor`,
    `prototype`,
    `toString`,
    `ordinary`,
    publicFieldSymbol,
  ] as const,
  locations: [`root`, `nested`] as const,
  selections: [`spread`, `whole-row`, `functional`, `implicit`] as const,
  destinations: [`payload`, `toString`, `wrapper.toString`] as const,
}
export type PublicFieldCell = {
  family: `public-field`
  key: (typeof publicFieldGrammar.keys)[number]
  location: (typeof publicFieldGrammar.locations)[number]
  selection: (typeof publicFieldGrammar.selections)[number]
  destination: (typeof publicFieldGrammar.destinations)[number]
}
// Destination variation matters only when a nested spread creates that output
// container. The other formulations are neighboring direct-reference controls.
export const publicFieldCells = publicFieldGrammar.keys.flatMap((key) =>
  publicFieldGrammar.locations.flatMap((location) =>
    publicFieldGrammar.selections.flatMap((selection) =>
      (location === `nested` && selection === `spread`
        ? publicFieldGrammar.destinations
        : ([`payload`] as const)
      ).map((destination): PublicFieldCell => ({
        family: `public-field`,
        key,
        location,
        selection,
        destination,
      })),
    ),
  ),
)
export type PublicFieldRow = {
  id: number
  parentGroup: number
  version: number
  payload: Record<PropertyKey, string | undefined>
}
// Stage 0 is the first row; stages 1 to 4 are four full source writes.
export const fieldStages = [0, 1, 2, 3, 4] as const
// Stage 0/3 omits the key; stage 2 owns undefined. Those are different facts.
function fields(cell: PublicFieldCell, version: number) {
  return version === 0 || version === 3
    ? {}
    : { [cell.key]: version === 2 ? undefined : `ordinary data ${version}` }
}
export function expectedPublicField(
  cell: PublicFieldCell,
  version: number,
): PublicFieldRow {
  return {
    id: 10,
    parentGroup: 1,
    version,
    payload: cell.location === `nested` ? fields(cell, version) : {},
    ...(cell.location === `root` ? fields(cell, version) : {}),
  }
}
// The expected output uses explicit shapes, independently of the compiler's
// dotted-path walker or the production builder's computed property name.
export function expectedSelectedPublicField(
  cell: PublicFieldCell,
  version: number,
) {
  // The `payload` destination is not a destination history of this oracle
  // (see publicFieldDestinationCells). Core's includes oracle selects it, so
  // this branch serves that caller.
  if (cell.destination === `payload`) return expectedPublicField(cell, version)
  const base = { id: 10, parentGroup: 1, version }
  return cell.destination === `toString`
    ? { ...base, ...Object.fromEntries([[`toString`, fields(cell, version)]]) }
    : {
        ...base,
        wrapper: {
          ...Object.fromEntries([[`toString`, fields(cell, version)]]),
        },
      }
}

/**
 * Frameworks supply actual mount/flush/source operations from their own realm.
 * Only the new nested-destination cells need an additional receiving path here;
 * the snapshot owner already covers ordinary source-field preservation. After
 * each full source write, compare the complete selected row at the native host
 * cut. A mismatch at one stage must not suppress the later stages.
 *
 * Judged at every stage, each as its own comparison: the source rows the
 * binding borrowed (current and every earlier stage's, so a binding cannot
 * write through into them), the selected row, the same selected row in the
 * keyed `state` map under the source key, and every earlier stage's selected
 * row, which the binding already published (maintainer decision, Kyle
 * Mathews, 2026-12-18). A published row keeps what it showed when published;
 * a binding that publishes live rows (Solid's stable store rows) instead
 * keeps each published data row following the current selected row. Every
 * keyed `state` row that an earlier stage published keeps what it showed, for
 * every binding. A stage counts as reached only when the selected row was
 * there to compare. The first
 * source row is a premise instead: it is
 * checked before the query mounts, where no binding has touched it, and a
 * mismatch there is a driver error, not a violation.
 */
export const publicFieldDestinationCells = publicFieldCells.filter(
  (cell) => cell.destination !== `payload`,
)
async function runPublicFieldDestinationHistory(
  driver: LiveQueryDriver,
  input: `callback` | `config`,
  cell: PublicFieldCell,
): Promise<ReadonlyArray<string>> {
  // Each history enters its input, its destination and every stage.
  const declared = [input, cell.destination, ...fieldStages.map(String)]
  const entered = new Set<string>()
  const enter = (state: string) => {
    if (!declared.includes(state))
      throw new Error(`Undeclared public-field checkpoint: ${state}`)
    entered.add(state)
  }
  const failures: Array<Error> = []
  const resources = new ScenarioLifetime()
  await resources.run(async () => {
    const sourceRow = (version: number) => ({
      ...expectedPublicField(cell, version),
      id: `a`,
    })
    const selectedRow = (version: number) => ({
      ...expectedSelectedPublicField(cell, version),
      id: `a`,
    })
    const source = driver.makeSource([sourceRow(0)], undefined, {
      rowUpdateMode: `full`,
    })
    let handle: LiveQueryHandle | undefined
    try {
      // Premise: the Collection admitted what the oracle wrote. No binding is
      // mounted yet, so a mismatch here cannot be a binding's fault.
      await source.collection.preload()
      expectRowSnapshot(
        source.collection.get(`a`),
        sourceRow(0),
        `source admitted fields before mount`,
      )
      const build: QueryBuild = (q) =>
        q
          .from({ row: source.collection })
          .select(({ row }: { row: PublicFieldRow }) => ({
            id: row.id,
            parentGroup: row.parentGroup,
            version: row.version,
            ...(cell.destination === `wrapper.toString`
              ? { wrapper: { toString: { ...row.payload } } }
              : { [cell.destination]: { ...row.payload } }),
          }))
      handle =
        input === `config` ? driver.mountConfig(build) : driver.mount(build)
      enter(input)
      enter(cell.destination)
      // What each stage borrowed and published, kept for every later stage.
      const borrowed: Array<{ version: number; row: unknown }> = []
      const published: Array<{ version: number; row: unknown }> = []
      const publishedState: Array<{ version: number; row: unknown }> = []
      for (const version of fieldStages) {
        if (version > 0)
          await handle.apply(() => source.update(sourceRow(version)))
        await handle.flush()
        const judge = (label: string, compare: () => void) => {
          try {
            oracleAssertion(label, compare)
          } catch (cause) {
            failures.push(
              new Error(
                `${input}/${String(cell.key)}/${cell.destination}/stage ${version}/${label}`,
                { cause },
              ),
            )
          }
        }
        // One read gives the data rows and the keyed `state` rows: the two
        // public paths to the same selected rows.
        let rows: ReadonlyArray<unknown> = []
        let state: ReadonlyMap<unknown, unknown> | undefined
        try {
          const result = handle.current()
          rows = result.data as ReadonlyArray<unknown>
          state = result.state
        } catch (cause) {
          failures.push(
            new Error(
              `${input}/${String(cell.key)}/${cell.destination}/stage ${version}/read`,
              { cause },
            ),
          )
        }
        // A stage counts as reached only when a selected row was there to
        // compare. A missing row is a violation of the comparison below, and
        // the failures are thrown before the reach is checked.
        if (rows.length > 0) enter(String(version))
        borrowed.push({ version, row: source.collection.get(`a`) })
        if (rows.length === 1) published.push({ version, row: rows[0] })
        if (state?.size === 1)
          publishedState.push({ version, row: [...state.values()][0] })
        judge(`borrowed source rows`, () => {
          for (const prior of borrowed)
            expectRowSnapshot(
              prior.row,
              sourceRow(prior.version),
              `source admitted fields of stage ${prior.version}`,
            )
        })
        judge(`framework selected fields`, () => {
          expect(rows, `complete framework result`).toHaveLength(1)
          expectRowSnapshot(
            rows[0],
            selectedRow(version),
            `framework selected fields`,
          )
        })
        // The keyed map holds the same selected row under the source key.
        judge(`framework keyed state rows`, () => {
          expect(state, `keyed state`).toBeDefined()
          expect(
            [...state!.keys()].map(String),
            `complete keyed state keys`,
          ).toEqual([`a`])
          expectRowSnapshot(
            state!.get(`a`),
            selectedRow(version),
            `framework keyed state row`,
          )
        })
        judge(`published rows`, () => {
          for (const prior of published)
            expectRowSnapshot(
              prior.row,
              selectedRow(driver.publishesLiveRows ? version : prior.version),
              driver.publishesLiveRows
                ? `live published row of stage ${prior.version} follows stage ${version}`
                : `published row of stage ${prior.version}`,
            )
        })
        // Keyed state rows are snapshot rows for every binding, Solid's too
        // (it publishes a new state row for each change; D6 of
        // docs/contributing/oracle-reviews/2026-12-18-conformance-suite-retirement.md).
        judge(`published keyed state rows`, () => {
          for (const prior of publishedState)
            expectRowSnapshot(
              prior.row,
              selectedRow(prior.version),
              `published keyed state row of stage ${prior.version}`,
            )
        })
      }
    } finally {
      resources.defer(() => handle?.unmount())
      resources.defer(() => handle?.collection()?.cleanup())
      resources.defer(() => source.collection.cleanup())
    }
  })
  if (failures.length)
    throw new AggregateError(
      failures,
      `Selected source fields were lost: ${failures.map((failure) => failure.message).join(`; `)}`,
    )
  expect([...entered].sort()).toEqual([...declared].sort())
  return declared
}

/**
 * A nested object literal replaces the field supplied by an earlier spread.
 * A dotted alias instead changes its named path and preserves its siblings.
 * Neither projection may write through a borrowed source object. Authority:
 * live-queries.md's Select contract and ARCHITECTURE.md's pure composition law.
 * Writable nonconfigurable input data is still readable source data; output
 * fields need not inherit that descriptor. Descriptor identity is not judged.
 *
 * This finite overlap grammar adds one rule missing from the field-name matrix:
 * a destination already contains a source reference. Three paths distinguish a
 * normal field, an inherited-name shadow, and a deeper borrowed parent. Four
 * operations distinguish nested replacement from dotted writes, with a fresh
 * destination as a control. Core also runs a real functional formulation.
 * Source destinations share
 * one target, so a write through one path cannot hide in another selected path.
 * Array neighbors shorten a borrowed ordinary or subclass array to lengths
 * zero, one, and two. The intrinsic nonconfigurable length is writable; changing
 * an owned copy must preserve the source array and the subclass's methods.
 * Unsafe authored path segments remain outside this legal grammar.
 */
export const publicFieldOverlapGrammar = {
  destinations: [`payload`, `toString`, `wrapper.toString`] as const,
  operations: [
    `nested-spread`,
    `nested-field`,
    `dotted-field`,
    `fresh-nested`,
  ] as const,
  descriptors: [`configurable`, `nonconfigurable`] as const,
  arrayOperations: [`dotted-array-length`, `dotted-subclass-length`] as const,
}
export type PublicFieldOverlapCell = {
  family: `public-field-overlap`
  destination: (typeof publicFieldOverlapGrammar.destinations)[number]
  operation:
    | (typeof publicFieldOverlapGrammar.operations)[number]
    | (typeof publicFieldOverlapGrammar.arrayOperations)[number]
    | `functional`
  descriptor:
    (typeof publicFieldOverlapGrammar.descriptors)[number] | `intrinsic`
}
export const publicFieldOverlapCells = [
  ...publicFieldOverlapGrammar.destinations.flatMap((destination) =>
    publicFieldOverlapGrammar.operations.flatMap((operation) =>
      publicFieldOverlapGrammar.descriptors.map(
        (descriptor): PublicFieldOverlapCell => ({
          family: `public-field-overlap`,
          destination,
          operation,
          descriptor,
        }),
      ),
    ),
  ),
  ...publicFieldOverlapGrammar.destinations.flatMap((destination) =>
    publicFieldOverlapGrammar.arrayOperations.map(
      (operation): PublicFieldOverlapCell => ({
        family: `public-field-overlap`,
        destination,
        operation,
        descriptor: `intrinsic`,
      }),
    ),
  ),
]
// A functional callback is a legal Core formulation. Unkeyed React/Preact
// bindings intentionally reject it under contract.ts's query-identity law, so
// their callback/config receiving drivers use the legal fresh-expression control.
export const publicFieldOverlapFunctionalCells = publicFieldOverlapCells
  .filter((cell) => cell.operation === `nested-spread`)
  .map((cell): PublicFieldOverlapCell => ({ ...cell, operation: `functional` }))
// Stage 0 is the first row; stages 1 and 2 are two full source writes.
export const overlapStages = [0, 1, 2] as const

/**
 * Chained operations. Every cell above applies one operation at one
 * destination at all three stages. A chain applies a different operation or
 * destination at each stage to the same source row `a`: stage k writes the
 * source row that its own cell describes, then mounts a new query that applies
 * that cell's operation. In a retiring chain the earlier stage's query is
 * unmounted first. What stays behind is the borrowed source row and the rows
 * that query published, so a later operation that writes through a shared
 * target can damage both. Kept chains (below) leave the earlier queries mounted.
 *
 * Choice of grammar. All sequences of three cells from the thirty overlap
 * cells would be 27 000 histories. A chain needs only the interaction of two
 * operations, so the grammar takes eight vertices that matter and, for each
 * unordered pair of them, the chain `u, v, u`. It crosses each ordered pair
 * once as a transition from stage 0 to 1 and once from stage 1 to 2, and the
 * return to `u` shows that nothing of `v` stays behind. The vertices are the
 * two kinds of operation that can reach a borrowed container, a dotted write
 * (`dotted-field`) and a nested replacement (`nested-spread`), at each of
 * the three destinations, and the two array length operations, one at an
 * inherited-name destination each. Together they change the source row's
 * target between an object and an array. Their source descriptor is the
 * configurable one: the nonconfigurable descriptor varies only the premise of
 * a single stage and stays in the single-operation cells.
 */
const publicFieldChainVertex = (
  destination: PublicFieldOverlapCell[`destination`],
  operation: PublicFieldOverlapCell[`operation`],
): PublicFieldOverlapCell =>
  publicFieldOverlapCells.find(
    (cell) =>
      cell.destination === destination &&
      cell.operation === operation &&
      cell.descriptor !== `nonconfigurable`,
  )!
export const publicFieldChainVertices: ReadonlyArray<PublicFieldOverlapCell> = [
  ...publicFieldOverlapGrammar.destinations.flatMap((destination) =>
    [`dotted-field`, `nested-spread`].map((operation) =>
      publicFieldChainVertex(
        destination,
        operation as PublicFieldOverlapCell[`operation`],
      ),
    ),
  ),
  publicFieldChainVertex(`toString`, `dotted-array-length`),
  publicFieldChainVertex(`wrapper.toString`, `dotted-subclass-length`),
]
export type PublicFieldOverlapChain = readonly [
  PublicFieldOverlapCell,
  PublicFieldOverlapCell,
  PublicFieldOverlapCell,
]
export const publicFieldOverlapChains: ReadonlyArray<PublicFieldOverlapChain> =
  publicFieldChainVertices.flatMap((first, index) =>
    publicFieldChainVertices
      .slice(index + 1)
      .map((second): PublicFieldOverlapChain => [first, second, first]),
  )
/**
 * Kept chains. The chains above retire each stage's query before the next one
 * mounts, so two queries that borrow the same source row are never mounted at
 * once. A kept chain runs the same sequences `u, v, u` and leaves every query
 * mounted. Each stage writes the source row of its own cell, every mounted
 * query receives that write, and each is judged against its own cell applied
 * to that row. The rows that the earlier queries published are rechecked at
 * every later stage, so a later query that damages what an earlier one
 * borrowed or published is seen.
 *
 * A mounted query keeps running over rows written for the next cell, so the
 * grammar crosses only the vertices whose source rows hold one kind of
 * target: the six vertices of object targets (a dotted write and a nested
 * replacement at each destination) form 15 pairs, and the two array length
 * vertices form 1 pair, sixteen kept chains. A query with an object target
 * operation over a source whose target is an array, or the other way round
 * (`payload.value` written into an array, a `length` written into an object),
 * has no stated result, so those pairs stay in the retiring chains, where each
 * query runs only over rows written for its own cell.
 */
export const publicFieldKeptChains: ReadonlyArray<PublicFieldOverlapChain> =
  publicFieldOverlapChains.filter(
    ([first, second]) =>
      isArrayLengthOverlap(first) === isArrayLengthOverlap(second),
  )
type OverlapTarget = { value: string | number | undefined; sourceOnly: string }
class OverlapValues extends Array<number> {
  total(): number {
    return this.reduce((sum, value) => sum + value, 0)
  }
}
function isArrayLengthOverlap(cell: PublicFieldOverlapCell): boolean {
  return publicFieldOverlapGrammar.arrayOperations.some(
    (operation) => cell.operation === operation,
  )
}
function expectedOverlapArray(
  cell: PublicFieldOverlapCell,
  version: number,
  length: number,
): Array<number> {
  const values = [version * 10 + 1, version * 10 + 2, version * 10 + 3].slice(
    0,
    length,
  )
  if (cell.operation === `dotted-subclass-length`)
    Object.setPrototypeOf(values, OverlapValues.prototype)
  return values
}
export type PublicFieldOverlapRow = {
  id: string
  parentGroup: number
  version: number
  payload: OverlapTarget | Array<number>
  toString: OverlapTarget | Array<number>
  wrapper: { toString: OverlapTarget | Array<number>; sibling: string }
  replacement: { value: string | undefined }
}

// Expectations are explicit scalar shapes. They do not walk compiler alias
// paths or share the source's mutable containers. The descriptor is a premise,
// not part of the expected public representation.
export function expectedPublicFieldOverlapSource(
  version: number,
  cell?: PublicFieldOverlapCell,
): PublicFieldOverlapRow {
  const target = () =>
    cell && isArrayLengthOverlap(cell)
      ? expectedOverlapArray(cell, version, 3)
      : {
          value: `source ${version}`,
          sourceOnly: `retained ${version}`,
        }
  return {
    id: `a`,
    parentGroup: 1,
    version,
    payload: target(),
    toString: target(),
    wrapper: { toString: target(), sibling: `sibling ${version}` },
    replacement: { value: version === 1 ? undefined : `selected ${version}` },
  }
}
export function publicFieldOverlapSource(
  cell: PublicFieldOverlapCell,
  version: number,
): PublicFieldOverlapRow {
  const row = expectedPublicFieldOverlapSource(version, cell)
  const target = row.payload
  if (!Array.isArray(target))
    Object.defineProperty(target, `value`, {
      value: target.value,
      writable: true,
      enumerable: true,
      configurable: version === 0 || cell.descriptor === `configurable`,
    })
  return {
    ...row,
    toString: target,
    wrapper: { ...row.wrapper, toString: target },
  }
}
// `sourceCell` names the cell that built the source row, when another query
// than the one that wrote it selects from it: a query of a chain that stays
// mounted while a later stage writes. Both cells then have one target kind;
// a plain array and a subclass array differ in the prototype of the copy.
export function expectedSelectedPublicFieldOverlap(
  cell: PublicFieldOverlapCell,
  version: number,
  sourceCell: PublicFieldOverlapCell = cell,
) {
  const source = expectedPublicFieldOverlapSource(version, sourceCell)
  if (isArrayLengthOverlap(cell)) {
    const selected = expectedOverlapArray(sourceCell, version, version)
    if (cell.destination === `payload`) return { ...source, payload: selected }
    if (cell.destination === `toString`)
      return { ...source, toString: selected }
    return {
      ...source,
      wrapper: { ...source.wrapper, toString: selected },
    }
  }
  const selected =
    cell.operation === `dotted-field`
      ? { value: version, sourceOnly: `retained ${version}` }
      : {
          value:
            cell.operation === `nested-field`
              ? version
              : source.replacement.value,
        }
  if (cell.destination === `payload`) return { ...source, payload: selected }
  if (cell.destination === `toString`) return { ...source, toString: selected }
  return {
    ...source,
    wrapper:
      cell.operation === `dotted-field`
        ? { toString: selected, sibling: `sibling ${version}` }
        : { toString: selected },
  }
}

// The builder authors actual nested objects for replacement, and literal
// dotted aliases only for the separate path-update operation. Expectations above
// are not computed by this production-path construction.
function overlapProjection(
  row: PublicFieldOverlapRow,
  cell: PublicFieldOverlapCell,
) {
  if (isArrayLengthOverlap(cell))
    return { ...row, [`${cell.destination}.length`]: row.version }
  if (cell.operation === `dotted-field`)
    return { ...row, [`${cell.destination}.value`]: row.version }
  const value =
    cell.operation === `nested-field`
      ? { value: row.version }
      : { ...row.replacement }
  if (cell.operation === `fresh-nested`) {
    const base = {
      id: row.id,
      parentGroup: row.parentGroup,
      version: row.version,
      replacement: row.replacement,
    }
    if (cell.destination === `payload`)
      return {
        ...base,
        payload: value,
        toString: row.toString,
        wrapper: row.wrapper,
      }
    if (cell.destination === `toString`)
      return {
        ...base,
        payload: row.payload,
        toString: value,
        wrapper: row.wrapper,
      }
    return {
      ...base,
      payload: row.payload,
      toString: row.toString,
      wrapper: { toString: value },
    }
  }
  if (cell.destination === `payload`) return { ...row, payload: value }
  if (cell.destination === `toString`) return { ...row, toString: value }
  return { ...row, wrapper: { toString: value } }
}
export function buildPublicFieldOverlap(
  source: SourceHandle<PublicFieldOverlapRow>,
  cell: PublicFieldOverlapCell,
): QueryBuild {
  return (q) => {
    const base = q.from({ row: source.collection })
    const select = ({ row }: { row: PublicFieldOverlapRow }) =>
      overlapProjection(row, cell)
    return cell.operation === `functional`
      ? base.fn.select(select)
      : base.select(select)
  }
}

export type PublicFieldOverlapHost = {
  name: string
  makeSource: LiveQueryDriver[`makeSource`]
  mount: (build: QueryBuild) => Pick<
    LiveQueryHandle,
    `apply` | `flush` | `unmount` | `collection`
  > & {
    read: () => unknown
    /**
     * The keyed `state` map of the same query: the other public path to the
     * selected rows. Supplied when the host declares `keyedState`.
     */
    readState?: () => ReadonlyMap<unknown, unknown> | undefined
  }
  /**
   * The host's queries expose a keyed `state` map beside their rows, and the
   * `state` checkpoints are judged. Core's Collection is its own keyed map, so
   * its host leaves this out and the checkpoints are not declared for it.
   */
  keyedState?: boolean
  /** Published rows are live rows (see `LiveQueryDriver.publishesLiveRows`). */
  liveRows?: boolean
}

/**
 * How a chain treats the query of an earlier stage once a later stage needs a
 * different cell. `unmount` retires it first, so one query is mounted at a
 * time. `keep` leaves it mounted and mounts the next query beside it, so
 * queries that borrow the same source row run together.
 */
export type PublicFieldRetention = `unmount` | `keep`

/**
 * Every host supplies its own source/mount/flush operations. Capture a source
 * reference before mount and after each full write; compare current and retained
 * rows with independent scalar facts at each host cut. A query runtime failure
 * after admission, including a mount that throws before returning a handle, is
 * a recorded observation: the comparison requires readable complete rows. A
 * failed mount is retried after each source update so every scalar stage enters
 * the actual receiving path. It is not discarded as a provider failure.
 *
 * Seven checkpoints per stage: `result` (the selected row of every mounted
 * query), `state` (the same row under the source key in the keyed `state`
 * map, the other public path to it), `source` (the borrowed row now),
 * `retained` (every borrowed row of an earlier stage), `published` (every row
 * an earlier stage's query selected, which the user may still hold;
 * maintainer decision, Kyle Mathews, 2026-12-18: it keeps what it showed, or,
 * from a host that publishes live rows, follows the current selected row
 * while its query stays mounted; a live row of an unmounted query has no
 * promised value), `state-published` (every keyed state row an earlier stage
 * published; keyed state rows are snapshot rows for every binding, Solid's
 * too, which publishes a new state row for each change) and `descriptor`.
 * A host without a keyed `state` map has five. The `descriptor` checkpoint
 * reads the descriptor of the
 * borrowed target after the query ran. Row facts do not include descriptors,
 * so it is the only place where a binding that redefines the borrowed value
 * (for example makes it non-writable) is seen. Where the binding left the row
 * alone it only confirms the premise that the oracle installed, so a pass
 * there is not evidence about production: the reach it declares is a
 * premise, and the calibration that redefines the target is its judged case.
 *
 * A checkpoint counts as reached only when a comparison on at least one row
 * ran at it. A stage whose rows could not be read is a violation of the
 * comparison that needed them, so the failures are thrown before the reach is
 * checked, and a missing observation cannot pass as a reached checkpoint.
 */
export function runPublicFieldOverlapCell(
  host: PublicFieldOverlapHost,
  cell: PublicFieldOverlapCell,
) {
  return runPublicFieldOverlapStages(host, [cell, cell, cell])
}

// A chain has a cell for each stage. When the cell stays the same from one
// stage to the next the one mounted query stays and takes the write; when it
// changes, a new query applies the next cell to the source row the stage
// writes. With `unmount` the query that applied the old cell is retired
// first. With `keep` it stays mounted, receives the write too, and is judged
// at every later stage against its own cell applied to the source row that
// the stage wrote.
export async function runPublicFieldOverlapStages(
  host: PublicFieldOverlapHost,
  cells: PublicFieldOverlapChain,
  retention: PublicFieldRetention = `unmount`,
) {
  const label = cells.every((cell) => cell === cells[0])
    ? `${host.name}/${cells[0].destination}/${cells[0].operation}/${cells[0].descriptor}`
    : `${host.name}/${retention === `keep` ? `kept chain` : `chain`}/${cells.map((cell) => `${cell.destination}:${cell.operation}`).join(`>`)}`
  const runtimeFailures: Array<{ stage: number; error: unknown }> = []
  const checkpoints = [
    `result`,
    ...(host.keyedState ? [`state`] : []),
    `source`,
    `retained`,
    `published`,
    ...(host.keyedState ? [`state-published`] : []),
    `descriptor`,
  ]
  const states = overlapStages.flatMap((stage) =>
    checkpoints.map((checkpoint) => `${stage}:${checkpoint}`),
  )
  const observedStates = new Set<string>()
  const failures: Array<Error> = []
  // `compare` returns how many rows it compared. A checkpoint is reached only
  // when that is more than none. `detail` names which row or query failed.
  const check = (
    checkpoint: string,
    compare: () => number,
    detail?: string,
  ) => {
    if (!states.includes(checkpoint))
      throw new Error(`${label}: undeclared checkpoint ${checkpoint}`)
    try {
      if (oracleAssertion(checkpoint, compare) > 0)
        observedStates.add(checkpoint)
    } catch (cause) {
      failures.push(
        new Error(
          `${label}/${checkpoint}${detail === undefined ? `` : `/${detail}`}`,
          { cause },
        ),
      )
    }
  }
  const resources = new ScenarioLifetime()
  await resources.run(async () => {
    const source = host.makeSource(
      [publicFieldOverlapSource(cells[0], 0)],
      undefined,
      { rowUpdateMode: `full` },
    )
    // The queries that are mounted now, in the order they were mounted.
    let mounted: Array<{
      handle: ReturnType<PublicFieldOverlapHost[`mount`]>
      cell: PublicFieldOverlapCell
      number: number
    }> = []
    try {
      await source.collection.preload()
      expectRowSnapshot(
        source.collection.get(`a`),
        expectedPublicFieldOverlapSource(0, cells[0]),
        `${label}: admitted before mount`,
      )
      const retained = [
        { actual: source.collection.get(`a`), version: 0, cell: cells[0] },
      ]
      // Rows, and keyed state rows, that a stage's query selected: the user
      // may still hold them. `expected` is what each showed when published.
      type Published = {
        actual: unknown
        version: number
        // The cell of the query that selected it, and of the source row it
        // selected from.
        queryCell: PublicFieldOverlapCell
        sourceCell: PublicFieldOverlapCell
        query: number
        expected: unknown
      }
      const published: Array<Published> = []
      const publishedState: Array<Published> = []
      // Counts mounted queries, so a live row is judged only while its own
      // query is still mounted.
      let query = 0
      const admitted = source.collection.get(`a`) as PublicFieldOverlapRow
      expect(admitted.payload, `${label}: shared source target`).toBe(
        admitted.toString,
      )
      expect(admitted.payload, `${label}: deeper shared source target`).toBe(
        admitted.wrapper.toString,
      )
      for (const version of overlapStages) {
        const cell = cells[version]
        const runtimeErrors: Array<unknown> = []
        if (version > 0) {
          // With `unmount`, the previous query applied another cell: it must
          // not see a row written for this one.
          if (
            retention === `unmount` &&
            mounted.length > 0 &&
            cell !== cells[version - 1]
          ) {
            const retired = mounted
            mounted = []
            for (const { handle } of retired) {
              handle.unmount()
              resources.defer(() => handle.collection()?.cleanup())
            }
          }
          try {
            const write = () => {
              source.update(publicFieldOverlapSource(cell, version))
            }
            const writer = mounted.at(-1)
            if (writer) await writer.handle.apply(write)
            else write()
          } catch (error) {
            runtimeErrors.push(error)
          }
          retained.push({
            actual: source.collection.get(`a`),
            version,
            cell,
          })
        }
        if (
          mounted.length === 0 ||
          (retention === `keep` && cell !== cells[version - 1])
        ) {
          try {
            query++
            mounted.push({
              handle: host.mount(buildPublicFieldOverlap(source, cell)),
              cell,
              number: query,
            })
          } catch (error) {
            runtimeErrors.push(error)
          }
        }
        // Every mounted query settles and is read, the earlier ones too.
        const reads: Array<{
          query: (typeof mounted)[number]
          rows: unknown
          state: ReadonlyMap<unknown, unknown> | undefined
          readError: unknown
        }> = []
        for (const mountedQuery of mounted) {
          try {
            await mountedQuery.handle.flush()
          } catch (error) {
            runtimeErrors.push(error)
          }
          let rows: unknown
          let state: ReadonlyMap<unknown, unknown> | undefined
          let readError: unknown
          try {
            rows = mountedQuery.handle.read()
            state = mountedQuery.handle.readState?.()
          } catch (error) {
            readError = error
            runtimeErrors.push(error)
          }
          reads.push({ query: mountedQuery, rows, state, readError })
          const selected = expectedSelectedPublicFieldOverlap(
            mountedQuery.cell,
            version,
            cell,
          )
          if (Array.isArray(rows) && rows.length === 1)
            published.push({
              actual: rows[0],
              version,
              queryCell: mountedQuery.cell,
              sourceCell: cell,
              query: mountedQuery.number,
              expected: selected,
            })
          if (state?.size === 1)
            publishedState.push({
              actual: [...state.values()][0],
              version,
              queryCell: mountedQuery.cell,
              sourceCell: cell,
              query: mountedQuery.number,
              expected: selected,
            })
        }
        runtimeFailures.push(
          ...runtimeErrors.map((error) => ({ stage: version, error })),
        )
        check(`${version}:result`, () => {
          expect(runtimeErrors, `${label}: query remains readable`).toEqual([])
          expect(reads, `${label}: a mounted query`).not.toHaveLength(0)
          return 0
        })
        for (const { query: read, rows, state, readError } of reads) {
          // A read that threw has no rows to compare. It fails under its own
          // detail, so no calibration that names a row comparison of this
          // query can be satisfied by a read failure.
          if (readError !== undefined) {
            check(
              `${version}:result`,
              () => {
                expect(readError, `${label}: query reads`).toBeUndefined()
                return 0
              },
              `query ${read.number} read`,
            )
            continue
          }
          const selected = expectedSelectedPublicFieldOverlap(
            read.cell,
            version,
            cell,
          )
          check(
            `${version}:result`,
            () => {
              expect(
                Array.isArray(rows),
                `${label}: complete result array`,
              ).toBe(true)
              expect(rows, `${label}: complete result`).toHaveLength(1)
              expectRowSnapshot(
                (rows as Array<unknown>)[0],
                selected,
                `${label}: selected row`,
              )
              return 1
            },
            `query ${read.number}`,
          )
          if (host.keyedState)
            check(
              `${version}:state`,
              () => {
                expect(state, `${label}: keyed state`).toBeDefined()
                expect(
                  [...state!.keys()].map(String),
                  `${label}: complete keyed state keys`,
                ).toEqual([`a`])
                expectRowSnapshot(
                  state!.get(`a`),
                  selected,
                  `${label}: keyed state row`,
                )
                return 1
              },
              `query ${read.number}`,
            )
        }
        check(`${version}:source`, () => {
          const current = source.collection.get(`a`) as PublicFieldOverlapRow
          expectRowSnapshot(
            current,
            expectedPublicFieldOverlapSource(version, cell),
            `${label}: current source`,
          )
          // The three paths still name one target after the query ran.
          expect(current.payload, `${label}: shared source target`).toBe(
            current.toString,
          )
          expect(current.payload, `${label}: deeper shared source target`).toBe(
            current.wrapper.toString,
          )
          return 1
        })
        check(`${version}:retained`, () => {
          for (const prior of retained)
            expectRowSnapshot(
              prior.actual,
              expectedPublicFieldOverlapSource(prior.version, prior.cell),
              `${label}: retained source ${prior.version}`,
            )
          return retained.length
        })
        const stillMounted = new Set(mounted.map(({ number }) => number))
        for (const prior of published)
          check(
            `${version}:published`,
            () => {
              if (!host.liveRows)
                expectRowSnapshot(
                  prior.actual,
                  prior.expected,
                  `${label}: published row of stage ${prior.version}`,
                )
              // A live row of a query that is gone has no promised value.
              else if (stillMounted.has(prior.query))
                expectRowSnapshot(
                  prior.actual,
                  expectedSelectedPublicFieldOverlap(
                    prior.queryCell,
                    version,
                    cell,
                  ),
                  `${label}: live published row of stage ${prior.version} follows stage ${version}`,
                )
              else return 0
              return 1
            },
            `query ${prior.query} stage ${prior.version}`,
          )
        if (host.keyedState)
          for (const prior of publishedState)
            check(
              `${version}:state-published`,
              () => {
                expectRowSnapshot(
                  prior.actual,
                  prior.expected,
                  `${label}: published keyed state row of stage ${prior.version}`,
                )
                return 1
              },
              `query ${prior.query} stage ${prior.version}`,
            )
        check(`${version}:descriptor`, () => {
          const current = source.collection.get(`a`) as PublicFieldOverlapRow
          if (isArrayLengthOverlap(cell)) {
            expect(
              Array.isArray(current.payload),
              `${label}: admitted array`,
            ).toBe(true)
            expect(
              current.payload,
              `${label}: unchanged source length`,
            ).toHaveLength(3)
            expect(
              Object.getOwnPropertyDescriptor(current.payload, `length`),
              `${label}: admitted intrinsic length`,
            ).toEqual({
              value: 3,
              writable: true,
              enumerable: false,
              configurable: false,
            })
            return 1
          }
          expect(
            Object.getOwnPropertyDescriptor(current.payload, `value`),
            `${label}: admitted descriptor`,
          ).toMatchObject({
            writable: true,
            enumerable: true,
            configurable: version === 0 || cell.descriptor === `configurable`,
          })
          return 1
        })
      }
    } finally {
      for (const { handle } of mounted) {
        resources.defer(() => handle.unmount())
        resources.defer(() => handle.collection()?.cleanup())
      }
      resources.defer(() => source.collection.cleanup())
    }
    if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
      console.info(
        JSON.stringify({
          oracle: `public-field-overlap`,
          host: host.name,
          cells,
          retention,
          reach: Object.fromEntries(
            states.map((state) => [state, Number(observedStates.has(state))]),
          ),
          runtimeFailures: runtimeFailures.map(({ stage, error }) => ({
            stage,
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message : String(error),
          })),
          failures: failures.map((failure) => ({
            checkpoint: failure.message,
            cause:
              failure.cause instanceof Error
                ? failure.cause.message
                : String(failure.cause),
          })),
        }),
      )
    // A violation comes first: it explains a checkpoint that nothing reached.
    if (failures.length)
      throw new AggregateError(
        failures,
        `${label}: projection changed borrowed data or failed: ${failures.map((failure) => failure.message).join(`; `)}`,
      )
    expect(
      states.filter((state) => !observedStates.has(state)),
      label,
    ).toEqual([])
  })
}
const LAW = `public field destinations`

// Each destination cell, each overlap cell, each overlap chain and each kept
// chain is one enumerated history for each input form. A cell can hold a symbol
// key, which is not history data, so a history names its cell by index and
// resolution finds the cell again.
type PublicFieldHistory = {
  input: `callback` | `config`
  family: `destination` | `overlap` | `chain` | `kept-chain`
  index: number
}

// The overlap cells a history can name: the cells that every binding runs,
// then the functional ones. A functional callback has no stable query
// identity, so a binding that compares query identity (React, Preact, a
// client-backed Svelte query) rejects it with `UnhashableQueryIRError` under
// contract.ts's query-identity law, and its drivers do not run them. A binding
// that compares no identity accepts any query input, so the legal functional
// formulation reaches its hook there, exactly as it reaches Core.
const overlapHistoryCells = [
  ...publicFieldOverlapCells,
  ...publicFieldOverlapFunctionalCells,
]
const publicFieldHistoryName = ({
  input,
  family,
  index,
}: PublicFieldHistory) => {
  if (family === `destination`) {
    const cell = publicFieldDestinationCells[index]!
    return `${input}/${String(cell.key)}/${cell.location}/${cell.selection}/${cell.destination}`
  }
  if (family === `chain` || family === `kept-chain`) {
    const chains =
      family === `chain` ? publicFieldOverlapChains : publicFieldKeptChains
    return `${input}/${family === `chain` ? `chain` : `kept chain`}/${chains[index]!.map((cell) => `${cell.destination}:${cell.operation}`).join(`>`)}`
  }
  const cell = overlapHistoryCells[index]!
  return `${input}/overlap/${cell.destination}/${cell.operation}/${cell.descriptor}`
}

// The framework host of the overlap grammar: the driver's own source, mount,
// flush and current rows for one input form.
function overlapHost(
  driver: LiveQueryDriver,
  input: `callback` | `config`,
): PublicFieldOverlapHost {
  return {
    name: `framework.${driver.name}.${input}`,
    makeSource: driver.makeSource,
    liveRows: driver.publishesLiveRows === true,
    keyedState: true,
    mount(build) {
      const handle =
        input === `config` ? driver.mountConfig(build) : driver.mount(build)
      return {
        ...handle,
        read: () => handle.current().data,
        readState: () => handle.current().state,
      }
    },
  }
}

async function runPublicFieldHistory(
  driver: LiveQueryDriver,
  { input, family, index }: PublicFieldHistory,
): Promise<ReadonlyArray<string>> {
  if (family === `destination`)
    return runPublicFieldDestinationHistory(
      driver,
      input,
      publicFieldDestinationCells[index]!,
    )
  if (family === `chain` || family === `kept-chain`) {
    await runPublicFieldOverlapStages(
      overlapHost(driver, input),
      family === `chain`
        ? publicFieldOverlapChains[index]!
        : publicFieldKeptChains[index]!,
      family === `chain` ? `unmount` : `keep`,
    )
    return [input, family]
  }
  const cell = overlapHistoryCells[index]!
  await runPublicFieldOverlapCell(overlapHost(driver, input), cell)
  return cell.operation === `functional`
    ? [input, `overlap`, `functional`]
    : [input, `overlap`]
}

export function registerPublicFieldOracle(
  driver: LiveQueryDriver,
  // The framework hook this driver mounts.
  { owns }: { owns: ReadonlyArray<string> },
): void {
  const histories = ([`callback`, `config`] as const).flatMap((input) => [
    ...publicFieldDestinationCells.map((_, index): PublicFieldHistory => ({
      input,
      family: `destination`,
      index,
    })),
    ...overlapHistoryCells.flatMap((cell, index): Array<PublicFieldHistory> =>
      cell.operation === `functional` && driver.comparesQueryIdentity
        ? []
        : [{ input, family: `overlap`, index }],
    ),
    ...publicFieldOverlapChains.map((_, index): PublicFieldHistory => ({
      input,
      family: `chain`,
      index,
    })),
    ...publicFieldKeptChains.map((_, index): PublicFieldHistory => ({
      input,
      family: `kept-chain`,
      index,
    })),
  ])
  const named = (history: PublicFieldHistory) => ({
    enumerated: publicFieldHistoryName(history),
  })
  // Wrong answers for the calibrations, each through the real production path
  // of the driver under test. Each one leaves every other observation correct.
  // A mutant is built for each run, and `makeReplace` once for each mounted
  // query, so state lives between the stages of one history and nowhere else.
  // `target` names the public path that the mutant damages: the data rows or
  // the keyed `state` rows. The other one stays as the binding gave it.
  const replacingRows =
    (
      makeReplace: () => (row: Record<string, unknown>) => object,
      target: `data` | `state` = `data`,
    ): (() => LiveQueryDriver) =>
    () => {
      const each = (handle: LiveQueryHandle): LiveQueryHandle => {
        const replace = makeReplace()
        const replaceRow = (row: unknown) =>
          replace(row as Record<string, unknown>)
        if (target === `data`) return withResultRows(handle, replaceRow)
        return {
          ...handle,
          current: () => {
            const result = handle.current()
            return {
              ...result,
              state: new Map(
                [...result.state!].map(([key, row]) => [key, replaceRow(row)]),
              ),
            }
          },
        }
      }
      return {
        ...driver,
        mount: (build) => each(driver.mount(build)),
        mountConfig: (build) => each(driver.mountConfig(build)),
      }
    }
  // A binding that damages the rows of every query but the last one mounted,
  // from the moment a later query is mounted beside it.
  const damagingEarlierQueries =
    (
      damage: (row: Record<string, unknown>) => object,
    ): (() => LiveQueryDriver) =>
    () => {
      let mounts = 0
      const wrap =
        (mountOne: LiveQueryDriver[`mount`]): LiveQueryDriver[`mount`] =>
        (build) => {
          const number = ++mounts
          const handle = mountOne(build)
          return {
            ...handle,
            current: () => {
              const result = handle.current()
              return number === mounts
                ? result
                : {
                    ...result,
                    data: (result.data as ReadonlyArray<object>).map((row) =>
                      damage(row as Record<string, unknown>),
                    ),
                  }
            },
          }
        }
      return {
        ...driver,
        mount: wrap(driver.mount),
        mountConfig: wrap(driver.mountConfig),
      }
    }
  // A binding that acts on every borrowed source row each time a query it
  // mounted settles. `from` is the number of queries mounted before the first
  // one that acts, so a chain's later query can be the only one that does.
  const touchingSource =
    (
      touch: (row: PublicFieldOverlapRow) => void,
      from = 0,
    ): (() => LiveQueryDriver) =>
    () => {
      let source: Pick<SourceHandle, `collection`> | undefined
      let mounts = 0
      return {
        ...driver,
        makeSource: (rows, collectionId, options) => {
          const made = driver.makeSource(rows, collectionId, options)
          source = made
          return made
        },
        mount: (build) => {
          const handle = driver.mount(build)
          const acts = mounts++ >= from
          return {
            ...handle,
            flush: async () => {
              await handle.flush()
              if (acts)
                for (const row of source!.collection.values())
                  touch(row as PublicFieldOverlapRow)
            },
          }
        },
      }
    }
  // `difference` names the comparison that must reject the mutant: the
  // violation's difference lists every comparison that failed, so a mutant
  // that the named comparison stops rejecting fails its calibration.
  const calibration = (
    name: string,
    history: PublicFieldHistory,
    makeMutant: () => LiveQueryDriver,
    difference: RegExp,
  ) => ({
    name,
    law: LAW,
    difference,
    history: named(history),
    driver: (
      plan: { history: PublicFieldHistory },
      observe: (checkpoint: string, value: unknown) => void,
    ) =>
      recordAssertionJudgment(LAW, plan, observe, async () => {
        await runPublicFieldHistory(makeMutant(), plan.history)
      }),
  })
  const destinationHistory = (
    input: `callback` | `config`,
    destination: PublicFieldCell[`destination`],
  ): PublicFieldHistory => ({
    input,
    family: `destination`,
    index: publicFieldDestinationCells.findIndex(
      (cell) => cell.key === `ordinary` && cell.destination === destination,
    ),
  })
  const overlapHistory = (
    destination: PublicFieldOverlapCell[`destination`],
    operation: PublicFieldOverlapCell[`operation`],
  ): PublicFieldHistory => ({
    input: `callback`,
    family: `overlap`,
    index: overlapHistoryCells.findIndex(
      (cell) =>
        cell.destination === destination &&
        cell.operation === operation &&
        cell.descriptor !== `nonconfigurable`,
    ),
  })
  const toStringFields = (row: Record<string, unknown>) =>
    Reflect.get(row, `toString`) as Record<PropertyKey, unknown>
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  oracleProperty({
    id: `framework.${id}.public-field`,
    owns,
    law: {
      statement: `For every source key in the public-field grammar (including __proto__, constructor, prototype, toString and a symbol) and each callback or config input, a nested source spread keeps the enumerable own fields it selects as data at an accepted inherited-name destination (toString, wrapper.toString) at the first row (stage 0) and after each of four full source writes (stages 1 to 4), in the data rows and in the keyed state rows; and for every overlap cell and every chain of overlap cells (a different operation or destination at each stage, applied to the same source row, whether each stage's query is retired before the next one mounts or stays mounted beside it), a nested object literal replaces the field an earlier spread supplied, a dotted alias changes only its path and keeps its siblings, and neither projection writes through a borrowed source object; and for every history, a row that an earlier stage already handed to the framework stays what it was when published after each later source write, or, for a data row from a binding that publishes live rows, follows the current selected row while its query stays mounted; keyed state rows stay what they were when published for every binding.`,
      authority: `docs/guides/live-queries.md "Include all user fields" and the Select contract; packages/db/src/query/live/ARCHITECTURE.md public-boundary preservation and pure composition laws; maintainer decision, Kyle Mathews, 2026-12-18: a row already handed to the framework must stay unchanged after later source writes (or, from a binding that publishes live rows, follow the current selected row while its query stays mounted: Solid's stable store rows, accepted design S2 in docs/contributing/oracle-reviews/2026-10-30-solid-native-store-review.md), and the oracle explores the input space as far as it can, so overlap operations also run in chains.`,
      limits: `String values and own undefined, field stages 0 to 4 (the first row and four full source writes) and overlap stages 0 to 2 (the first row and two full source writes); chains are the 28 sequences u, v, u over eight vertices (a dotted write and a nested replacement at each of three destinations, and two array length operations), with a configurable source descriptor, not every sequence of three cells, and the destination grammar does not chain. Each chain runs with its queries retired in turn and, for the 16 pairs of vertices whose source rows hold one kind of target (six object vertices, two array vertices), again with every query kept mounted; a kept query over a source row whose target is of the other kind (a dotted value written into an array, a length written into an object) has no stated result and is not run. The functional formulation runs as overlap cells only for a binding that compares no query identity (a binding that compares it rejects a functional callback with UnhashableQueryIRError, contract.ts's query-identity law), and does not run in a chain. Core's overlap host has no keyed state map of its own and no kept chain. Arbitrary descriptors, descriptor identity, notification-only changes and unsafe authored alias paths are not judged. The descriptor checkpoint is a premise unless a binding redefined the borrowed value. A checkpoint is reached only when it compared at least one row.`,
    },
    histories: {
      enumerated: histories,
      states: [
        `callback`,
        `config`,
        `toString`,
        `wrapper.toString`,
        ...fieldStages.map(String),
        `overlap`,
        `chain`,
        `kept-chain`,
        ...(driver.comparesQueryIdentity ? [] : [`functional`]),
      ],
    },
    label: publicFieldHistoryName,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(LAW, plan, observe, async () => {
        for (const state of await runPublicFieldHistory(driver, plan.history))
          observe(`reach`, state)
      }),
    check: forwardAssertionJudgment,
    calibrations: [
      // A detached copy is a legal snapshot row, so only a binding that
      // publishes live rows is wrong to hand one out.
      ...(driver.publishesLiveRows === true
        ? [
            calibration(
              `a live-row binding hands out rows that stop following the source`,
              destinationHistory(`callback`, `toString`),
              replacingRows(() => (row) => ({ ...row })),
              /stage \d\/published rows/,
            ),
          ]
        : []),
      calibration(
        `a binding drops the fields at the toString destination`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => (row) => ({ ...row, toString: undefined })),
        /stage \d\/framework selected fields/,
      ),
      calibration(
        `a binding drops the fields at the toString destination of a config input`,
        destinationHistory(`config`, `toString`),
        replacingRows(() => (row) => ({ ...row, toString: undefined })),
        /stage \d\/framework selected fields/,
      ),
      // The keyed state rows are the other public path to the selected rows:
      // here the data rows are right and only the state rows lose the fields.
      calibration(
        `a binding drops the fields at the toString destination of its keyed state rows`,
        destinationHistory(`callback`, `toString`),
        replacingRows(
          () => (row) => ({ ...row, toString: undefined }),
          `state`,
        ),
        /stage \d\/framework keyed state rows/,
      ),
      calibration(
        `a binding drops the fields at the toString destination of its keyed state rows of a config input`,
        destinationHistory(`config`, `toString`),
        replacingRows(
          () => (row) => ({ ...row, toString: undefined }),
          `state`,
        ),
        /stage \d\/framework keyed state rows/,
      ),
      calibration(
        `a dotted alias drops its siblings`,
        overlapHistory(`wrapper.toString`, `dotted-field`),
        replacingRows(() => (row) => {
          const wrapper = row.wrapper as Record<string, unknown> | undefined
          return wrapper
            ? { ...row, wrapper: { toString: wrapper.toString } }
            : row
        }),
        /\d:result\/query 1(?! read)/,
      ),
      calibration(
        `a dotted alias drops its siblings in its keyed state rows`,
        overlapHistory(`wrapper.toString`, `dotted-field`),
        replacingRows(
          () => (row) => {
            const wrapper = row.wrapper as Record<string, unknown> | undefined
            return wrapper
              ? { ...row, wrapper: { toString: wrapper.toString } }
              : row
          },
          `state`,
        ),
        /\d:state\/query 1/,
      ),
      calibration(
        `a binding keeps the full length of a borrowed array`,
        overlapHistory(`toString`, `dotted-array-length`),
        replacingRows(() => (row) => ({ ...row, toString: [0, 0, 0] })),
        /\d:result\/query 1(?! read)/,
      ),
      calibration(
        `a binding replaces a borrowed array subclass with a plain array`,
        overlapHistory(`wrapper.toString`, `dotted-subclass-length`),
        replacingRows(() => (row) => {
          const wrapper = row.wrapper as { toString: Array<number> }
          return {
            ...row,
            wrapper: { ...wrapper, toString: Array.from(wrapper.toString) },
          }
        }),
        /\d:result\/query 1(?! read)/,
      ),
      calibration(
        `a binding writes through into the borrowed source row`,
        overlapHistory(`payload`, `dotted-field`),
        touchingSource((row) =>
          Reflect.set(row.payload as object, `value`, `written`),
        ),
        /\d:source\b/,
      ),
      calibration(
        `a binding redefines the borrowed value as non-writable`,
        overlapHistory(`payload`, `nested-spread`),
        touchingSource((row) =>
          Object.defineProperty(row.payload, `value`, { writable: false }),
        ),
        /\d:descriptor\b/,
      ),
      calibration(
        `a binding keeps a field of the previous stage once the source dropped the key`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => {
          let previous: Record<PropertyKey, unknown> = {}
          return (row) => {
            previous = { ...previous, ...toStringFields(row) }
            return { ...row, toString: previous }
          }
        }),
        /stage \d\/framework selected fields/,
      ),
      calibration(
        `a binding drops an own undefined field`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => (row) => ({
          ...row,
          toString: Object.fromEntries(
            Object.entries(toStringFields(row)).filter(
              ([, value]) => value !== undefined,
            ),
          ),
        })),
        /stage \d\/framework selected fields/,
      ),
      calibration(
        `a binding changes a row it published at an earlier stage`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => {
          const earlier: Array<Record<string, unknown>> = []
          return (row) => {
            for (const published of earlier) published.version = row.version
            const next = { ...row }
            earlier.push(next)
            return next
          }
        }),
        /stage \d\/published rows/,
      ),
      calibration(
        `a binding changes a keyed state row it published at an earlier stage`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => {
          const earlier: Array<Record<string, unknown>> = []
          return (row) => {
            for (const published of earlier) published.version = row.version
            const next = { ...row }
            earlier.push(next)
            return next
          }
        }, `state`),
        /stage \d\/published keyed state rows/,
      ),
      calibration(
        `a binding changes a row it published at an earlier stage of an overlap`,
        overlapHistory(`payload`, `nested-spread`),
        replacingRows(() => {
          const earlier: Array<Record<string, unknown>> = []
          return (row) => {
            for (const published of earlier) published.version = row.version
            const next = { ...row }
            earlier.push(next)
            return next
          }
        }),
        /\d:published\/query 1 stage 0/,
      ),
      calibration(
        `a binding changes a keyed state row it published at an earlier stage of an overlap`,
        overlapHistory(`payload`, `nested-spread`),
        replacingRows(() => {
          const earlier: Array<Record<string, unknown>> = []
          return (row) => {
            for (const published of earlier) published.version = row.version
            const next = { ...row }
            earlier.push(next)
            return next
          }
        }, `state`),
        /\d:state-published\/query 1 stage 0/,
      ),
      calibration(
        `a binding that mounts the second query of a chain writes through into the borrowed source row`,
        {
          input: `callback`,
          family: `chain`,
          index: publicFieldOverlapChains.findIndex(
            ([first, second]) =>
              first.destination === `payload` &&
              first.operation === `dotted-field` &&
              second.destination === `payload` &&
              second.operation === `nested-spread`,
          ),
        },
        touchingSource(
          (row) => Reflect.set(row.payload as object, `value`, `written`),
          1,
        ),
        /\d:source\b/,
      ),
      // Two queries that borrow one source row are mounted together.
      calibration(
        `a binding damages the rows of a query once a later query is mounted beside it`,
        {
          input: `callback`,
          family: `kept-chain`,
          index: publicFieldKeptChains.findIndex(
            ([first, second]) =>
              first.destination === `payload` &&
              first.operation === `dotted-field` &&
              second.destination === `payload` &&
              second.operation === `nested-spread`,
          ),
        },
        damagingEarlierQueries((row) => ({ ...row, version: -1 })),
        /1:result\/query 1(?! read)\b/,
      ),
      calibration(
        `a binding that mounts the second query of a kept chain writes through into the borrowed source row`,
        {
          input: `callback`,
          family: `kept-chain`,
          index: publicFieldKeptChains.findIndex(
            ([first, second]) =>
              first.destination === `payload` &&
              first.operation === `dotted-field` &&
              second.destination === `payload` &&
              second.operation === `nested-spread`,
          ),
        },
        touchingSource(
          (row) => Reflect.set(row.payload as object, `value`, `written`),
          1,
        ),
        /1:source\b/,
      ),
      // A functional callback reaches only a binding that compares no query
      // identity, so only such a driver can be shown to judge it.
      ...(driver.comparesQueryIdentity
        ? []
        : [
            calibration(
              `a binding drops the fields of a functional selection at the toString destination`,
              overlapHistory(`toString`, `functional`),
              replacingRows(() => (row) => ({ ...row, toString: undefined })),
              /\d:result\/query 1(?! read)/,
            ),
          ]),
    ],
  })
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
