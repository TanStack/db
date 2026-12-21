/**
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
 * stage did.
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
 * write through into them), the selected row, and every earlier stage's
 * selected row, which the binding already published (maintainer decision, Kyle
 * Mathews, 2026-12-18). A published row keeps what it showed when published;
 * a binding that publishes live rows (Solid's stable store rows) instead
 * keeps each published row following the current selected row. The first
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
      for (const version of fieldStages) {
        if (version > 0)
          await handle.apply(() => source.update(sourceRow(version)))
        await handle.flush()
        enter(String(version))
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
        let rows: ReadonlyArray<unknown> = []
        try {
          rows = handle.current().data as ReadonlyArray<unknown>
        } catch (cause) {
          failures.push(
            new Error(
              `${input}/${String(cell.key)}/${cell.destination}/stage ${version}/read`,
              { cause },
            ),
          )
        }
        borrowed.push({ version, row: source.collection.get(`a`) })
        if (rows.length === 1) published.push({ version, row: rows[0] })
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
      }
    } finally {
      resources.defer(() => handle?.unmount())
      resources.defer(() => handle?.collection()?.cleanup())
      resources.defer(() => source.collection.cleanup())
    }
  })
  if (failures.length)
    throw new AggregateError(failures, `Selected source fields were lost`)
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
 * that cell's operation. The earlier stage's query is unmounted first. What
 * stays behind is the borrowed source row and the rows that query published,
 * so a later operation that writes through a shared target can damage both.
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
export function expectedSelectedPublicFieldOverlap(
  cell: PublicFieldOverlapCell,
  version: number,
) {
  const source = expectedPublicFieldOverlapSource(version, cell)
  if (isArrayLengthOverlap(cell)) {
    const selected = expectedOverlapArray(cell, version, version)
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
  }
  /** Published rows are live rows (see `LiveQueryDriver.publishesLiveRows`). */
  liveRows?: boolean
}

/**
 * Every host supplies its own source/mount/flush operations. Capture a source
 * reference before mount and after each full write; compare current and retained
 * rows with independent scalar facts at each host cut. A query runtime failure
 * after admission, including a mount that throws before returning a handle, is
 * a recorded observation: the comparison requires readable complete rows. A
 * failed mount is retried after each source update so every scalar stage enters
 * the actual receiving path. It is not discarded as a provider failure.
 *
 * Five checkpoints per stage: `result` (the selected row), `source` (the
 * borrowed row now), `retained` (every borrowed row of an earlier stage),
 * `published` (every row an earlier stage's query selected, which the user may
 * still hold; maintainer decision, Kyle Mathews, 2026-12-18: it keeps what it
 * showed, or, from a host that publishes live rows, follows the current
 * selected row while its query stays mounted; a live row of an unmounted
 * query has no promised value) and
 * `descriptor`. The `descriptor` checkpoint reads the descriptor of the
 * borrowed target after the query ran. Row facts do not include descriptors,
 * so it is the only place where a binding that redefines the borrowed value
 * (for example makes it non-writable) is seen. Where the binding left the row
 * alone it only confirms the premise that the oracle installed, so a pass
 * there is not evidence about production: the reach it declares is a
 * premise, and the calibration that redefines the target is its judged case.
 */
export function runPublicFieldOverlapCell(
  host: PublicFieldOverlapHost,
  cell: PublicFieldOverlapCell,
) {
  return runPublicFieldOverlapStages(host, [cell, cell, cell])
}

// A chain has a cell for each stage. When the cell stays the same from one
// stage to the next the one mounted query stays and takes the write; when it
// changes, the query that applied the old cell is unmounted and a new query
// applies the next cell to the source row the stage writes.
export async function runPublicFieldOverlapStages(
  host: PublicFieldOverlapHost,
  cells: PublicFieldOverlapChain,
) {
  const label = cells.every((cell) => cell === cells[0])
    ? `${host.name}/${cells[0].destination}/${cells[0].operation}/${cells[0].descriptor}`
    : `${host.name}/chain/${cells.map((cell) => `${cell.destination}:${cell.operation}`).join(`>`)}`
  const runtimeFailures: Array<{ stage: number; error: unknown }> = []
  const states = overlapStages.flatMap((stage) => [
    `${stage}:result`,
    `${stage}:source`,
    `${stage}:retained`,
    `${stage}:published`,
    `${stage}:descriptor`,
  ])
  const observedStates = new Set<string>()
  const failures: Array<Error> = []
  const check = (checkpoint: string, compare: () => void) => {
    if (!states.includes(checkpoint))
      throw new Error(`${label}: undeclared checkpoint ${checkpoint}`)
    observedStates.add(checkpoint)
    try {
      oracleAssertion(checkpoint, compare)
    } catch (cause) {
      failures.push(new Error(`${label}/${checkpoint}`, { cause }))
    }
  }
  const resources = new ScenarioLifetime()
  await resources.run(async () => {
    const source = host.makeSource(
      [publicFieldOverlapSource(cells[0], 0)],
      undefined,
      { rowUpdateMode: `full` },
    )
    let handle: ReturnType<PublicFieldOverlapHost[`mount`]> | undefined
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
      // Rows that a stage's query selected: the user may still hold them.
      const published: Array<{
        actual: unknown
        version: number
        cell: PublicFieldOverlapCell
        query: number
      }> = []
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
          // The previous query applied another cell: it must not see a row
          // written for this one.
          if (handle && cell !== cells[version - 1]) {
            const retired = handle
            handle = undefined
            retired.unmount()
            resources.defer(() => retired.collection()?.cleanup())
          }
          try {
            const write = () => {
              source.update(publicFieldOverlapSource(cell, version))
            }
            if (handle) await handle.apply(write)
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
        if (!handle) {
          try {
            query++
            handle = host.mount(buildPublicFieldOverlap(source, cell))
          } catch (error) {
            runtimeErrors.push(error)
          }
        }
        try {
          await handle?.flush()
        } catch (error) {
          runtimeErrors.push(error)
        }
        let rows: unknown
        try {
          rows = handle?.read()
        } catch (error) {
          runtimeErrors.push(error)
        }
        if (Array.isArray(rows) && rows.length === 1)
          published.push({ actual: rows[0], version, cell, query })
        runtimeFailures.push(
          ...runtimeErrors.map((error) => ({ stage: version, error })),
        )
        check(`${version}:result`, () => {
          expect(runtimeErrors, `${label}: query remains readable`).toEqual([])
          expect(Array.isArray(rows), `${label}: complete result array`).toBe(
            true,
          )
          expect(rows, `${label}: complete result`).toHaveLength(1)
          expectRowSnapshot(
            (rows as Array<unknown>)[0],
            expectedSelectedPublicFieldOverlap(cell, version),
            `${label}: selected row`,
          )
        })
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
        })
        check(`${version}:retained`, () => {
          for (const prior of retained)
            expectRowSnapshot(
              prior.actual,
              expectedPublicFieldOverlapSource(prior.version, prior.cell),
              `${label}: retained source ${prior.version}`,
            )
        })
        check(`${version}:published`, () => {
          for (const prior of published)
            if (!host.liveRows)
              expectRowSnapshot(
                prior.actual,
                expectedSelectedPublicFieldOverlap(prior.cell, prior.version),
                `${label}: published row of stage ${prior.version}`,
              )
            else if (prior.query === query)
              expectRowSnapshot(
                prior.actual,
                expectedSelectedPublicFieldOverlap(cell, version),
                `${label}: live published row of stage ${prior.version} follows stage ${version}`,
              )
        })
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
            return
          }
          expect(
            Object.getOwnPropertyDescriptor(current.payload, `value`),
            `${label}: admitted descriptor`,
          ).toMatchObject({
            writable: true,
            enumerable: true,
            configurable: version === 0 || cell.descriptor === `configurable`,
          })
        })
      }
    } finally {
      resources.defer(() => handle?.unmount())
      resources.defer(() => handle?.collection()?.cleanup())
      resources.defer(() => source.collection.cleanup())
    }
    expect(
      states.filter((state) => !observedStates.has(state)),
      label,
    ).toEqual([])
    if (process.env.TANSTACK_DB_ORACLE_STATISTICS === `1`)
      console.info(
        JSON.stringify({
          oracle: `public-field-overlap`,
          host: host.name,
          cells,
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
    if (failures.length)
      throw new AggregateError(
        failures,
        `${label}: projection changed borrowed data or failed`,
      )
  })
}
const LAW = `public field destinations`

// Each destination cell, each overlap cell and each overlap chain is one
// enumerated history for each input form. A cell can hold a symbol key, which is not history data, so
// a history names its cell by index and resolution finds the cell again.
type PublicFieldHistory = {
  input: `callback` | `config`
  family: `destination` | `overlap` | `chain`
  index: number
}
const publicFieldHistoryName = ({
  input,
  family,
  index,
}: PublicFieldHistory) => {
  if (family === `destination`) {
    const cell = publicFieldDestinationCells[index]!
    return `${input}/${String(cell.key)}/${cell.location}/${cell.selection}/${cell.destination}`
  }
  if (family === `chain`)
    return `${input}/chain/${publicFieldOverlapChains[index]!.map((cell) => `${cell.destination}:${cell.operation}`).join(`>`)}`
  const cell = publicFieldOverlapCells[index]!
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
    mount(build) {
      const handle =
        input === `config` ? driver.mountConfig(build) : driver.mount(build)
      return { ...handle, read: () => handle.current().data }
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
  if (family === `chain`) {
    await runPublicFieldOverlapStages(
      overlapHost(driver, input),
      publicFieldOverlapChains[index]!,
    )
    return [input, `chain`]
  }
  await runPublicFieldOverlapCell(
    overlapHost(driver, input),
    publicFieldOverlapCells[index]!,
  )
  return [input, `overlap`]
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
    ...publicFieldOverlapCells.map((_, index): PublicFieldHistory => ({
      input,
      family: `overlap`,
      index,
    })),
    ...publicFieldOverlapChains.map((_, index): PublicFieldHistory => ({
      input,
      family: `chain`,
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
  const replacingRows =
    (
      makeReplace: () => (row: Record<string, unknown>) => object,
    ): (() => LiveQueryDriver) =>
    () => {
      const each = (handle: LiveQueryHandle) => {
        const replace = makeReplace()
        return withResultRows(handle, (row) =>
          replace(row as Record<string, unknown>),
        )
      }
      return {
        ...driver,
        mount: (build) => each(driver.mount(build)),
        mountConfig: (build) => each(driver.mountConfig(build)),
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
  const calibration = (
    name: string,
    history: PublicFieldHistory,
    makeMutant: () => LiveQueryDriver,
  ) => ({
    name,
    law: LAW,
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
    index: publicFieldOverlapCells.findIndex(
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
      statement: `For every source key in the public-field grammar (including __proto__, constructor, prototype, toString and a symbol) and each callback or config input, a nested source spread keeps the enumerable own fields it selects as data at an accepted inherited-name destination (toString, wrapper.toString) at the first row (stage 0) and after each of four full source writes (stages 1 to 4); and for every overlap cell and every chain of overlap cells (a different operation or destination at each stage, applied to the same source row), a nested object literal replaces the field an earlier spread supplied, a dotted alias changes only its path and keeps its siblings, and neither projection writes through a borrowed source object; and for every history, a row that an earlier stage already handed to the framework stays what it was when published after each later source write, or, from a binding that publishes live rows, follows the current selected row while its query stays mounted.`,
      authority: `docs/guides/live-queries.md "Include all user fields" and the Select contract; packages/db/src/query/live/ARCHITECTURE.md public-boundary preservation and pure composition laws; maintainer decision, Kyle Mathews, 2026-12-18: a row already handed to the framework must stay unchanged after later source writes (or, from a binding that publishes live rows, follow the current selected row while its query stays mounted: Solid's stable store rows, accepted design S2 in docs/contributing/oracle-reviews/2026-10-30-solid-native-store-review.md), and the oracle explores the input space as far as it can, so overlap operations also run in chains.`,
      limits: `String values and own undefined, field stages 0 to 4 (the first row and four full source writes) and overlap stages 0 to 2 (the first row and two full source writes); chains are the 28 sequences u, v, u over eight vertices (a dotted write and a nested replacement at each of three destinations, and two array length operations), with a configurable source descriptor, not every sequence of three cells, and the destination grammar does not chain; arbitrary descriptors, descriptor identity, notification-only changes and unsafe authored alias paths are not judged. The descriptor checkpoint is a premise unless a binding redefined the borrowed value.`,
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
            ),
          ]
        : []),
      calibration(
        `a binding drops the fields at the toString destination`,
        destinationHistory(`callback`, `toString`),
        replacingRows(() => (row) => ({ ...row, toString: undefined })),
      ),
      calibration(
        `a binding drops the fields at the toString destination of a config input`,
        destinationHistory(`config`, `toString`),
        replacingRows(() => (row) => ({ ...row, toString: undefined })),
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
      ),
      calibration(
        `a binding keeps the full length of a borrowed array`,
        overlapHistory(`toString`, `dotted-array-length`),
        replacingRows(() => (row) => ({ ...row, toString: [0, 0, 0] })),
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
      ),
      calibration(
        `a binding writes through into the borrowed source row`,
        overlapHistory(`payload`, `dotted-field`),
        touchingSource((row) =>
          Reflect.set(row.payload as object, `value`, `written`),
        ),
      ),
      calibration(
        `a binding redefines the borrowed value as non-writable`,
        overlapHistory(`payload`, `nested-spread`),
        touchingSource((row) =>
          Object.defineProperty(row.payload, `value`, { writable: false }),
        ),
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
      ),
    ],
  })
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
