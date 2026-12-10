/**
 * Receiving witness for distinct-incrementalization-oracle's unique-selection
 * law. The same grammar/model checks public rows after each applied source
 * transaction. Both unordered and ordered live-query Collections must preserve
 * the colliding selections and their independently changing duplicate support.
 * This tests core's public API; framework render scheduling is outside the law.
 */
import { fc } from '@fast-check/vitest'
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { hash } from '../../../db-ivm/src/hashing/hash.js'
import {
  DISTINCT_REACH_STATES,
  checkDistinctSnapshot,
  distinctCollisionValues,
  distinctReachStates,
  distinctRecipe,
  resolveDistinctRecipe,
} from '../../../db-ivm/tests/distinct-incrementalization-oracle.js'
import {
  checkDistinctCampaign,
  driveDistinctChecked,
} from '../../../db-ivm/tests/distinct-property-oracle.js'
import { createCollection } from '../../src/collection/index.js'
import { collectionOptions } from '../../src/client.js'
import { processSource } from '../../src/query/compiler/joins.js'
import { createValueIdentity } from '../../src/query/equality-value-identity.js'
import { collectExternalRefsFromQuery } from '../../src/query/builder/includes-builder.js'
import {
  Query,
  add,
  coalesce,
  compileQuery,
  createLiveQueryCollection,
  eq,
  toArray,
} from '../../src/query/index.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import {
  CollectionRef,
  DescriptorRef,
  Func,
  PropRef,
  QueryRef,
  UnionAll,
  UnionFrom,
  Value,
  collectCollectionSources,
  createResidualWhere,
} from '../../src/query/ir.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import {
  CollectionInputNotFoundError,
  JoinCollectionNotFoundError,
  QueryCompilationError,
  UnsupportedFromTypeError,
  UnsupportedJoinSourceTypeError,
} from '../../src/errors.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import errorSites from '../fixtures/error-site-messages.json'
import type {
  DistinctHistory,
  DistinctRecipe,
  DistinctValue,
} from '../../../db-ivm/tests/distinct-incrementalization-oracle.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { QueryIR } from '../../src/query/ir.js'
import type {
  GeneratedHistories,
  Observation,
  OraclePropertyOptions,
} from '../oracle-config.js'

const values = distinctCollisionValues(hash)

/**
 * Dependency discovery exports the refs that the current query does not bind.
 * A bound whole-source capture is a dependency too. Unbound refs use declared
 * namespace names; the unbound `$selected` result namespace is query-local.
 * Duplicate uses export one dependency. Authority: ARCHITECTURE.md, Identity
 * and Route-context transport. This direct static-analysis receiver checks
 * discovery, while the context owner checks transport through public rows.
 *
 * The grammar places one authored external ref beside a local ref, repeats
 * the external use, and varies the enclosing expression/source boundary.
 * The model knows the authored external ref before any IR is constructed.
 * It performs no IR walk, scope lookup, or production classification.
 */
const externalReferencePlaces = [
  `where`,
  `residual where`,
  `join`,
  `group`,
  `having`,
  `residual having`,
  `order`,
  `select`,
  `from query-ref`,
  `joined query-ref`,
  `source union`,
  `result union`,
] as const
const externalReferenceModes = [
  `bound field`,
  `path-only field`,
  `bound whole`,
] as const
type ExternalReferenceHistory = {
  place: (typeof externalReferencePlaces)[number]
  mode: (typeof externalReferenceModes)[number]
  id: number
  field: string
}
const externalReferenceState = ({
  place,
  mode,
}: Pick<ExternalReferenceHistory, `place` | `mode`>) => `${place}, ${mode}`
const externalReferenceCells = externalReferencePlaces.flatMap((place) =>
  externalReferenceModes.map((mode) => ({ place, mode })),
)
const requiredExternalReference = new WeakMap<
  ExternalReferenceHistory,
  string
>()
const externalReferenceLaw = `Dependency discovery retains every external field or bound whole-source reference across expression and recursive source boundaries, excludes local references, and removes duplicate uses.`

oracleProperty({
  id: `query.compiler-external-references`,
  law: {
    statement: externalReferenceLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and Route-context transport; docs/guides/live-queries.md, Ordering by SELECT Fields.`,
    limits: `Direct collectExternalRefsFromQuery receiver over authored IR declarations. Bound fields, unbound namespaced fields and bound whole sources; twelve expression/source boundaries. This observes the dependency list, not query execution, scope admission or provider behavior.`,
  },
  owns: [`src/query/builder/includes-builder.ts#collectExternalRefsFromQuery`],
  histories: {
    arbitrary: fc.record({
      place: fc.constantFrom(...externalReferencePlaces),
      mode: fc.constantFrom(...externalReferenceModes),
      id: fc.integer({ min: 1, max: 100 }),
      field: fc.constantFrom<string>(`value`, ``, `a.b`, `constructor`),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: externalReferenceCells.map(externalReferenceState),
    constructed: externalReferenceCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${externalReferenceState(cell)}/${index}`,
        enters: [externalReferenceState(cell)],
        build(sample: ExternalReferenceHistory) {
          const history = { ...sample, ...cell }
          requiredExternalReference.set(history, externalReferenceState(cell))
          return history
        },
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredExternalReference.get(history),
  }),
  model({ mode, id, field }) {
    return [
      {
        binding: mode === `path-only field` ? null : `ancestor-${id}`,
        path:
          mode === `bound whole` ? [`parent-${id}`] : [`parent-${id}`, field],
      },
    ]
  },
  async driver(history, observe) {
    const { place, mode, id, field } = history
    const collection = createCollection(
      mockSyncCollectionOptions({
        id: `external-reference-${id}`,
        getKey: (row: { id: number }) => row.id,
        initialData: [],
      }),
    )
    await withOracleCleanup(() => {
      const external = new PropRef(
        mode === `bound whole` ? [`parent-${id}`] : [`parent-${id}`, field],
        undefined,
        mode === `path-only field` ? undefined : `ancestor-${id}`,
      )
      const leaf = (alias: string) =>
        getQueryIR(new Query().from({ [alias]: collection }))
      const expression = (query: QueryIR) => {
        if (query.from.type !== `collectionRef`)
          throw new Error(`Expected a leaf source`)
        const local = new PropRef(
          [query.from.alias, `id`],
          undefined,
          mode === `path-only field` ? undefined : query.from.bindingId,
        )
        return new Func<boolean>(`eq`, [
          new Func(`coalesce`, [external, external, local]),
          new Value(0),
        ])
      }
      const query = leaf(`local`)
      if (query.from.type !== `collectionRef`)
        throw new Error(`Expected a root source`)
      const localId = new PropRef(
        [`local`, `id`],
        undefined,
        mode === `path-only field` ? undefined : query.from.bindingId,
      )
      const nested = () => {
        const inner = leaf(`inner`)
        inner.where = [expression(inner)]
        return inner
      }
      switch (place) {
        case `where`:
          query.where = [expression(query)]
          break
        case `residual where`:
          query.where = [{ expression: expression(query), residual: true }]
          break
        case `join`: {
          const joined = new QueryRef(leaf(`joined-leaf`), `joined`)
          const joinedId = new PropRef(
            [`joined`, `id`],
            undefined,
            mode === `path-only field` ? undefined : joined.bindingId,
          )
          query.join = [
            {
              type: `inner`,
              from: joined,
              on: new Func<boolean>(`eq`, [
                expression(query).args[0]!,
                joinedId,
              ]),
            },
          ]
          break
        }
        case `group`:
          query.groupBy = [expression(query)]
          break
        case `having`:
        case `residual having`:
          query.having = [
            place === `having`
              ? expression(query)
              : { expression: expression(query), residual: true },
          ]
          break
        case `order`:
          query.orderBy = [
            {
              expression: new Func(`add`, [
                expression(query),
                new PropRef([`$selected`, `computed`]),
              ]),
              compareOptions: { direction: `asc`, nulls: `first` },
            },
          ]
          break
        case `select`:
          query.select = { nested: { value: expression(query) } }
          break
        case `from query-ref`:
          query.from = new QueryRef(nested(), `wrapper`)
          break
        case `joined query-ref`: {
          const joined = new QueryRef(nested(), `joined`)
          const joinedId = new PropRef(
            [`joined`, `id`],
            undefined,
            mode === `path-only field` ? undefined : joined.bindingId,
          )
          query.join = [
            {
              type: `inner`,
              from: joined,
              on: new Func<boolean>(`eq`, [localId, joinedId]),
            },
          ]
          break
        }
        case `source union`:
          query.from = new UnionFrom([
            new QueryRef(nested(), `branch`),
            new QueryRef(leaf(`plain`), `other`),
          ])
          break
        case `result union`:
          query.from = new UnionAll([nested(), leaf(`plain`)])
          // A result-union field is an unbound single-segment ref, rather
          // than a source namespace or an external whole-source capture.
          query.orderBy = [
            {
              expression: new PropRef([`id`]),
              compareOptions: { direction: `asc`, nulls: `first` },
            },
          ]
          break
      }
      try {
        observe(
          `dependencies`,
          collectExternalRefsFromQuery(query)
            .map((ref) => ({ binding: ref.bindingId ?? null, path: ref.path }))
            .sort((left, right) =>
              JSON.stringify(left).localeCompare(JSON.stringify(right)),
            ),
        )
      } catch (error) {
        observe(`dependencies`, {
          error: error instanceof Error ? error.message : error,
        })
      }
      observe(`reach`, externalReferenceState(history))
    }, [() => collection.cleanup()])
  },
  check(history, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `dependencies`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `dependencies`,
        `The declared external dependency list changed.`,
        externalReferenceLaw,
        { actual, expected },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (history.requiredState ?? externalReferenceState(history)),
    )
      ? pass
      : violation(
          `reach`,
          `The constructed dependency boundary was not reached.`,
          externalReferenceLaw,
        )
  },
  calibrations: externalReferenceCells.flatMap((cell) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${externalReferenceState(cell)}/${index} rejects missing constructed reach`,
      law: externalReferenceLaw,
      history: { constructed: `${externalReferenceState(cell)}/${index}` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ),
})

/**
 * A source compiler accepts a concrete source only with its declared input.
 * An unbound descriptor or unsupported source kind fails at this boundary,
 * before it installs an alias binding. Authority: the compiler error catalog,
 * descriptor binding contract, and AGENTS.md's invariant admission rule.
 *
 * These are deliberate collaborator faults, not legal query syntax. A real
 * Collection and D2 input provide the healthy control. The model needs only
 * the fault, source role, and authored alias; it neither compiles nor traverses
 * a query. Recursive transport and provider readiness have separate owners.
 */
const sourceBoundaryFaults = [
  `present`,
  `missing input`,
  `descriptor`,
  `unsupported`,
] as const
type SourceBoundaryHistory = {
  fault: (typeof sourceBoundaryFaults)[number]
  kind: `from` | `join`
  alias: `source` | ``
  id: number
}
const sourceBoundaryState = ({
  fault,
  kind,
  alias,
}: Omit<SourceBoundaryHistory, `id`>) =>
  `${kind}, ${alias === `` ? `empty alias` : alias}, ${fault}`
const sourceBoundaryCells = ([`from`, `join`] as const).flatMap((kind) =>
  ([`source`, ``] as const).flatMap((alias) =>
    sourceBoundaryFaults.map((fault) => ({ kind, alias, fault })),
  ),
)
const requiredSourceBoundary = new WeakMap<SourceBoundaryHistory, string>()
const sourceBoundaryLaw = `Source compilation requires its concrete input, rejects unbound descriptors and unsupported source kinds, and installs no alias binding after rejection.`

oracleProperty({
  id: `query.compiler-source-boundary`,
  law: {
    statement: sourceBoundaryLaw,
    authority: `CollectionInputNotFoundError, UnsupportedFromTypeError and UnsupportedJoinSourceTypeError in the public error catalog; the DbClient descriptor binding contract; AGENTS.md, Separate Valid Edge Cases from Contract Contradictions.`,
    limits: `Direct processSource receiving boundary, concrete/descriptor/unsupported source declarations, present/absent D2 input, FROM/JOIN roles, and ordinary/empty aliases. No recursive source, parent route, real provider, or publication claim.`,
  },
  owns: [`src/query/compiler/joins.ts#processSource`],
  histories: {
    arbitrary: fc.record({
      fault: fc.constantFrom(...sourceBoundaryFaults),
      kind: fc.constantFrom(`from` as const, `join` as const),
      alias: fc.constantFrom(`source` as const, `` as const),
      id: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: sourceBoundaryCells.map(sourceBoundaryState),
    constructed: sourceBoundaryCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${sourceBoundaryState(cell)}/${index}`,
        enters: [sourceBoundaryState(cell)],
        build(sample: SourceBoundaryHistory) {
          const history = { ...sample, ...cell }
          requiredSourceBoundary.set(history, sourceBoundaryState(cell))
          return history
        },
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredSourceBoundary.get(history),
  }),
  model({ fault, kind, alias, id }) {
    const message =
      fault === `unsupported`
        ? kind === `from`
          ? `Unsupported FROM type: unsupported`
          : `Unsupported join source type: unsupported`
        : fault === `descriptor`
          ? `Collection descriptor "${alias}" requires a DbClient when the query is consumed. Bind the query through a client-aware API or use a concrete Collection.`
          : `Input for alias "${alias}" (collection "source-boundary-${id}") not found in inputs map. Available keys: unrelated`
    return fault === `present`
      ? {
          result: { alias, collectionId: `source-boundary-${id}`, input: true },
          bindings: [[alias, `source-boundary-${id}`]],
        }
      : {
          result: {
            message,
            error:
              fault === `unsupported`
                ? `unsupported ${kind}`
                : fault === `descriptor`
                  ? `unbound descriptor`
                  : `missing input`,
          },
          bindings: [],
        }
  },
  async driver(history, observe) {
    const { fault, kind, alias, id } = history
    const options = mockSyncCollectionOptions({
      id: `source-boundary-${id}`,
      getKey: (row: { id: number }) => row.id,
      initialData: [],
    })
    const collection = createCollection(options)
    await withOracleCleanup(() => {
      const graph = new D2()
      const input = graph.newInput<[number, { id: number }]>()
      const query = getQueryIR(new Query().from({ [alias]: collection }))
      if (query.from.type !== `collectionRef`)
        throw new Error(`Expected a concrete source fixture`)
      const source =
        fault === `descriptor`
          ? new DescriptorRef(collectionOptions(options), alias)
          : query.from
      if (fault === `unsupported`)
        Object.assign(source, { type: `unsupported` })
      const bindings: Record<string, string> = Object.create(null)
      let result: unknown
      try {
        const compiled = processSource(
          source,
          fault === `missing input`
            ? { unrelated: input }
            : { [query.from.sourceId]: input },
          new WeakMap(),
          () => {
            throw new Error(`A concrete source must not compile a subquery`)
          },
          bindings,
          Object.create(null),
          new Map(),
          createValueIdentity(),
          kind,
        )
        result = {
          alias: compiled.alias,
          collectionId: compiled.collectionId,
          input: compiled.input === input,
        }
      } catch (error) {
        result =
          error instanceof CollectionInputNotFoundError
            ? `missing input`
            : error instanceof UnsupportedFromTypeError
              ? `unsupported from`
              : error instanceof UnsupportedJoinSourceTypeError
                ? `unsupported join`
                : error instanceof Error &&
                    error.message.includes(`requires a DbClient`)
                  ? `unbound descriptor`
                  : {
                      unexpected:
                        error instanceof Error ? error.message : error,
                    }
        if (typeof result === `string` && error instanceof Error)
          result = { message: error.message, error: result }
      }
      observe(`source boundary`, { result, bindings: Object.entries(bindings) })
      observe(`reach`, sourceBoundaryState(history))
    }, [() => collection.cleanup()])
  },
  check(history, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `source boundary`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `source boundary`,
        `Source admission or binding installation disagreed with the invariant.`,
        sourceBoundaryLaw,
        { actual, expected },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (history.requiredState ?? sourceBoundaryState(history)),
    )
      ? pass
      : violation(
          `reach`,
          `The source fault did not enter its declared boundary.`,
          sourceBoundaryLaw,
        )
  },
  calibrations: sourceBoundaryCells.flatMap((cell) =>
    Array.from({ length: 5 }, (_, index) => ({
      name:
        index === 0
          ? `${sourceBoundaryState(cell)} rejects missing constructed reach`
          : `${sourceBoundaryState(cell)}/${index} rejects missing constructed reach`,
      law: sourceBoundaryLaw,
      history: { constructed: `${sourceBoundaryState(cell)}/${index}` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ),
})

/**
 * Admission follows the public builder contracts. DISTINCT requires an
 * authored projection, finite windows require ordering, and functional
 * projections return data rather than query-construction values. A JavaScript
 * caller can hide a construction value behind unknown, so runtime admission
 * must enforce that last promise when the first rows execute the callback.
 */
const admissionForms = [
  `distinct with projection`,
  `distinct without projection`,
  `ordered limit`,
  `unordered limit`,
  `functional data`,
  `functional expression`,
  `union distinct aliases`,
  `union repeated alias`,
  `empty source union`,
  `empty result union`,
  `empty reference path`,
  `unordered findOne zero limit`,
  `unordered findOne finite limit`,
  `unordered findOne offset`,
] as const
type AdmissionHistory = {
  form: (typeof admissionForms)[number]
  value: number
}
const requiredAdmissionForm = new WeakMap<AdmissionHistory, string>()
const admissionLaw = `Query admission requires a projection for DISTINCT, ordering for an ordinary finite window or offset, data values from a functional SELECT, nonempty unions, distinct branch aliases, and a namespace in a namespaced reference path.`

oracleProperty({
  id: `query.compiler-admission`,
  law: {
    statement: admissionLaw,
    authority: `The public DISTINCT and ordering contracts in docs/guides/live-queries.md, the fn.select contract in query/builder/index.ts, and EmptyReferencePathError for a namespaced reference with no source namespace. An empty-string namespace remains a source name.`,
    limits: `One eager row, zero/one fixed findOne limits, a finite window of one, functional data/expression results, two union branches, fault-injected empty union declarations, and an empty namespaced reference path. Observes construction and preload together.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/compiler/index.ts#processUnionAll`,
    `src/query/compiler/evaluators.ts#compileRef`,
  ],
  histories: {
    arbitrary: fc.record({
      form: fc.constantFrom(...admissionForms),
      value: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: admissionForms,
    constructed: admissionForms.flatMap((form) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${form}/${index}`,
        enters: [form],
        build: (sample: AdmissionHistory) => {
          const history = { ...sample, form }
          requiredAdmissionForm.set(history, form)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    return { ...history, requiredForm: requiredAdmissionForm.get(history) }
  },
  model({ form }) {
    const accepted =
      form === `distinct with projection` ||
      form === `ordered limit` ||
      form === `functional data` ||
      form === `union distinct aliases` ||
      form === `unordered findOne zero limit` ||
      form === `unordered findOne finite limit`
    return {
      accepted,
      failure: accepted
        ? null
        : form === `union repeated alias`
          ? `duplicate union alias`
          : `query compilation`,
    }
  },
  async driver({ form, value }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `compiler-admission-source`,
        getKey: (row: { id: number; value: number }) => row.id,
        initialData: [{ id: 1, value }],
      }),
    )
    let live:
      | {
          preload: () => Promise<void>
          cleanup: () => Promise<void>
        }
      | undefined
    try {
      try {
        if (form === `empty source union` || form === `empty result union`) {
          // The low-level compiler admits constructed IR. A Collection builder
          // needs its first source before it calls that compiler, so it cannot
          // supply this invariant witness of an empty source declaration.
          const selected = getQueryIR(
            new Query().from({ row: source }).select(() => ({ id: 1, value })),
          )
          selected.from =
            form === `empty source union` ? new UnionFrom([]) : new UnionAll([])
          const graph = new D2()
          const input =
            graph.newInput<[number, { id: number; value: number }]>()
          compileQuery(
            selected,
            { row: input },
            { [source.id]: source },
            {},
            {},
            new Set(),
            {},
            () => {},
          )
        } else {
          live = createLiveQueryCollection((q) => {
            const rows = q.from({ row: source })
            switch (form) {
              case `union distinct aliases`:
              case `union repeated alias`: {
                const left = q
                  .from({ left: source })
                  .select(({ left }) => ({ id: left.id, value: left.value }))
                const right = q
                  .from({ right: source })
                  .select(({ right }) => ({ id: right.id, value: right.value }))
                return q.unionAll(
                  left,
                  form === `union repeated alias` ? left : right,
                )
              }
              case `unordered findOne offset`:
                return rows.offset(1).findOne()
              case `unordered findOne zero limit`:
              case `unordered findOne finite limit`:
                return rows
                  .limit(form === `unordered findOne zero limit` ? 0 : 1)
                  .findOne()
              case `distinct with projection`:
                return rows
                  .select(({ row }) => ({ id: row.id, value: row.value }))
                  .distinct()
              case `distinct without projection`:
                return rows.distinct()
              case `empty reference path`:
                return rows.select(() => ({ value: new PropRef([]) }))
              case `ordered limit`:
                return rows.orderBy(({ row }) => row.id).limit(1)
              case `unordered limit`:
                return rows.limit(1)
              case `functional data`:
              case `functional expression`:
                return rows.fn.select(({ row }) => {
                  const projected: unknown =
                    form === `functional data`
                      ? row.value
                      : eq(row.value, value)
                  return { id: row.id, value: projected }
                })
            }
          })
          await live.preload()
        }
        observe(`admission`, { accepted: true, failure: null })
      } catch (error) {
        observe(
          `admission error`,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { name: `unknown` },
        )
        observe(`admission`, {
          accepted: false,
          failure:
            error instanceof QueryCompilationError
              ? `query compilation`
              : error instanceof Error &&
                  /Duplicate source alias/.test(error.message)
                ? `duplicate union alias`
                : `unexpected failure`,
        })
      }
      observe(`reach`, form)
    } finally {
      await live?.cleanup()
      await source.cleanup()
    }
  },
  check({ form, requiredForm }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `admission`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === (requiredForm ?? form),
      )
      ? pass
      : violation(
          `admission`,
          `Query admission disagreed with the builder contract.`,
          admissionLaw,
          { expected, actual },
        )
  },
  calibrations: admissionForms.flatMap((form) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${form}/${index}: rejects missing admission reach`,
      law: admissionLaw,
      history: { constructed: `${form}/${index}` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
  ),
})

/** A repeated result-union alias must fail at the synchronous compiler
 * boundary. The frozen site text and the error-code format supply the model.
 * Only the compile call runs with the chosen environment or without process.
 */
const unionAliasDiagnosticModes = [
  `development`,
  `production`,
  `processless`,
] as const
type UnionAliasDiagnosticHistory = {
  mode: (typeof unionAliasDiagnosticModes)[number]
  alias: string
  id: number
}
const requiredUnionAliasDiagnostic = new WeakMap<
  UnionAliasDiagnosticHistory,
  UnionAliasDiagnosticHistory[`mode`]
>()
const unionAliasDiagnosticLaw = `A duplicate result-union alias throws the documented Error 132. The production and process-less modes carry the alias in the code line.`

oracleProperty({
  id: `query.result-union-alias-diagnostics`,
  law: {
    statement: unionAliasDiagnosticLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and law 1, and the documented diagnostic at docs/errors.md#error-132.`,
    limits: `Synchronous exported compilation of two result branches with the same alias. One controlled Collection supplies both branch declarations. Exercises ordinary, empty, quoted, and multiline names, and simulates a missing process global for the compile call.`,
  },
  owns: [`src/query/compiler/index.ts#processUnionAll`],
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(...unionAliasDiagnosticModes),
      alias: fc.constantFrom(`branch`, ``, `quoted"branch`, `line\nbreak`),
      id: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [132],
    states: unionAliasDiagnosticModes,
    constructed: unionAliasDiagnosticModes.flatMap((mode) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${mode}/${index}`,
        enters: [mode],
        build(sample: UnionAliasDiagnosticHistory) {
          const history = { ...sample, mode }
          requiredUnionAliasDiagnostic.set(history, mode)
          return history
        },
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    required: requiredUnionAliasDiagnostic.get(history) ?? history.mode,
  }),
  model({ mode, alias }) {
    return {
      errorClass: `Error`,
      message:
        mode === `development`
          ? errorSites[132].template.replace(`\${source.alias}`, () => alias)
          : `TanStack DB error 132 (alias=${JSON.stringify(alias)}): https://tanstack.com/db/latest/docs/errors#error-132`,
    }
  },
  async driver({ mode, alias, id }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `union-alias-diagnostics-${id}`,
        initialData: [{ id }],
        getKey: (row) => row.id,
      }),
    )
    await withOracleCleanup(() => {
      const q = new Query()
      const branch = q.from({ [alias]: source }).select(() => ({ id }))
      const query = getQueryIR(q.unionAll(branch, branch))
      const graph = new D2()
      const inputs = Object.fromEntries(
        collectCollectionSources(query).map(({ sourceId }) => [
          sourceId,
          graph.newInput<[number, { id: number }]>(),
        ]),
      )
      const runtimeProcess = process
      const previousEnv = runtimeProcess.env.NODE_ENV
      const processDescriptor = Object.getOwnPropertyDescriptor(
        globalThis,
        `process`,
      )
      let observedMode: string | undefined
      let diagnostic: { errorClass: string; message: string } | undefined
      try {
        if (mode === `processless`) {
          if (
            !processDescriptor ||
            !Reflect.deleteProperty(globalThis, `process`)
          )
            throw new Error(`The fixture could not remove the process global`)
        } else {
          Reflect.set(runtimeProcess.env, `NODE_ENV`, mode)
        }
        observedMode =
          typeof process === `undefined` ? `processless` : process.env.NODE_ENV
        try {
          compileQuery(
            query,
            inputs,
            { [source.id]: source },
            {},
            {},
            new Set(),
            {},
            () => {},
          )
        } catch (error) {
          diagnostic =
            error instanceof Error
              ? { errorClass: error.constructor.name, message: error.message }
              : { errorClass: typeof error, message: String(error) }
        }
      } finally {
        if (mode === `processless` && processDescriptor)
          Object.defineProperty(globalThis, `process`, processDescriptor)
        else if (previousEnv === undefined)
          Reflect.deleteProperty(runtimeProcess.env, `NODE_ENV`)
        else Reflect.set(runtimeProcess.env, `NODE_ENV`, previousEnv)
      }
      observe(`diagnostic`, diagnostic)
      observe(`reach`, observedMode)
    }, [() => source.cleanup()])
  },
  check({ required }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `diagnostic`,
    )?.value
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === required,
    ) && JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `diagnostic`,
          `Duplicate alias rejection lost its documented diagnostic.`,
          unionAliasDiagnosticLaw,
          { expected, actual },
        )
  },
  calibrations: unionAliasDiagnosticModes.map((mode) => ({
    name: `rejects a missing ${mode} diagnostic`,
    law: unionAliasDiagnosticLaw,
    history: { constructed: `${mode}/0` },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `diagnostic`),
  })),
})

/**
 * An exported source predicate retains the source's declared same-source
 * numeric WHERE conjunction. A synthetic wrapper may hold only the ordinary
 * part of a predicate; it must not overwrite the parent's residual restriction.
 * An authored QueryRef instead exports its own source predicate, regardless of
 * whether its result alias repeats the source alias. CompilationResult's
 * sourceWhereClauses contract owns this distinction. No IR shape equality or
 * optimal remote acquisition is prescribed.
 *
 * The independent model admits only the middle of three adjacent numbers.
 * A small independent expression evaluator observes which authored provider
 * rows the compiled predicate admits. The graph drain also checks the rows;
 * correct final filtering cannot conceal an acquisition predicate widened by
 * an overwrite. Raw residual WHERE is legal compiler input, including plans
 * that have already passed through optimization. This is a compiler receiving
 * witness, not a claim that a real provider accepts these expressions.
 */
const sourcePredicateForms = [
  `optimizer wrapper`,
  `same alias QueryRef`,
  `renamed QueryRef`,
] as const
type SourcePredicateHistory = {
  form: (typeof sourcePredicateForms)[number]
  residual: `upper` | `lower`
  key: number
}
const sourcePredicateState = ({ form, residual }: SourcePredicateHistory) =>
  `${form}/${residual} residual`
const sourcePredicateCells = sourcePredicateForms.flatMap((form) =>
  ([`upper`, `lower`] as const).map((residual) => ({ form, residual })),
)
const requiredSourcePredicate = new WeakMap<SourcePredicateHistory, string>()
const sourcePredicateLaw = `The exported source predicate retains the source's declared same-source numeric WHERE conjunction, including residual WHERE, across optimizer and authored QueryRef boundaries.`

oracleProperty({
  id: `query.compiler-source-predicates`,
  law: {
    statement: sourcePredicateLaw,
    authority: `CompilationResult.sourceWhereClauses in compiler/index.ts; optimizer.ts distinguishes residual WHERE from pushdown. The architecture's physical-planning boundary distinguishes source restrictions from final graph filtering.`,
    limits: `One numeric source, three adjacent candidate rows, complementary inclusive bounds, and one residual bound. Exported compileQuery through a synthetic join pushdown wrapper or an authored same/renamed QueryRef; observes predicate admission and weighted rows at initial graph drain. No real provider, framework, temporal or arbitrary expression claim.`,
  },
  owns: [`src/query/compiler/joins.ts#processSource`],
  histories: {
    arbitrary: fc.record({
      form: fc.constantFrom(...sourcePredicateForms),
      residual: fc.constantFrom(`upper` as const, `lower` as const),
      key: fc.integer({ min: -20, max: 20 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: sourcePredicateCells.map((cell) =>
      sourcePredicateState({ ...cell, key: 0 }),
    ),
    constructed: sourcePredicateCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${sourcePredicateState({ ...cell, key: 0 })}/${index}`,
        enters: [sourcePredicateState({ ...cell, key: 0 })],
        build(sample: SourcePredicateHistory) {
          const history = { ...sample, ...cell }
          requiredSourcePredicate.set(history, sourcePredicateState(history))
          return history
        },
      })),
    ),
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredSourcePredicate.get(history),
  }),
  model: ({ key }) => ({
    eligible: [1],
    rows: [{ id: 1, n: key, weight: 1 }],
  }),
  async driver(history, observe) {
    const { key, form, residual } = history
    type Row = { id: number; n: number }
    const rows = [-1, 0, 1].map((offset, id) => ({ id, n: key + offset }))
    const source = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `source-predicate`,
        getKey: (row) => row.id,
        initialData: rows,
      }),
    )
    const peer = createCollection(
      mockSyncCollectionOptions<Row>({
        id: `source-predicate-peer`,
        getKey: (row) => row.id,
        initialData: [{ id: 9, n: key }],
      }),
    )
    await withOracleCleanup(async () => {
      try {
        const leaf = new CollectionRef(source, `child`)
        const ref = () => new PropRef([`child`, `n`])
        const lower = new Func<boolean>(`gte`, [ref(), new Value(key)])
        const upper = new Func<boolean>(`lte`, [ref(), new Value(key)])
        const child: QueryIR = {
          from: leaf,
          where: [
            residual === `upper` ? lower : upper,
            createResidualWhere(residual === `upper` ? upper : lower),
          ],
          select: {
            id: new PropRef([`child`, `id`]),
            n: ref(),
          },
        }
        const alias = form === `renamed QueryRef` ? `selected` : `child`
        const query: QueryIR =
          form === `optimizer wrapper`
            ? {
                ...child,
                join: [
                  {
                    type: `inner`,
                    from: new CollectionRef(peer, `peer`),
                    on: new Func(`eq`, [ref(), new PropRef([`peer`, `n`])]),
                  },
                ],
              }
            : {
                from: new QueryRef(child, alias),
                select: {
                  id: new PropRef([alias, `id`]),
                  n: new PropRef([alias, `n`]),
                },
              }
        const graph = new D2()
        const childInput = graph.newInput<[number, Row]>()
        const peerInput = graph.newInput<[number, Row]>()
        const compiled = compileQuery(
          query,
          Object.fromEntries(
            collectCollectionSources(query).map((entry) => [
              entry.sourceId,
              entry.collection.id === source.id ? childInput : peerInput,
            ]),
          ),
          { [source.id]: source, [peer.id]: peer },
          {},
          {},
          new Set(),
          {},
          () => {},
        )
        const predicate = compiled.sourceWhereClauses.get(leaf.sourceId)
        const actual = new Map<string, Row & { weight: number }>()
        compiled.pipeline.pipe(
          output((message) => {
            for (const [[, [row]], weight] of message.getInner()) {
              const identity = JSON.stringify([row.id, row.n])
              const support = (actual.get(identity)?.weight ?? 0) + weight
              if (support === 0) actual.delete(identity)
              else
                actual.set(identity, { id: row.id, n: row.n, weight: support })
            }
          }),
        )
        graph.finalize()
        childInput.sendData(new MultiSet(rows.map((row) => [[row.id, row], 1])))
        peerInput.sendData(new MultiSet([[[9, { id: 9, n: key }], 1]]))
        graph.run()
        observe(`source predicate`, {
          eligible: rows
            .filter(
              (row) =>
                !predicate ||
                evaluateReferenceExpression(predicate, { child: row }) === true,
            )
            .map((row) => row.id),
          rows: [...actual.values()].sort((left, right) => left.id - right.id),
        })
        if (predicate) observe(`reach`, sourcePredicateState(history))
      } catch (error) {
        observe(
          `failure`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }, [() => source.cleanup(), () => peer.cleanup()])
  },
  check(history, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `source predicate`,
    )?.value
    const failure = trace.find(({ checkpoint }) => checkpoint === `failure`)
    return !failure &&
      JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === (history.requiredState ?? sourcePredicateState(history)),
      )
      ? pass
      : violation(
          `source predicate`,
          `A source restriction was omitted or overwritten.`,
          sourcePredicateLaw,
          { actual: failure?.value ?? actual, expected },
        )
  },
  calibrations: [
    ...sourcePredicateCells.flatMap((cell) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${sourcePredicateState({ ...cell, key: 0 })}/${index}: rejects missing receiver`,
        law: sourcePredicateLaw,
        history: {
          constructed: `${sourcePredicateState({ ...cell, key: 0 })}/${index}`,
        },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    {
      name: `rejects a widened source predicate despite correct final rows`,
      law: sourcePredicateLaw,
      history: { constructed: `optimizer wrapper/upper residual/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `source predicate`
            ? {
                ...entry,
                value: {
                  ...(entry.value as { rows: unknown }),
                  eligible: [0, 1, 2],
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * The exported compiler promises source bindings as well as a row pipeline.
 * CompilationResult documents alias-to-Collection bindings and one-hop
 * QueryRef remapping. A union must retain these bindings from every branch.
 * The model follows the authored lexical declarations, without reading the
 * optimizer or reproducing its classification. Extra optimizer bindings are
 * permitted; every authored leaf and wrapper must still resolve correctly.
 * Aliases are names, including the empty name and names inherited by ordinary
 * JavaScript objects. Source names do not become SELECT output paths: each
 * branch explicitly projects safe fields. The public builder accepts those
 * sources; its Collection receiver supplies a second row observation.
 *
 * The grammar changes one branch's leaf or outer-wrapper alias, keeps the other
 * branch distinct, and places zero to two QueryRefs above each leaf. A Map records the
 * authored declarations. It cannot drop an inherited property name or treat
 * an empty name as absence. After compilation, the exported receiver checks
 * own bindings and accumulates every weighted row at two graph drains. The
 * builder receiver checks the same rows after preload and an applied update.
 * These are eager, synchronous source cuts, not provider or host scheduling
 * claims. Neither receiver prescribes optimizer-created bindings.
 */
const bindingNames = [
  `ordinary`,
  `__proto__`,
  `constructor`,
  `toString`,
  ``,
] as const
type SourceBindingHistory = {
  depth: 0 | 1 | 2
  suffix: number
  name: (typeof bindingNames)[number]
  placement: `leaf` | `wrapper` | `shared leaf union`
}
const bindingDepths = [0, 1, 2] as const
const bindingReceivers = [`exported compiler`, `builder Collection`] as const
const bindingLaw = `Union compilation retains each accepted branch's source Collection bindings, flattened subquery alias bindings and projected rows, including empty and inherited-property source names.`
const requiredBindingStates = new WeakMap<SourceBindingHistory, Array<string>>()
const bindingLeaf = (history: SourceBindingHistory, branch: number) =>
  history.placement === `shared leaf union`
    ? history.name === `ordinary`
      ? `shared_${history.suffix}`
      : history.name
    : branch === 0 &&
        history.placement === `leaf` &&
        history.name !== `ordinary`
      ? history.name
      : `leaf${branch}_${history.suffix}`
const bindingWrapper = (
  history: SourceBindingHistory,
  branch: number,
  level: number,
) =>
  branch === 0 &&
  history.placement === `wrapper` &&
  level === history.depth - 1 &&
  history.name !== `ordinary`
    ? history.name
    : `scope${branch}_${level}_${history.suffix}`
const bindingState = (
  name: SourceBindingHistory[`name`],
  depth: number,
  receiver: (typeof bindingReceivers)[number],
  placement: SourceBindingHistory[`placement`] = `leaf`,
) =>
  `${receiver}: ${name || `empty`}${placement === `wrapper` ? ` wrapper` : placement === `shared leaf union` ? ` shared leaf union` : ``} at depth ${depth}`
const bindingCases = bindingNames.flatMap((name) =>
  bindingDepths.flatMap((depth) =>
    (depth === 0
      ? [`leaf` as const]
      : [`leaf` as const, `wrapper` as const, `shared leaf union` as const]
    ).map((placement) => ({ name, depth, placement })),
  ),
)
const bindingCaseName = ({
  name,
  depth,
  placement,
}: Pick<SourceBindingHistory, `name` | `depth` | `placement`>) =>
  `${name || `empty`}${placement === `wrapper` ? ` wrapper` : placement === `shared leaf union` ? ` shared leaf union` : ``} depth ${depth}`
type BindingSourceRow = { id: number; value: number }
type BindingSelectedRow = BindingSourceRow & { branch: number }
type BindingRowObservation = BindingSelectedRow & { weight: number }
const sortBindingRows = (rows: Array<BindingRowObservation>) =>
  rows.sort(
    (left, right) =>
      left.branch - right.branch ||
      left.id - right.id ||
      left.value - right.value ||
      left.weight - right.weight,
  )

oracleProperty({
  id: `query.compiler-source-bindings`,
  law: {
    statement: bindingLaw,
    authority: `The exported CompilationResult interface documents aliasToCollectionId and flattened aliasRemapping in src/query/compiler/index.ts; ARCHITECTURE.md, Identity and alpha-renaming, requires accepted source identity to survive recursive compilation. BaseQueryBuilder.from accepts each source name; the unsafe SELECT-path rule concerns selected output paths.`,
    limits: `Two eager source declarations, zero to two QueryRefs per branch, ordinary/empty/__proto__/constructor/toString aliases at a leaf or the outer wrapper, exported compilation of a result union, and the public builder's live-query Collection. Shared leaf aliases belong to separate scopes and add a QueryRef around the complete union. Their physical inputs use SourceId. Ambiguous hidden aliases do not prescribe one flat Collection binding; every emitted map value remains valid. Checks required own bindings, permitting additional optimizer aliases, and exact weighted or public rows after initial load and one same-key value update.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/index.ts#processUnionAll`,
    `src/query/compiler/joins.ts#processSource`,
    `src/query/compiler/evaluators.ts#compileRef`,
  ],
  histories: {
    arbitrary: fc
      .record({
        depth: fc.constantFrom(...bindingDepths),
        suffix: fc.integer({ min: 0, max: 10000 }),
        name: fc.constantFrom(...bindingNames),
        placement: fc.constantFrom(
          `leaf` as const,
          `wrapper` as const,
          `shared leaf union` as const,
        ),
      })
      .map(
        (history): SourceBindingHistory => ({
          ...history,
          placement: history.depth === 0 ? `leaf` : history.placement,
        }),
        (history) => history as SourceBindingHistory,
      ),
    runs: 12,
    fixedSeeds: [2326],
    states: [
      ...bindingDepths.map((depth) => `depth ${depth}`),
      ...bindingCases.flatMap(({ name, depth, placement }) =>
        bindingReceivers.map((receiver) =>
          bindingState(name, depth, receiver, placement),
        ),
      ),
    ],
    constructed: bindingCases.flatMap(({ name, depth, placement }) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${bindingCaseName({ name, depth, placement })}/${index}`,
        enters: [
          `depth ${depth}`,
          ...bindingReceivers.map((receiver) =>
            bindingState(name, depth, receiver, placement),
          ),
        ],
        build(sample: SourceBindingHistory) {
          const history = { ...sample, name, depth, placement }
          requiredBindingStates.set(history, [
            `depth ${depth}`,
            ...bindingReceivers.map((receiver) =>
              bindingState(name, depth, receiver, placement),
            ),
          ])
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const rows = [0, 1].map((branch) => ({
      id: history.suffix * 10 + branch,
      value: history.suffix + branch,
    }))
    return {
      ...history,
      requiredStates: requiredBindingStates.get(history),
      rows,
      updated: { ...rows[0]!, value: rows[0]!.value + 10 },
    }
  },
  model(history) {
    // Names denote declarations. Map assignment has no JavaScript object
    // prototype setter, and a Map retains the empty string as a real value.
    const collections = new Map<string, string>()
    const remapping = new Map<string, string>()
    for (const branch of [0, 1]) {
      const leaf = bindingLeaf(history, branch)
      if (history.placement !== `shared leaf union`)
        collections.set(leaf, `binding-source-${branch}`)
      for (let level = 0; level < history.depth; level++)
        remapping.set(bindingWrapper(history, branch, level), leaf)
    }
    const selected = (rows: Array<BindingSourceRow>) =>
      sortBindingRows(
        rows.map(({ id, value }, branch) => ({ branch, id, value, weight: 1 })),
      )
    return {
      collections: Object.fromEntries(collections),
      collectionIds: [`binding-source-0`, `binding-source-1`],
      remapping: Object.fromEntries(remapping),
      initial: selected(history.rows),
      updated: selected([history.updated, history.rows[1]!]),
    }
  },
  async driver(history, observe) {
    const { depth, name, placement, rows, updated } = history
    const graph = new D2()
    const sources = [0, 1].map((branch) =>
      createCollection(
        mockSyncCollectionOptions<BindingSourceRow>({
          id: `binding-source-${branch}`,
          getKey: (row) => row.id,
          initialData: [{ ...rows[branch]! }],
        }),
      ),
    )
    const builders = () =>
      sources.map((source, branch) => {
        const leaf = bindingLeaf(history, branch)
        const leafQuery = new Query()
          .from({ [leaf]: source })
          .select((refs) => ({
            id: refs[leaf]!.id,
            value: refs[leaf]!.value,
            branch,
          }))
        if (depth === 0) return leafQuery
        const firstAlias = bindingWrapper(history, branch, 0)
        const firstWrapper = new Query()
          .from({ [firstAlias]: leafQuery })
          .select((refs) => ({
            id: refs[firstAlias]!.id,
            value: refs[firstAlias]!.value,
            branch: refs[firstAlias]!.branch,
          }))
        if (depth === 1) return firstWrapper
        const secondAlias = bindingWrapper(history, branch, 1)
        return new Query()
          .from({ [secondAlias]: firstWrapper })
          .select((refs) => ({
            id: refs[secondAlias]!.id,
            value: refs[secondAlias]!.value,
            branch: refs[secondAlias]!.branch,
          }))
      })
    let live:
      | {
          preload: () => Promise<void>
          cleanup: () => Promise<void>
          readonly toArray: ReadonlyArray<BindingSelectedRow>
        }
      | undefined
    await withOracleCleanup(async () => {
      try {
        const inputStreams = sources.map(() =>
          graph.newInput<[number, BindingSourceRow]>(),
        )
        // Construct the IR receiver independently of the public Collection
        // receiver. Explicit path-only QueryRef projections keep every
        // authored wrapper in the exported compiler's receiving path.
        const branches = sources.map((source, branch) => {
          const leaf = bindingLeaf(history, branch)
          let query: QueryIR = getQueryIR(
            new Query().from({ [leaf]: source }).select((refs) => ({
              id: refs[leaf]!.id,
              value: refs[leaf]!.value,
              branch,
            })),
          )
          for (let level = 0; level < depth; level++) {
            const alias = bindingWrapper(history, branch, level)
            query = {
              from: new QueryRef(query, alias),
              select: {
                id: new PropRef([alias, `id`]),
                value: new PropRef([alias, `value`]),
                branch: new PropRef([alias, `branch`]),
              },
            }
          }
          return query
        })
        const union: QueryIR = { from: new UnionAll(branches) }
        const alias = `combined_${history.suffix}`
        const query: QueryIR =
          placement === `shared leaf union`
            ? {
                from: new QueryRef(union, alias),
                select: {
                  id: new PropRef([alias, `id`]),
                  value: new PropRef([alias, `value`]),
                  branch: new PropRef([alias, `branch`]),
                },
              }
            : union
        // An alias names only one lexical scope. Independent hidden homonyms
        // bind to their own exact source placement, never one alias-keyed input.
        const inputs = Object.fromEntries(
          collectCollectionSources(query).map((source) => [
            source.sourceId,
            inputStreams[
              sources.findIndex(
                (collection) => collection.id === source.collection.id,
              )
            ]!,
          ]),
        )
        const result = compileQuery(
          query,
          inputs,
          Object.fromEntries(sources.map((source) => [source.id, source])),
          {},
          {},
          new Set(),
          {},
          () => {},
          new WeakMap(),
        )
        observe(`bindings`, {
          collections: result.aliasToCollectionId,
          remapping: result.aliasRemapping,
        })
        const accumulated = new Map<string, BindingRowObservation>()
        result.pipeline.pipe(
          output((message) => {
            for (const [[, [value]], weight] of message.getInner()) {
              const row = value as BindingSelectedRow
              const identity = JSON.stringify([row.branch, row.id, row.value])
              const next = (accumulated.get(identity)?.weight ?? 0) + weight
              if (next === 0) accumulated.delete(identity)
              else
                accumulated.set(identity, {
                  branch: row.branch,
                  id: row.id,
                  value: row.value,
                  weight: next,
                })
            }
          }),
        )
        graph.finalize()
        for (const [branch, input] of inputStreams.entries())
          input.sendData([[[rows[branch]!.id, { ...rows[branch]! }], 1]])
        graph.run()
        observe(`compiler initial`, sortBindingRows([...accumulated.values()]))
        inputStreams[0]!.sendData([
          [[rows[0]!.id, { ...rows[0]! }], -1],
          [[updated.id, { ...updated }], 1],
        ])
        graph.run()
        observe(`compiler updated`, sortBindingRows([...accumulated.values()]))
        observe(
          `reach`,
          bindingState(name, depth, `exported compiler`, placement),
        )
        observe(`reach`, `depth ${depth}`)
      } catch (error) {
        observe(
          `compiler failure`,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
        )
      }
      try {
        const branches = builders()
        observe(`builder admission`, true)
        const combined = new Query().unionAll(branches[0]!, branches[1]!)
        live =
          placement === `shared leaf union`
            ? createLiveQueryCollection({
                query: new Query()
                  .from({ combined })
                  .select(({ combined: row }) => ({
                    id: row.id,
                    value: row.value,
                    branch: row.branch,
                  })),
              })
            : createLiveQueryCollection({ query: combined })
        await live.preload()
        const read = () =>
          sortBindingRows(
            live!.toArray.map((value) => {
              return {
                branch: value.branch,
                id: value.id,
                value: value.value,
                weight: 1,
              }
            }),
          )
        observe(`builder initial`, read())
        sources[0]!.utils.begin()
        sources[0]!.utils.write({ type: `update`, value: { ...updated } })
        await sources[0]!.utils.commit()
        observe(`builder updated`, read())
        observe(
          `reach`,
          bindingState(name, depth, `builder Collection`, placement),
        )
      } catch (error) {
        observe(
          `builder failure`,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : String(error),
        )
      }
    }, [
      () => live?.cleanup(),
      ...sources.map((source) => () => source.cleanup()),
    ])
  },
  check({ depth, name, placement, requiredStates }, trace, expected) {
    const failure = trace.find(({ checkpoint }) =>
      checkpoint.endsWith(` failure`),
    )
    if (failure)
      return violation(
        failure.checkpoint,
        `An accepted source name failed its receiving path.`,
        bindingLaw,
        {
          actual: failure.value,
          expected: `accepted compilation and row updates`,
        },
      )
    const actual = trace.find(({ checkpoint }) => checkpoint === `bindings`)
      ?.value as Pick<typeof expected, `collections` | `remapping`> | undefined
    const bindingsMatch =
      actual &&
      Object.values(actual.collections).every(
        (id) => typeof id === `string` && expected.collectionIds.includes(id),
      ) &&
      Object.values(actual.remapping).every(
        (alias) => typeof alias === `string`,
      ) &&
      Object.entries(expected.collections).every(
        ([alias, id]) =>
          Object.hasOwn(actual.collections, alias) &&
          actual.collections[alias] === id,
      ) &&
      Object.entries(expected.remapping).every(
        ([alias, leaf]) =>
          Object.hasOwn(actual.remapping, alias) &&
          actual.remapping[alias] === leaf,
      )
    if (!bindingsMatch)
      return violation(
        `exported compiler bindings`,
        `A declared source or wrapper lost its own binding, or an emitted binding is not a string.`,
        bindingLaw,
        {
          expected: {
            collections: expected.collections,
            remapping: expected.remapping,
          },
          actual,
        },
      )
    for (const receiver of [`compiler`, `builder`] as const) {
      for (const phase of [`initial`, `updated`] as const) {
        const checkpoint = `${receiver} ${phase}`
        const rows = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        if (JSON.stringify(rows) !== JSON.stringify(expected[phase]))
          return violation(
            checkpoint,
            `The union lost or changed an authored row.`,
            bindingLaw,
            {
              actual: rows,
              expected: expected[phase],
            },
          )
      }
    }
    const states = requiredStates ?? [
      `depth ${depth}`,
      ...bindingReceivers.map((receiver) =>
        bindingState(name, depth, receiver, placement),
      ),
    ]
    const reached = states.every((state) =>
      trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === state,
      ),
    )
    return reached &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `builder admission` && value === true,
      )
      ? pass
      : violation(
          `exported compiler bindings`,
          `A declared source or wrapper lost its binding, or construction missed its declared depth.`,
          bindingLaw,
          {
            expected: states,
            actual: trace.filter(({ checkpoint }) => checkpoint === `reach`),
          },
        )
  },
  calibrations: [
    {
      name: `rejects missing source bindings`,
      law: bindingLaw,
      history: { constructed: `ordinary depth 0/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `bindings`
            ? { ...entry, value: { collections: {}, remapping: {} } }
            : entry,
        ),
    },
    {
      name: `rejects missing flattened remapping`,
      law: bindingLaw,
      history: { constructed: `ordinary depth 1/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `bindings`
            ? { ...entry, value: { ...(entry.value as object), remapping: {} } }
            : entry,
        ),
    },
    {
      name: `rejects an undefined additional remapping`,
      law: bindingLaw,
      history: { constructed: `ordinary depth 1/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `bindings`) return entry
          const value = entry.value as {
            collections: Record<string, string>
            remapping: Record<string, string>
          }
          return {
            ...entry,
            value: {
              ...value,
              remapping: { ...value.remapping, additional: undefined },
            },
          }
        }),
    },
    {
      name: `rejects an extra compiled occurrence`,
      law: bindingLaw,
      history: { constructed: `ordinary depth 0/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `compiler updated`
            ? {
                ...entry,
                value: (entry.value as Array<BindingRowObservation>).map(
                  (row) => ({ ...row, weight: row.weight + 1 }),
                ),
              }
            : entry,
        ),
    },
    ...bindingDepths.map((depth) => ({
      name: `depth ${depth}: rejects missing construction reach`,
      law: bindingLaw,
      history: { constructed: `ordinary depth ${depth}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...bindingCases.flatMap(({ name, depth, placement }) =>
      bindingReceivers.flatMap((receiver) =>
        Array.from({ length: 5 }, (_, index) => ({
          name: `${bindingState(name, depth, receiver, placement)}/${index}: rejects missing receiver reach`,
          law: bindingLaw,
          history: {
            constructed: `${bindingCaseName({ name, depth, placement })}/${index}`,
          },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` ||
                value !== bindingState(name, depth, receiver, placement),
            ),
        })),
      ),
    ),
  ],
})

/**
 * A source-form union declares a namespace for each branch. A join after
 * that union can read either namespace through a path-only reference in
 * exported compiler IR. The matching relation is a bag of branch rows joined
 * to anchors by numeric ID; it does not depend on how the compiler stores
 * source streams. A builder-authored bound reference is a neighboring control.
 * A single-branch operand makes each namespace necessary on its own.
 */
const sourceUnionJoinForms = [`path-only`, `bound`] as const
const sourceUnionJoinOperands = [`combined`, `first`, `second`] as const
type SourceUnionJoinHistory = {
  form: (typeof sourceUnionJoinForms)[number]
  operand: (typeof sourceUnionJoinOperands)[number]
  swapped: boolean
  id: number
}
const sourceUnionJoinLaw = `A source-form union join can match an anchor from every declared source namespace.`
const sourceUnionJoinState = ({
  form,
  operand,
}: Pick<SourceUnionJoinHistory, `form` | `operand`>) =>
  `${form} ${operand} operand`
const sourceUnionJoinShapes = sourceUnionJoinForms.flatMap((form) =>
  sourceUnionJoinOperands.map((operand) => ({ form, operand })),
)
const requiredSourceUnionJoin = new WeakMap<SourceUnionJoinHistory, string>()

oracleProperty({
  id: `query.compiler-source-union-join-namespace`,
  law: {
    statement: sourceUnionJoinLaw,
    authority: `The source-level unionAll contract in docs/guides/live-queries.md, the lexical namespace law in Live-query ARCHITECTURE.md (Identity and law 1), and the exported compiler's PropRef path contract in src/query/ir.ts.`,
    limits: `Exported compileQuery for an eager source-form union with two Collection branches and one inner join. An equality can put a single-branch or combined union operand on either side. Compares multiplicity and extent after D2 graph drains.`,
  },
  owns: [
    `src/query/compiler/index.ts#processFromClause`,
    `src/query/compiler/joins.ts#processJoins`,
  ],
  histories: {
    arbitrary: fc.record({
      form: fc.constantFrom(...sourceUnionJoinForms),
      operand: fc.constantFrom(...sourceUnionJoinOperands),
      swapped: fc.boolean(),
      id: fc.integer({ min: 1, max: 100 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: sourceUnionJoinShapes.map(sourceUnionJoinState),
    constructed: sourceUnionJoinShapes.flatMap((shape) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${sourceUnionJoinState(shape)}/${index}`,
        enters: [sourceUnionJoinState(shape)],
        build(sample: SourceUnionJoinHistory) {
          const history = { ...sample, ...shape, swapped: index % 2 === 1 }
          requiredSourceUnionJoin.set(history, sourceUnionJoinState(shape))
          return history
        },
      })),
    ),
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredSourceUnionJoin.get(history),
      branches: [
        [{ id: history.id }, { id: history.id + 1 }],
        [{ id: history.id }],
      ],
      anchors: [{ id: history.id }, { id: history.id + 2 }],
    }
  },
  model({ branches, anchors, operand }) {
    const ids = new Set(anchors.map(({ id }) => id))
    const first = operand === `second` ? [] : branches[0]!
    const second = operand === `first` ? [] : branches[1]!
    const joinedIds = (rows: Array<{ id: number }>) =>
      rows.flatMap(({ id }) => (ids.has(id) ? [id] : []))
    return [joinedIds([...first, ...second]), joinedIds(second)]
  },
  async driver({ form, operand, swapped, branches, anchors }, observe) {
    const names = [`first`, `second`, `anchor`] as const
    const sources = names.map((id) =>
      createCollection(
        mockSyncCollectionOptions<{ id: number }>({
          id: `source-union-join-${id}`,
          getKey: (row) => row.id,
          initialData: [],
        }),
      ),
    )
    await withOracleCleanup(
      () => {
        const graph = new D2()
        const first = graph.newInput<[number, { id: number }]>()
        const second = graph.newInput<[number, { id: number }]>()
        const anchor = graph.newInput<[number, { id: number }]>()
        const authored = getQueryIR(
          new Query()
            .unionAll({ first: sources[0]!, second: sources[1]! })
            .innerJoin({ anchor: sources[2]! }, ({ first, second, anchor }) => {
              const unionId =
                operand === `combined`
                  ? coalesce(first.id, second.id)
                  : operand === `first`
                    ? first.id
                    : second.id
              return swapped ? eq(anchor.id, unionId) : eq(unionId, anchor.id)
            })
            .select(({ anchor }) => ({ id: anchor.id })),
        )
        if (form === `path-only`) {
          const unionId =
            operand === `combined`
              ? new Func(`coalesce`, [
                  new PropRef([`first`, `id`]),
                  new PropRef([`second`, `id`]),
                ])
              : new PropRef([operand, `id`])
          const anchorId = new PropRef([`anchor`, `id`])
          authored.join![0]!.on = new Func<boolean>(
            `eq`,
            swapped ? [anchorId, unionId] : [unionId, anchorId],
          )
        }
        observe(`reach`, sourceUnionJoinState({ form, operand }))
        let compiled: ReturnType<typeof compileQuery>
        try {
          compiled = compileQuery(
            authored,
            { first, second, anchor },
            Object.fromEntries(sources.map((source) => [source.id, source])),
            {},
            {},
            new Set(),
            {},
            () => {},
          )
        } catch (error) {
          observe(`compilation`, error instanceof Error ? error.message : error)
          return
        }
        observe(`compilation`, `accepted`)
        const weights = new Map<unknown, { id: number; weight: number }>()
        compiled.pipeline.pipe(
          output((message) => {
            for (const [[key, [value]], delta] of message.getInner()) {
              weights.set(key, {
                id: (value as { id: number }).id,
                weight: (weights.get(key)?.weight ?? 0) + delta,
              })
            }
          }),
        )
        const publish = (checkpoint: string) => {
          graph.run()
          // Preserve contributions even if a wrong graph emits negative
          // weights; a set or a positive-only view would hide them.
          observe(
            checkpoint,
            [...weights.values()]
              .filter(({ weight }) => weight !== 0)
              .sort((left, right) => left.id - right.id),
          )
        }
        graph.finalize()
        first.sendData(
          new MultiSet(branches[0]!.map((row) => [[row.id, row], 1])),
        )
        second.sendData(
          new MultiSet(branches[1]!.map((row) => [[row.id, row], 1])),
        )
        anchor.sendData(new MultiSet(anchors.map((row) => [[row.id, row], 1])))
        publish(`initial join`)
        first.sendData(
          new MultiSet(branches[0]!.map((row) => [[row.id, row], -1])),
        )
        publish(`after first branch removal`)
      },
      sources.map((source) => () => source.cleanup()),
    )
  },
  check(plan, trace, expected) {
    const seen = (checkpoint: string) =>
      trace.find((observation) => observation.checkpoint === checkpoint)?.value
    for (const [checkpoint, wanted] of [
      [`reach`, plan.requiredState ?? sourceUnionJoinState(plan)],
      [`compilation`, `accepted`],
      [`initial join`, expected[0]!.map((id) => ({ id, weight: 1 }))],
      [
        `after first branch removal`,
        expected[1]!.map((id) => ({ id, weight: 1 })),
      ],
    ] as const) {
      const actual = seen(checkpoint)
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `A declared union namespace did not contribute the expected joined rows.`,
          sourceUnionJoinLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: [
    ...sourceUnionJoinShapes.map(sourceUnionJoinState).flatMap((state) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${state}/${index} rejects missing constructed reach`,
        law: sourceUnionJoinLaw,
        history: { constructed: `${state}/${index}` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    {
      name: `rejects lost branch contribution`,
      law: sourceUnionJoinLaw,
      history: { constructed: `path-only combined operand/0` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `initial join` ? { ...entry, value: [] } : entry,
        ),
    },
  ],
})

/**
 * Each equality compares an available-source expression with a joined-source
 * expression. After the first join, its source is available to the second.
 * A joined-side expression may read an actual ancestor route. Mixing in a
 * local row from the other side is an invalid binding and fails compilation.
 * An unbound IR reference must still name a declared namespace. A declared
 * reference beside an undeclared one cannot admit the combined expression.
 * Empty source names remain declared names, including for path-only IR refs.
 * Source-free and simple same-source or missing-joined-source pairs retain
 * their established diagnostic. Complex invalid operands must be rejected
 * with a truthful join diagnostic; overlapping faults impose no priority.
 * Lexical bindings distinguish same-named sources across scopes.
 */
const joinBindingForms = [
  `bound chain`,
  `path-only chain`,
  `empty path-only chain`,
  `mixed FROM operand`,
  `mixed previous-join operand`,
  `mixed available operand`,
  `unknown available operand`,
  `unknown joined operand`,
  `constant available operand`,
  `constant joined operand`,
  `constant operands`,
  `bound same source`,
  `path-only same source`,
  `mixed same source`,
  `distinct bindings with same name`,
  `available-only operands`,
  `computed available-only operands`,
  `joined-only operands`,
  `missing main collection`,
  `missing joined collection`,
  `unsupported join type`,
] as const
type JoinBindingHistory = {
  form: (typeof joinBindingForms)[number]
  id: number
  bias: number
  swapped: boolean
}
const joinBindingLaw = `A later join may read any declared available source, including an empty alias, and rejects source-free operands, undeclared namespaces, same-source pairs and mixed local operands with a truthful join diagnostic. The established simple diagnostic cases retain their documented errors.`
const requiredJoinBinding = new WeakMap<
  JoinBindingHistory,
  JoinBindingHistory[`form`]
>()

oracleProperty({
  id: `query.compiler-join-bindings`,
  law: {
    statement: joinBindingLaw,
    authority: `Compound Join Conditions in docs/guides/live-queries.md; the lexical join and ancestor-route rules in Live-query ARCHITECTURE.md, Identity; join diagnostic errors 63–68 in docs/errors.md and the established same-source, source-free and missing-joined-source contracts in tests/query/join.test.ts.`,
    limits: `Two inner joins over three eager Collections, one equality at each join, and numeric computed operands in the second. Bound and path-only refs include an empty declared alias, constants, undeclared names on either side, and invalid source pairs. Uses exported compileQuery. Observes development compilation diagnostics and, for accepted plans, rows before and after a source retraction. A nested inline query supplies a same-named ancestor for one diagnostic fault; accepted ancestor captures are covered separately by the alias-scope owner.`,
  },
  owns: [`src/query/compiler/joins.ts#processJoins`],
  histories: {
    arbitrary: fc.record({
      form: fc.noShrink(fc.constantFrom(...joinBindingForms)),
      id: fc.integer({ min: 1, max: 100 }),
      bias: fc.integer({ min: 1, max: 8 }),
      swapped: fc.boolean(),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: joinBindingForms,
    fixed: joinBindingForms.map((form) => ({
      name: `${form} receiver`,
      history: { form, id: 1, bias: 1, swapped: false },
    })),
    constructed: joinBindingForms.flatMap((form) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${form}/${index}`,
        enters: [form],
        build(sample: JoinBindingHistory) {
          const history = { ...sample, form, swapped: index % 2 === 1 }
          requiredJoinBinding.set(history, form)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const { id, bias } = history
    return {
      ...history,
      requiredForm: requiredJoinBinding.get(history),
      main: { id, bias },
      bridge: [
        { id: id + 1, owner: id, value: id + 10, bias },
        { id: id + 2, owner: id, value: id + 30, bias: bias + 1 },
      ],
      anchor: [
        { id: id + 3, value: id + 10 + bias },
        { id: id + 4, value: id + 30 + bias + 1 },
        { id: id + 5, value: id + 10 },
      ],
    }
  },
  model({ form, swapped, main, bridge, anchor }) {
    // At the second join the available relation already contains main and
    // bridge. Neither is a source on the joined side of this equality.
    if (
      form === `missing main collection` ||
      form === `missing joined collection`
    )
      return { compilation: `missing collection` }
    // The history names the authored source relation. This judgment reads no
    // IR references or compiler role classifications. Existing simple cases
    // pin their diagnostic. For overlapping computed faults, the catalog only
    // defines what each message says; a generic rejection or a message that
    // truthfully identifies one authored fault is allowed, without priority.
    if (form === `unsupported join type`)
      return { compilation: `Unsupported join type: cross` }
    if (form === `available-only operands`)
      return {
        compilation: `Invalid join condition: right expression does not refer to the joined source "anchor"`,
      }
    if (
      form === `constant available operand` ||
      form === `constant joined operand` ||
      form === `constant operands` ||
      form === `unknown available operand` ||
      form === `unknown joined operand`
    )
      return {
        compilation: `Invalid join condition: expressions must reference source aliases`,
      }
    if (
      form === `bound same source` ||
      form === `path-only same source` ||
      form === `mixed same source`
    )
      return {
        compilation: `Invalid join condition: both expressions refer to the same source "bridge"`,
      }
    const invalid = `Invalid join condition`
    const noAvailable = `${invalid}: left expression refers to an unavailable source "anchor"`
    const noJoined = `${invalid}: right expression does not refer to the joined source "anchor"`
    if (form === `joined-only operands`)
      return {
        compilation: [
          invalid,
          noAvailable,
          `${invalid}: both expressions refer to the same source "anchor"`,
        ],
      }
    if (form === `mixed available operand`)
      return { compilation: swapped ? [invalid, noAvailable] : [invalid] }
    if (
      form === `distinct bindings with same name` ||
      form === `computed available-only operands` ||
      ((form === `mixed FROM operand` ||
        form === `mixed previous-join operand`) &&
        swapped)
    )
      return { compilation: [invalid, noJoined] }
    if (form === `mixed FROM operand` || form === `mixed previous-join operand`)
      return { compilation: [invalid] }
    const matching = (bridges: typeof bridge) =>
      bridges
        .filter((row) => row.owner === main.id)
        .flatMap((row) =>
          anchor
            .filter((candidate) => row.value + row.bias === candidate.value)
            .map((candidate) => ({
              bridge: row.id,
              anchor: candidate.id,
              weight: 1,
            })),
        )
    return {
      compilation: `accepted`,
      initial: matching(bridge),
      retraction: matching(bridge.slice(1)),
    }
  },
  async driver({ form, swapped, main, bridge, anchor }, observe) {
    const source = <T extends { id: number }>(id: string, rows: Array<T>) =>
      createCollection(
        mockSyncCollectionOptions<T>({
          id: `compiler-join-bindings-${id}`,
          getKey: (row) => row.id,
          initialData: rows,
        }),
      )
    const mains = source(`main`, [main])
    const bridges = source(`bridge`, bridge)
    const anchors = source(`anchor`, anchor)
    await withOracleCleanup(() => {
      const graph = new D2()
      const mainInput = graph.newInput<[number, typeof main]>()
      const bridgeInput = graph.newInput<[number, (typeof bridge)[number]]>()
      const anchorInput = graph.newInput<[number, (typeof anchor)[number]]>()
      const authoredQuery = new Query()
        .from({ main: mains })
        .innerJoin({ bridge: bridges }, ({ main: root, bridge: prior }) =>
          eq(root.id, prior.owner),
        )
        .innerJoin(
          { anchor: anchors },
          ({ main: root, bridge: prior, anchor: target }) => {
            const available =
              form === `mixed available operand`
                ? add(prior.value, target.value)
                : form === `mixed FROM operand` ||
                    form === `mixed previous-join operand`
                  ? prior.value
                  : add(prior.value, prior.bias)
            const joined =
              form === `mixed FROM operand`
                ? add(target.value, root.bias)
                : form === `mixed previous-join operand`
                  ? add(target.value, prior.bias)
                  : target.value
            return swapped ? eq(joined, available) : eq(available, joined)
          },
        )
        .select(({ bridge: prior, anchor: target }) => ({
          bridge: prior.id,
          anchor: target.id,
        }))
      const authored = getQueryIR(authoredQuery)
      let compilationQuery = authored
      if (form === `path-only chain` || form === `empty path-only chain`) {
        const available = new Func(`add`, [
          new PropRef([`bridge`, `value`]),
          new PropRef([`bridge`, `bias`]),
        ])
        const joined = new PropRef([`anchor`, `value`])
        authored.join![1]!.on = new Func<boolean>(
          `eq`,
          swapped ? [joined, available] : [available, joined],
        )
      }
      if (form === `empty path-only chain`) {
        if (authored.from.type !== `collectionRef`)
          throw new Error(`Expected a direct source`)
        authored.from.alias = ``
        authored.join![0]!.on = new Func<boolean>(`eq`, [
          new PropRef([``, `id`]),
          new PropRef([`bridge`, `owner`]),
        ])
      }
      // IR callers can construct an unbound path. An undeclared namespace
      // cannot gain admission by sharing an expression with a declared source.
      if (
        form === `unknown available operand` ||
        form === `unknown joined operand`
      ) {
        const available = new PropRef([`bridge`, `value`])
        const joined = new PropRef([`anchor`, `value`])
        const unknown = new PropRef([`missing`, `bias`])
        const operands =
          form === `unknown available operand`
            ? [new Func(`add`, [available, unknown]), joined]
            : [available, new Func(`add`, [joined, unknown])]
        authored.join![1]!.on = new Func<boolean>(
          `eq`,
          swapped ? operands.reverse() : operands,
        )
      }
      let wrapBindingFault: (() => QueryIR) | undefined
      const bindingOperands = (() => {
        const available = new PropRef([`bridge`, `value`])
        const joined = new PropRef([`anchor`, `value`])
        const bridgeBinding = authored.join![0]!.from.bindingId
        const boundAvailable = new PropRef(
          [`bridge`, `value`],
          `bridge`,
          bridgeBinding,
        )
        switch (form) {
          case `constant available operand`:
            return [new Value(main.id + main.bias), joined]
          case `constant joined operand`:
            return [available, new Value(main.id + main.bias)]
          case `constant operands`:
            return [new Value(main.id), new Value(main.id + main.bias)]
          case `bound same source`:
            return [
              boundAvailable,
              new PropRef([`bridge`, `bias`], `bridge`, bridgeBinding),
            ]
          case `path-only same source`:
            return [available, new PropRef([`bridge`, `bias`])]
          case `mixed same source`:
            return [boundAvailable, new PropRef([`bridge`, `bias`])]
          case `distinct bindings with same name`: {
            // A separately declared ancestor may share the local alias. Its
            // binding stays distinct even though both operands print bridge.
            const ancestorQuery = new Query().from({ bridge: mains })
            const ancestor = getQueryIR(ancestorQuery)
            if (
              ancestor.from.type !== `collectionRef` ||
              authored.from.type !== `collectionRef`
            )
              throw new Error(`Expected a direct ancestor source`)
            authored.where = [
              new Func<boolean>(`eq`, [
                new PropRef([`main`, `id`], `main`, authored.from.bindingId),
                new PropRef(
                  [`bridge`, `id`],
                  `bridge`,
                  ancestor.from.bindingId,
                ),
              ]),
            ]
            wrapBindingFault = () =>
              getQueryIR(
                ancestorQuery.select(() => ({
                  children: toArray(authoredQuery),
                })),
              )
            return [
              boundAvailable,
              new PropRef(
                [`bridge`, `bias`],
                `bridge`,
                ancestor.from.bindingId,
              ),
            ]
          }
          case `available-only operands`:
            return [new PropRef([`main`, `id`]), available]
          case `computed available-only operands`:
            return [
              new Func(`add`, [available, new PropRef([`main`, `bias`])]),
              new PropRef([`bridge`, `bias`]),
            ]
          case `joined-only operands`:
            return [
              new Func(`add`, [joined, new PropRef([`anchor`, `id`])]),
              new PropRef([`anchor`, `value`]),
            ]
          default:
            return undefined
        }
      })()
      if (bindingOperands) {
        authored.join![1]!.on = new Func<boolean>(
          `eq`,
          swapped ? bindingOperands.reverse() : bindingOperands,
        )
      }
      if (wrapBindingFault) compilationQuery = wrapBindingFault()
      if (form === `unsupported join type`)
        Object.assign(authored.join![1]!, { type: `cross` })
      observe(`reach`, form)
      let compiled: ReturnType<typeof compileQuery>
      try {
        compiled = compileQuery(
          compilationQuery,
          {
            [form === `empty path-only chain` ? `` : `main`]: mainInput,
            bridge: bridgeInput,
            anchor: anchorInput,
          },
          Object.fromEntries(
            [mains, bridges, anchors]
              .filter(
                (collection) =>
                  !(
                    (form === `missing main collection` &&
                      collection === mains) ||
                    (form === `missing joined collection` &&
                      collection === anchors)
                  ),
              )
              .map((collection) => [collection.id, collection]),
          ),
          {},
          {},
          new Set(),
          {},
          () => {},
        )
      } catch (error) {
        observe(
          `compilation`,
          error instanceof JoinCollectionNotFoundError
            ? `missing collection`
            : error instanceof Error
              ? error.message
              : error,
        )
        return
      }
      observe(`compilation`, `accepted`)
      // The malformed recipes judge admission only. Do not execute a graph
      // whose source binding has no defined row semantics after a bad admit.
      if (
        form !== `bound chain` &&
        form !== `path-only chain` &&
        form !== `empty path-only chain`
      )
        return
      const rows = new Map<
        unknown,
        { bridge: number; anchor: number; weight: number }
      >()
      compiled.pipeline.pipe(
        output((message) => {
          for (const [[key, [value]], delta] of message.getInner()) {
            const selected = value as {
              bridge: number
              anchor: number
            }
            rows.set(key, {
              ...selected,
              weight: (rows.get(key)?.weight ?? 0) + delta,
            })
          }
        }),
      )
      const publish = (checkpoint: string) => {
        graph.run()
        observe(
          checkpoint,
          [...rows.values()]
            .filter(({ weight }) => weight !== 0)
            .sort((left, right) => left.anchor - right.anchor),
        )
      }
      graph.finalize()
      mainInput.sendData([[[main.id, main], 1]])
      bridgeInput.sendData(bridge.map((row) => [[row.id, row], 1]))
      anchorInput.sendData(anchor.map((row) => [[row.id, row], 1]))
      publish(`initial`)
      bridgeInput.sendData([[[bridge[0]!.id, bridge[0]!], -1]])
      publish(`retraction`)
    }, [
      () => mains.cleanup(),
      () => bridges.cleanup(),
      () => anchors.cleanup(),
    ])
  },
  check({ form, requiredForm }, trace, expected) {
    for (const [checkpoint, wanted] of [
      [`reach`, requiredForm ?? form],
      ...Object.entries(expected),
    ] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const agrees =
        checkpoint === `compilation` && Array.isArray(wanted)
          ? wanted.some((message) => message === actual)
          : JSON.stringify(actual) === JSON.stringify(wanted)
      if (!agrees)
        return violation(
          checkpoint,
          `The later join lost an available source or reported an untruthful source-admission diagnostic.`,
          joinBindingLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: [
    ...joinBindingForms.flatMap((form) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${form}/${index} rejects missing constructed reach`,
        law: joinBindingLaw,
        history: { constructed: `${form}/${index}` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    ...[
      {
        form: `available-only operands`,
        diagnostic: `Invalid join condition`,
      },
      {
        form: `available-only operands`,
        diagnostic: `Invalid join condition: both expressions refer to the same source "bridge"`,
      },
      {
        form: `joined-only operands`,
        diagnostic: `accepted`,
      },
      {
        form: `joined-only operands`,
        diagnostic: `Invalid join condition: right expression does not refer to the joined source "anchor"`,
      },
      {
        form: `distinct bindings with same name`,
        diagnostic: `Invalid join condition: both expressions refer to the same source "bridge"`,
      },
    ].map(({ form, diagnostic }) => ({
      name: `${form} rejects diagnostic ${diagnostic}`,
      law: joinBindingLaw,
      history: { constructed: `${form}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `compilation`
            ? { ...entry, value: diagnostic }
            : entry,
        ),
    })),
    {
      name: `bound chain rejects lost valid rows`,
      law: joinBindingLaw,
      history: { constructed: `bound chain/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `initial` ? { ...entry, value: [] } : entry,
        ),
    },
  ],
})

// DISTINCT consumes the projected value regardless of how SELECT authored it.
// The model keeps a numeric set independent of the production distinct path.
const projectedDistinctLaw = `Functional and structured SELECT both admit DISTINCT and retain one result per selected value after source writes. Reusing the same compilation role and QueryCache must not duplicate authored projection work for those writes.`
const distinctProjectionForms = [
  `functional`,
  `structured`,
  `cached functional`,
  `cached structured`,
  `cached nested structured`,
] as const
type ProjectedDistinctHistory = {
  projection: (typeof distinctProjectionForms)[number]
  value: number
  gap: number
}

const requiredProjectionForm = new WeakMap<ProjectedDistinctHistory, string>()

oracleProperty({
  id: `query.distinct-projection-admission`,
  law: {
    statement: projectedDistinctLaw,
    authority: `The public DISTINCT contract in docs/guides/live-queries.md, Live-query ARCHITECTURE.md's functional projection output boundary, and QueryCache's documented purpose in src/query/compiler/types.ts: avoid duplicate compilation.`,
    limits: `One eager source, three rows, numeric selected values, and two applied source updates. Collection receivers and repeated exported compilation use the same set model. The cached functional form compares authored projection evaluations with a single compilation. A structured child shared by two independently compiled QueryRef roots uses a source-value getter to observe repeated row work against the same single-root control. No promise about internal pipeline identity or operator layout. Exported compilation receives the legal compiled-input history: each retraction resends the exact object sent for its key (maintainer decision row-identity-by-reference, 2026-12-08). A retraction by an equal copy is outside the contract and is not generated.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/joins.ts#processSource`,
  ],
  histories: {
    arbitrary: fc.record({
      projection: fc.constantFrom(...distinctProjectionForms),
      value: fc.integer({ min: -100, max: 100 }),
      gap: fc.integer({ min: 1, max: 20 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: distinctProjectionForms,
    constructed: distinctProjectionForms.flatMap((projection) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${projection}/${index}`,
        enters: [projection],
        build: (sample: ProjectedDistinctHistory) => {
          const history = { ...sample, projection }
          requiredProjectionForm.set(history, projection)
          return history
        },
      })),
    ),
  },
  resolve(history) {
    const { projection, value, gap } = history
    return {
      projection,
      requiredProjection: requiredProjectionForm.get(history),
      rows: [
        { id: 1, value },
        { id: 2, value: value + gap },
        { id: 3, value },
      ],
      updates: [
        { id: 2, value },
        { id: 1, value: value - gap },
      ],
    }
  },
  model({ rows, updates }) {
    const installed = new Map(rows.map(({ id, value }) => [id, value]))
    const selected = () =>
      [...new Set(installed.values())].sort((a, b) => a - b)
    const preload = selected()
    return [
      preload,
      ...updates.map(({ id, value }) => {
        installed.set(id, value)
        return selected()
      }),
    ]
  },
  async driver({ projection, rows, updates }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `distinct-projection-source`,
        getKey: ({ id }) => id,
        initialData: rows,
      }),
    )
    const authored = (q: InitialQueryBuilder, onProjection?: () => void) => {
      const from = q.from({ row: source })
      return (
        projection.endsWith(`functional`)
          ? from.fn.select(({ row }) => {
              onProjection?.()
              return { value: row.value }
            })
          : from.select(({ row }) => ({ value: row.value }))
      ).distinct()
    }
    const construct = () => createLiveQueryCollection(authored)
    const compilation = (onProjection: () => void) => {
      const graph = new D2()
      const input = graph.newInput<[number, { id: number; value: number }]>()
      const ir = getQueryIR(authored(new Query(), onProjection))
      const argumentsForRole: Parameters<typeof compileQuery> = [
        ir,
        { row: input },
        { [source.id]: source },
        {},
        {},
        new Set(),
        {},
        () => {},
        new WeakMap(),
      ]
      let compilationCount = 0
      return {
        graph,
        input,
        // A compiled input identifies a row value by its key and object
        // reference, as a Collection subscription does (maintainer decision
        // row-identity-by-reference, 2026-12-08). A retraction therefore
        // resends the exact object that this receiver sent for the key.
        sent: new Map<number, { id: number; value: number }>(),
        sourceRow: (row: { id: number; value: number }) =>
          projection === `cached nested structured`
            ? {
                id: row.id,
                get value() {
                  onProjection()
                  return row.value
                },
              }
            : { ...row },
        compile: () => {
          if (projection === `cached nested structured`) {
            // Separate outer roots share one authored structured child and
            // one source compilation role. This reaches lineage-based reuse;
            // compiling the same outer root twice would hit its root cache.
            const alias = `outer${compilationCount++}`
            argumentsForRole[0] = {
              from: new QueryRef(ir, alias),
              select: { value: new PropRef([alias, `value`]) },
              distinct: true,
            }
          }
          return compileQuery(...argumentsForRole)
        },
      }
    }
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      const counts = new Map<number, number>()
      const evaluations = { single: 0, repeated: 0 }
      let repeated: ReturnType<typeof compilation> | undefined
      let single: ReturnType<typeof compilation> | undefined
      try {
        if (projection.startsWith(`cached`)) {
          // The same writes run on the compiled cache receiver and, for the
          // functional form, on a single-compilation control. The latter
          // accounts for legitimate projection work without prescribing the
          // operator layout or the identity of the returned pipeline.
          await source.preload()
          if (
            projection === `cached functional` ||
            projection === `cached nested structured`
          ) {
            single = compilation(() => evaluations.single++)
            single.compile().pipeline.pipe(output(() => {}))
            single.graph.finalize()
          }
          repeated = compilation(() => evaluations.repeated++)
          repeated.compile().pipeline.pipe(output(() => {}))
          const compiled = repeated.compile()
          compiled.pipeline.pipe(
            output((message) => {
              for (const [[, [value]], weight] of message.getInner()) {
                const selected = value as { value: number }
                counts.set(
                  selected.value,
                  (counts.get(selected.value) ?? 0) + weight,
                )
              }
            }),
          )
          repeated.graph.finalize()
        } else live = construct()
      } catch (error) {
        observe(`construction`, {
          kind: `rejected`,
          error: error instanceof Error ? error.name : String(error),
        })
        return
      }
      observe(`construction`, { kind: `accepted` })
      const read = () =>
        repeated
          ? [...counts]
              .flatMap(([value, count]) => {
                if (!Number.isSafeInteger(count) || count < 0) {
                  observe(`invalid multiplicity`, { value, count })
                  return []
                }
                return Array.from({ length: count }, () => value)
              })
              .sort((a, b) => a - b)
          : live!.toArray.map(({ value }) => value).sort((a, b) => a - b)
      const applyGraphChanges = (
        changes: Array<[[number, { id: number; value: number }], number]>,
      ) => {
        const before = { ...evaluations }
        for (const receiver of [single, repeated]) {
          if (!receiver) continue
          receiver.input.sendData(
            new MultiSet(
              changes.map(
                ([[key, row], weight]): [
                  [number, { id: number; value: number }],
                  number,
                ] => {
                  const value =
                    weight < 0
                      ? receiver.sent.get(key)!
                      : receiver.sourceRow(row)
                  if (weight < 0) receiver.sent.delete(key)
                  else receiver.sent.set(key, value)
                  return [[key, value], weight]
                },
              ),
            ),
          )
          receiver.graph.run()
        }
        if (single)
          observe(`cache work`, {
            single: evaluations.single - before.single,
            repeated: evaluations.repeated - before.repeated,
          })
      }
      if (repeated)
        applyGraphChanges(rows.map((row) => [[row.id, { ...row }], 1]))
      else await live!.preload()
      observe(`rows`, read())
      for (const update of updates) {
        const before = { id: update.id, value: source.get(update.id)!.value }
        source.utils.begin()
        source.utils.write({ type: `update`, value: update })
        await source.utils.commit()
        if (repeated)
          applyGraphChanges([
            [[before.id, before], -1],
            [[update.id, { ...update }], 1],
          ])
        observe(`rows`, read())
      }
      if (updates.every(({ id, value }) => source.get(id)?.value === value))
        observe(`reach`, projection)
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check({ projection, requiredProjection }, trace, expected) {
    const invalid = trace.find(
      ({ checkpoint }) => checkpoint === `invalid multiplicity`,
    )
    if (invalid)
      return violation(
        `rows`,
        `Compiled output has invalid multiplicity.`,
        projectedDistinctLaw,
        {
          actual: invalid.value,
          expected: `nonnegative integer multiplicities`,
        },
      )
    const construction = trace.find(
      ({ checkpoint }) => checkpoint === `construction`,
    )?.value
    if (JSON.stringify(construction) !== JSON.stringify({ kind: `accepted` }))
      return violation(
        `construction`,
        `The public query rejected a legal DISTINCT projection.`,
        projectedDistinctLaw,
        { actual: construction, expected: { kind: `accepted` } },
      )
    if (
      projection === `cached functional` ||
      projection === `cached nested structured`
    ) {
      const work = trace
        .filter(({ checkpoint }) => checkpoint === `cache work`)
        .map(({ value }) => value as { single: number; repeated: number })
      const initial = work[0]
      if (
        work.length !== expected.length ||
        !initial ||
        initial.single <= 0 ||
        initial.repeated <= 0 ||
        work.some(({ single, repeated }) => repeated > single)
      )
        return violation(
          `cache work`,
          `A repeated same-role compilation duplicated observed projection work.`,
          projectedDistinctLaw,
          {
            expected: `The repeated compilation performs no more observed projection work than the single compilation at each checkpoint.`,
            actual: work,
          },
        )
    }
    const actual = trace
      .filter(({ checkpoint }) => checkpoint === `rows`)
      .map(({ value }) => value)
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === (requiredProjection ?? projection),
      )
      ? pass
      : violation(
          `rows`,
          `The public results do not match the set of selected values.`,
          projectedDistinctLaw,
          { actual, expected },
        )
  },
  calibrations: [
    ...distinctProjectionForms.flatMap((projection) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${projection}/${index}: rejects missing source-update reach`,
        law: projectedDistinctLaw,
        history: { constructed: `${projection}/${index}` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
    ),
    ...([`cached functional`, `cached nested structured`] as const).map(
      (projection) => ({
        name: `${projection}: rejects duplicated cached compilation`,
        law: projectedDistinctLaw,
        history: { constructed: `${projection}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `cache work`) return entry
            const { single } = entry.value as { single: number }
            return { ...entry, value: { single, repeated: single + 1 } }
          }),
      }),
    ),
  ],
})

/**
 * DISTINCT reduces one upstream row key before comparing selected values across
 * keys. Positive contributors to that key must agree on the selected value,
 * ordering and outgoing include correlation. A graph with a contradictory
 * contributor rejects before publishing its changes. A settled replacement
 * can change those inputs once its old contributor has retracted. Signed
 * retractions can reduce duplicate support, remove the row, or cancel within
 * one batch. Over-retracting an established row is an explicit invariant
 * witness: its negative total must fail before the result stream publishes.
 *
 * The grammar crosses standalone and inline-include compilation. Each drain
 * records the exported compiler's result deltas and exact frozen diagnostic
 * under development, production, or a synchronously removed process global.
 * These component observations do not claim adapter or facade publication.
 */
const distinctContributionStates = [
  `selected value conflict`,
  `order conflict`,
  `outgoing correlation conflict`,
  `congruent duplicate`,
  `atomic replacement`,
  `partial signed retraction`,
  `full signed retraction`,
  `atomic cancellation`,
  `negative total fault`,
] as const
type DistinctContributionHistory = {
  change: (typeof distinctContributionStates)[number]
  key: number
  value: number
  increment: number
  support: number
  receiving: `standalone` | `inline include`
  mode: `development` | `production` | `processless`
}
type DistinctContributionRow = {
  key: number
  value: number
  rank: number
  route: number
  annotation: number
}
const distinctContributionLaw = `A DISTINCT query reduces signed support to one visible row, removes zero support, and rejects negative totals or incongruent positive contributors before publishing a change for that key.`
const distinctContributionConstructions = distinctContributionStates.flatMap(
  (change) =>
    ([`standalone`, `inline include`] as const).flatMap((receiving) =>
      change === `outgoing correlation conflict` && receiving === `standalone`
        ? []
        : ([`development`, `production`, `processless`] as const).flatMap(
            (mode) =>
              Array.from({ length: 5 }, (_, index) => ({
                change,
                receiving,
                mode,
                index,
              })),
          ),
    ),
)
const contributionConstructionName = ({
  change,
  receiving,
  mode,
  index,
}: (typeof distinctContributionConstructions)[number]) =>
  receiving === `inline include` && mode === `development`
    ? `${change}/${index}`
    : `${receiving}/${mode}/${change}/${index}`
const requiredDistinctContribution = new WeakMap<
  DistinctContributionHistory,
  ReadonlyArray<string>
>()

oracleProperty({
  id: `query.distinct-contribution-congruence`,
  law: {
    statement: distinctContributionLaw,
    authority: `Weighted relations and public keys in Live-query ARCHITECTURE.md, AGENTS.md's fail-fast requirement for contradictory collaborators, and the frozen development/production error-site contract in production-error-messages-oracle.test.ts (maintainer decision 2026-10-07).`,
    limits: `Exported compileQuery with an ordered structured DISTINCT projection, standalone or with one direct inline include. Legal signed histories preserve nonnegative cumulative support. Faults inject incompatible positive contributions or over-retract an established row after initial graph drain. Development, production and synchronous processless graph drains check the frozen diagnostic contract. Records only the compiled parent result stream; no source adapter, materialization callback or recovery after rejection.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/index.ts#canonicalizeSelectedRows`,
  ],
  histories: {
    arbitrary: fc.record({
      change: fc.constantFrom(...distinctContributionStates),
      key: fc.integer({ min: 1, max: 100 }),
      value: fc.integer({ min: -100, max: 100 }),
      increment: fc.integer({ min: 1, max: 20 }),
      support: fc.integer({ min: 2, max: 8 }),
      receiving: fc.constantFrom(
        `standalone` as const,
        `inline include` as const,
      ),
      mode: fc.constantFrom(
        `development` as const,
        `production` as const,
        `processless` as const,
      ),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: [
      ...distinctContributionStates,
      ...distinctContributionConstructions
        .filter(({ index }) => index === 0)
        .map(({ change, receiving, mode }) => `${receiving}/${mode}/${change}`),
    ],
    constructed: distinctContributionConstructions.map((construction) => ({
      name: contributionConstructionName(construction),
      enters: [
        construction.change,
        `${construction.receiving}/${construction.mode}/${construction.change}`,
      ],
      build(sample: DistinctContributionHistory) {
        const { change, receiving, mode } = construction
        const history = { ...sample, change, receiving, mode }
        requiredDistinctContribution.set(history, [
          change,
          `${receiving}/${mode}/${change}`,
        ])
        return history
      },
    })),
  },
  resolve(history) {
    const first: DistinctContributionRow = {
      key: history.key,
      value: history.value,
      rank: history.value + 10,
      route: history.value + 20,
      annotation: 0,
    }
    const second = { ...first, annotation: 1 }
    switch (history.change) {
      case `selected value conflict`:
      case `atomic replacement`:
        second.value += history.increment
        break
      case `order conflict`:
        second.rank += history.increment
        break
      case `outgoing correlation conflict`:
        second.route += history.increment
        break
    }
    const receiving =
      history.change === `outgoing correlation conflict`
        ? (`inline include` as const)
        : history.receiving
    // The history describes source facts and signed changes; the independent
    // model below integrates them without invoking a graph classifier.
    const updates: Array<[DistinctContributionRow, number]> =
      history.change === `partial signed retraction`
        ? [[first, 1 - history.support]]
        : history.change === `full signed retraction`
          ? [[first, -history.support]]
          : history.change === `negative total fault`
            ? [[first, -history.support - history.increment]]
            : history.change === `atomic cancellation`
              ? [
                  [second, history.support],
                  [second, -history.support],
                ]
              : history.change === `atomic replacement`
                ? [
                    [second, history.support],
                    [first, -history.support],
                  ]
                : [[second, history.support]]
    return {
      ...history,
      receiving,
      first,
      second,
      updates,
      requiredState: requiredDistinctContribution.get(history),
    }
  },
  model({ first, updates, support, receiving, mode }) {
    // Integrate contributions by authored row identity. The current relation,
    // rather than the order of messages within a batch, determines visibility.
    // A negative incoming delta retracts that same contribution. Legal batches
    // keep its cumulative support nonnegative; they do not authorize arbitrary
    // mixed-sign retained relations. The over-retraction family is an explicit
    // invariant fault, whose negative total must reject before publication.
    const current = new Map<DistinctContributionRow, number>([[first, support]])
    for (const [row, weight] of updates)
      current.set(row, (current.get(row) ?? 0) + weight)
    const total = [...current.values()].reduce((sum, weight) => sum + weight, 0)
    const positive = [...current]
      .filter(([, weight]) => weight > 0)
      .map(([row]) => row)
    const conflict = positive.some(
      (row) =>
        row.value !== positive[0]!.value ||
        row.rank !== positive[0]!.rank ||
        (receiving === `inline include` && row.route !== positive[0]!.route),
    )
    const code = total < 0 ? 129 : conflict ? 131 : undefined
    const failure =
      code === undefined
        ? null
        : {
            errorClass: `Error`,
            message:
              mode === `development`
                ? code === 129
                  ? `Query row has negative multiplicity`
                  : `Query contributors with the same row key are not congruent`
                : `TanStack DB error ${code}: https://tanstack.com/db/latest/docs/errors#error-${code}`,
          }
    const visibleValue = total > 0 ? positive[0]!.value : undefined
    return {
      initial: { failure: null, deltas: [{ value: first.value, weight: 1 }] },
      change: {
        failure,
        deltas:
          code !== undefined || visibleValue === first.value
            ? []
            : [
                { value: first.value, weight: -1 },
                ...(visibleValue === undefined
                  ? []
                  : [{ value: visibleValue, weight: 1 }]),
              ],
      },
    }
  },
  async driver({ first, updates, support, change, receiving, mode }, observe) {
    const parents = createCollection(
      mockSyncCollectionOptions<DistinctContributionRow>({
        id: `distinct-contribution-parent`,
        getKey: (row) => row.key,
        initialData: [],
      }),
    )
    const children = createCollection(
      mockSyncCollectionOptions<{ id: number; owner: number }>({
        id: `distinct-contribution-child`,
        getKey: (row) => row.id,
        initialData: [],
      }),
    )
    await withOracleCleanup(() => {
      const graph = new D2()
      const row = graph.newInput<[number, DistinctContributionRow]>()
      const child = graph.newInput<[number, { id: number; owner: number }]>()
      const base = new Query().from({ row: parents })
      const query = (
        receiving === `inline include`
          ? base.select(({ row: parent }) => ({
              value: parent.value,
              children: toArray(
                new Query()
                  .from({ child: children })
                  .where(({ child: entry }) => eq(entry.owner, parent.route))
                  .select(({ child: entry }) => ({ id: entry.id })),
              ),
            }))
          : base.select(({ row: parent }) => ({ value: parent.value }))
      )
        .orderBy(({ row: parent }) => parent.rank)
        .distinct()
      const compiled = compileQuery(
        getQueryIR(query),
        { row, child },
        { [parents.id]: parents, [children.id]: children },
        {},
        {},
        new Set(),
        {},
        () => {},
      )
      const received: Array<{ value: number; weight: number }> = []
      compiled.pipeline.pipe(
        output((message) => {
          for (const [[, [selected]], weight] of message.getInner()) {
            received.push({
              value: (selected as { value: number }).value,
              weight,
            })
          }
        }),
      )
      const drain = (checkpoint: string) => {
        let modeEntered = false
        let failure: { errorClass: string; message: string } | null = null
        const runtimeProcess = process
        const previousEnvironment = runtimeProcess.env.NODE_ENV
        const descriptor = Object.getOwnPropertyDescriptor(
          globalThis,
          `process`,
        )
        try {
          if (mode === `processless`)
            Reflect.deleteProperty(globalThis, `process`)
          else Reflect.set(runtimeProcess.env, `NODE_ENV`, mode)
          modeEntered =
            mode === `processless`
              ? typeof process === `undefined`
              : process.env.NODE_ENV === mode
          graph.run()
        } catch (error) {
          failure =
            error instanceof Error
              ? { errorClass: error.constructor.name, message: error.message }
              : { errorClass: typeof error, message: String(error) }
        } finally {
          if (mode === `processless` && descriptor)
            Object.defineProperty(globalThis, `process`, descriptor)
          if (previousEnvironment === undefined)
            Reflect.deleteProperty(runtimeProcess.env, `NODE_ENV`)
          else Reflect.set(runtimeProcess.env, `NODE_ENV`, previousEnvironment)
        }
        observe(checkpoint, {
          failure,
          deltas: received
            .splice(0)
            .sort(
              (left, right) =>
                left.weight - right.weight || left.value - right.value,
            ),
        })
        return modeEntered
      }
      graph.finalize()
      row.sendData([[[first.key, first], support]])
      drain(`initial`)
      row.sendData(
        updates.map(([value, weight]) => [[value.key, value], weight]),
      )
      observe(`reach`, change)
      const modeEntered = drain(`change`)
      if (modeEntered) observe(`reach`, `${receiving}/${mode}/${change}`)
    }, [() => parents.cleanup(), () => children.cleanup()])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of [
      ...Object.entries(expected),
      [
        `reach`,
        plan.requiredState ?? [
          plan.change,
          `${plan.receiving}/${plan.mode}/${plan.change}`,
        ],
      ],
    ] as const) {
      const actual =
        checkpoint === `reach`
          ? trace
              .filter((entry) => entry.checkpoint === `reach`)
              .map((entry) => entry.value)
          : trace.find((entry) => entry.checkpoint === checkpoint)?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `A same-key change did not preserve the established result or reject the inconsistent contributions at the graph boundary.`,
          distinctContributionLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: distinctContributionConstructions.map((construction) => ({
    name: `${contributionConstructionName(construction)} rejects missing constructed reach`,
    law: distinctContributionLaw,
    history: { constructed: contributionConstructionName(construction) },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

type Plan = { worlds: DistinctHistory; requiredStates: ReadonlyArray<string> }
type ReceivingOptions = Omit<
  OraclePropertyOptions<DistinctRecipe, ReadonlyArray<string>, Plan>,
  `id` | `histories`
> & {
  histories: Omit<GeneratedHistories<DistinctRecipe>, `runs` | `fixedSeeds`>
}

function receivingOptions(ordered: boolean): ReceivingOptions {
  const constructionStates = new WeakMap<
    DistinctRecipe,
    ReadonlyArray<string>
  >()
  return {
    law: {
      statement: `Public distinct selections retain one of each positive-support value across collision coexistence, duplicate support, removals and reinsertion after each applied source transaction.`,
      authority: `The shared unique-selection law in distinct-incrementalization-oracle.ts and the public distinct contract in docs/guides/live-queries.md.`,
      limits: `The unchanged immutable two-member collision fixture, anchor and support-cycle grammar; ordered and unordered public Collections. No arbitrary payload, framework render schedule or intermediate source publication claim.`,
    },
    histories: {
      arbitrary: distinctRecipe,
      states: [...DISTINCT_REACH_STATES],
      constructed: [
        {
          name: `collision support cycle`,
          enters: [...DISTINCT_REACH_STATES],
          build: (generated) => {
            const recipe = structuredClone(generated)
            constructionStates.set(recipe, DISTINCT_REACH_STATES)
            return recipe
          },
        },
      ],
    },
    // Resolution expands the same support cycle and generated suffix as the
    // old arbitrary. The outer model carries its existing reach obligations;
    // checkDistinctSnapshot retains the independent selected-value judgment.
    resolve: (recipe) => ({
      worlds: resolveDistinctRecipe(recipe),
      requiredStates: constructionStates.get(recipe) ?? [],
    }),
    model: (plan) => plan.requiredStates,
    driver: async ({ worlds }, observe) => {
      const source = createCollection(
        mockSyncCollectionOptions<{
          id: number
          selected: DistinctValue
        }>({
          id: `distinct-collision-source`,
          getKey: (row) => row.id,
          initialData: [],
        }),
      )
      const query = createLiveQueryCollection({
        startSync: true,
        query: (q) => {
          const selected = q
            .from({ row: source })
            .select(({ row }) => ({
              id: row.selected.id,
              value: row.selected.value,
            }))
            .distinct()
          return ordered
            ? selected.orderBy(({ row }) => row.selected.value)
            : selected
        },
      })
      const retain = query.subscribeChanges(() => {})
      await withOracleCleanup(async () => {
        let previous: Array<number> = []
        for (const [checkpoint, world] of worlds.entries()) {
          source.utils.begin()
          for (let id = 0; id < Math.max(world.length, previous.length); id++) {
            const before = previous[id]
            const after = world[id]
            if (before === after) continue
            if (after === undefined)
              source.utils.write({
                type: `delete`,
                value: { id, selected: { ...values[before!]! } },
              })
            else
              source.utils.write({
                type: before === undefined ? `insert` : `update`,
                value: { id, selected: { ...values[after]! } },
              })
          }
          await source.utils.commit()
          driveDistinctChecked(
            () =>
              checkDistinctSnapshot(
                query.toArray,
                world.map((label) => [{ ...values[label]! }, 1]),
                checkpoint,
              ),
            observe,
          )
          previous = world
        }
        for (const state of distinctReachStates(worlds)) observe(`reach`, state)
      }, [
        () => retain.unsubscribe(),
        () => query.cleanup(),
        () => source.cleanup(),
      ])
    },
    check: checkDistinctCampaign,
  }
}

const unordered = receivingOptions(false)
oracleProperty({
  ...unordered,
  id: `query.distinct-collisions`,
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: { ...unordered.histories, runs: 100, fixedSeeds: [2306] },
  check: checkDistinctCampaign,
})
const ordered = receivingOptions(true)
oracleProperty({
  ...ordered,
  id: `query.distinct-collisions-ordered`,
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
  ],
  histories: { ...ordered.histories, runs: 100, fixedSeeds: [2306] },
  check: checkDistinctCampaign,
})
