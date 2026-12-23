import type { Collection, CollectionImpl } from '../../collection/index.js'
import type { CollectionOptionsIdentity } from '../../collection-options.js'
import type { SingleResult, StringCollationConfig } from '../../types.js'
import type {
  Aggregate,
  BasicExpression,
  Func,
  OrderByDirection,
  PropRef,
  Value,
} from '../ir.js'
import type { InitialQueryBuilder, QueryBuilder } from './index.js'
import type { VirtualRowProps, WithVirtualProps } from '../../virtual-props.js'
import type {
  CaseWhenWrapper,
  ConcatToArrayWrapper,
  IncludeWrapper,
  MaterializeWrapper,
  ToArrayWrapper,
} from './functions.js'

/**
 * Context - The central state container for query builder operations
 *
 * This interface tracks all the information needed to build and type-check queries:
 *
 * **Schema Management**:
 * - `baseSchema`: The original tables/collections from the `from()` clause
 * - `schema`: Current available tables (expands with joins, contracts with subqueries)
 *
 * **Query State**:
 * - `fromSourceName`: Which table was used in `from()` or the first
 *   `unionAll()` source - needed for optionality logic
 * - `hasJoins`: Whether any joins have been added (affects result type inference)
 * - `joinTypes`: Maps table aliases to their join types for optionality calculations
 *
 * **Result Tracking**:
 * - `result`: The final shape after `select()` - undefined until select is called
 *
 * The context evolves through the query builder chain:
 * 1. `from()` sets baseSchema and schema to the same thing
 * 2. `join()` expands schema and sets hasJoins/joinTypes
 * 3. `select()` sets result to the projected shape
 */
export interface Context {
  // The collections available in the base schema
  baseSchema: ContextSchema
  // The current schema available (includes joined collections)
  schema: ContextSchema
  // Optional exact schema for ref callbacks when `schema` must be widened for compatibility
  refsSchema?: ContextSchema
  // the name of the source that was used in the from clause
  fromSourceName: string
  // the source names used in a source-level unionAll clause
  fromSourceNames?: ReadonlyArray<string>
  // Whether this query started with a source-level unionAll
  hasUnionFrom?: true
  // Whether this query has joins
  hasJoins?: boolean
  // Mapping of table alias to join type for easy lookup
  joinTypes?: Record<
    string,
    `inner` | `left` | `right` | `full` | `outer` | `cross`
  >
  // The result type after select (if select has been called)
  result?: any
  // Whether select/fn.select has been called
  hasResult?: true
  // Grouping generates a missing intermediate $key before publication.
  hasGrouping?: true
  hasAggregate?: boolean
  // Single result only (if findOne has been called)
  singleResult?: boolean
}

/**
 * ContextSchema - The shape of available tables/collections in a query context
 *
 * This is simply a record mapping table aliases to their TypeScript types.
 * It evolves as the query progresses:
 * - Initial: Just the `from()` table
 * - After joins: Includes all joined tables with proper optionality
 * - In subqueries: May be a subset of the outer query's schema
 */
export type ContextSchema = Record<string, unknown>

/**
 * Source - Input definition for query builder `from()` and `unionAll()` clauses
 *
 * Maps table aliases to either:
 * - `CollectionImpl`: A database collection/table
 * - `QueryBuilder`: A subquery that can be used as a table
 *
 * Example: `{ users: usersCollection }`
 */
export type Source = {
  [alias: string]:
    | CollectionImpl<any, any, any, any, any>
    | CollectionOptionsIdentity<any, any, any, any, any>
    | QueryBuilder<any>
}

/**
 * InferCollectionType - Extracts the TypeScript type from a CollectionImpl
 *
 * This helper ensures we get the same type that was used when creating the collection itself.
 * This can be an explicit type passed by the user or the schema output type.
 */
export type InferCollectionType<T> =
  T extends CollectionImpl<infer TOutput, infer TKey, any, any, any>
    ? WithVirtualProps<TOutput, TKey>
    : T extends CollectionOptionsIdentity<
          infer TOutput,
          infer TKey,
          any,
          any,
          any
        >
      ? WithVirtualProps<TOutput, TKey>
      : never

/**
 * SchemaFromSource - Converts a Source definition into a ContextSchema
 *
 * This transforms the input to `from()` into the schema format used throughout
 * the query builder. For each alias in the source:
 * - Collections → their inferred TypeScript type
 * - Subqueries → their result type (what they would return if executed)
 *
 * The `Prettify` wrapper ensures clean type display in IDEs.
 */
export type SchemaFromSource<T extends Source> = Prettify<{
  [K in keyof T]: T[K] extends CollectionImpl<any, any, any, any, any>
    ? InferCollectionType<T[K]>
    : T[K] extends CollectionOptionsIdentity<any, any, any, any, any>
      ? InferCollectionType<T[K]>
      : T[K] extends QueryBuilder<infer TContext>
        ? GetRawResult<TContext>
        : never
}>

export type UnionRefsSchema<TSchema extends ContextSchema> = Prettify<{
  [K in keyof TSchema]: TSchema[K] | undefined
}>

type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : false

export type SingleSource<TSource extends Source> =
  IsUnion<keyof TSource & string> extends true ? never : TSource

export type ContextFromSource<TSource extends Source> = {
  baseSchema: SchemaFromSource<TSource>
  schema: SchemaFromSource<TSource>
  fromSourceName: keyof TSource & string
  hasJoins: false
}

export type ContextFromUnionSource<TSource extends Source> =
  IsUnion<keyof TSource & string> extends true
    ? {
        baseSchema: SchemaFromSource<TSource>
        schema: UnionRefsSchema<SchemaFromSource<TSource>>
        fromSourceName: keyof TSource & string
        fromSourceNames: ReadonlyArray<keyof TSource & string>
        hasUnionFrom: true
        hasJoins: false
      }
    : ContextFromSource<TSource>

type ResultFromBranch<TBranch> =
  TBranch extends QueryBuilder<infer TContext> ? GetRawResult<TContext> : never

type UnionBranchResult<TBranches extends ReadonlyArray<QueryBuilder<any>>> =
  ResultFromBranch<TBranches[number]>

declare const BranchUnionRefs: unique symbol

type UnionBranchSchema<TBranches extends ReadonlyArray<QueryBuilder<any>>> =
  UnionBranchResult<TBranches> extends infer TResult
    ? {
        [K in KeysOfUnion<TResult>]: ValueOfUnion<TResult, K>
      }
    : never

export type ContextFromUnionBranches<
  TBranches extends readonly [QueryBuilder<any>, ...Array<QueryBuilder<any>>],
> = {
  baseSchema: UnionBranchSchema<TBranches>
  schema: UnionBranchSchema<TBranches>
  refsSchema: UnionBranchSchema<TBranches>
  fromSourceName: keyof UnionBranchSchema<TBranches> & string
  hasJoins: false
  result: PrettifyIfPlainObject<UnionBranchResult<TBranches>>
  hasResult: true
  [BranchUnionRefs]: UnionBranchResult<TBranches>
}

/**
 * GetAliases - Extracts all table aliases available in a query context
 *
 * Simple utility type that returns the keys of the schema, representing
 * all table/source aliases that can be referenced in the current query.
 */
export type GetAliases<TContext extends Context> = keyof TContext[`schema`]

/**
 * WhereCallback - Type for where/having clause callback functions
 *
 * These callbacks receive a `refs` object containing RefProxy instances for
 * all available tables. The callback should return a boolean expression
 * that will be used to filter query results.
 *
 * Example: `(refs) => eq(refs.users.age, 25)`
 */
export type WhereCallback<TContext extends Context> = (
  refs: RefsForContext<TContext>,
) => any

/**
 * SelectValue - Union of all valid values in a select clause
 *
 * This type defines what can be used as values in the object passed to `select()`.
 *
 * **Core Expression Types**:
 * - `BasicExpression`: Function calls like `upper(users.name)`
 * - `Aggregate`: Aggregations like `count()`, `avg()`
 * - `RefProxy/Ref`: Direct field references like `users.name`
 *
 * **JavaScript Literals** (for constant values in projections):
 * - `string`: String literals like `'active'`, `'N/A'`
 * - `number`: Numeric literals like `0`, `42`, `3.14`
 * - `boolean`: Boolean literals `true`, `false`
 * - `null`: Explicit null values
 *
 * **Advanced Features**:
 * - `undefined`: Allows optional projection values
 * - `{ [key: string]: SelectValue }`: Nested object projection
 *
 * The clean Ref type ensures no internal properties are visible to users.
 *
 * Examples:
 * ```typescript
 * select({
 *   id: users.id,
 *   name: users.name,
 *   status: 'active',        // string literal
 *   priority: 1,             // number literal
 *   verified: true,          // boolean literal
 *   notes: null,             // explicit null
 *   profile: {
 *     name: users.name,
 *     email: users.email
 *   }
 * })
 * ```
 */
type SelectValue =
  | BasicExpression
  | Aggregate
  | Ref
  | RefLeaf<any>
  | string // String literals
  | number // Numeric literals
  | boolean // Boolean literals
  | null // Explicit null
  | undefined // Optional values
  | { [key: string]: SelectValue }
  | Array<RefLeaf<any>>
  | ToArrayWrapper // toArray() wrapped subquery
  | ConcatToArrayWrapper // concat(toArray(...)) wrapped subquery
  | CaseWhenWrapper // conditional projection
  | MaterializeWrapper // materialize() wrapped subquery (Array<T> or T | undefined)
  | IncludeWrapper // include() wrapped subquery (produces a child Collection)

// Recursive shape for select objects allowing nested projections
type SelectShape = { [key: string]: SelectValue | SelectShape }
// Selection inference accepts both row-root refs (with virtual row fields) and
// nested object refs (without them).
type AnyRef<T = any, Nullable extends boolean = false> =
  Ref<T, Nullable, true> | Ref<T, Nullable, false>
export type ScalarSelectValue =
  | BasicExpression
  | Aggregate
  | Ref
  | RefLeaf<any>
  | string
  | number
  | boolean
  | null
  | undefined
export type StringifiableScalar = string | number | boolean | null | undefined

/**
 * SelectObject - Wrapper type for select clause objects
 *
 * This ensures that objects passed to `select()` have valid SelectValue types
 * for all their properties. It's a simple wrapper that provides better error
 * messages when invalid selections are attempted.
 */
export type SelectObject<T extends SelectShape = SelectShape> = T
type RefBrandKeys = typeof RefBrand | typeof NullableBrand
type HasNamedSelectKeys<T> =
  Exclude<keyof T, RefBrandKeys> extends never ? false : true
type IsScalarSelectLike<T> = T extends BasicExpression | Aggregate
  ? true
  : T extends string | number | boolean | null | undefined
    ? true
    : typeof RefBrand extends keyof T
      ? HasNamedSelectKeys<T> extends true
        ? false
        : true
      : false
// A select value must not hold a bare subquery: it needs include(), toArray(),
// or materialize(). The open ref and user-value shapes cannot express this, so
// both select overloads check it. The check stops at wrappers and expressions,
// which hold builders of their own, and a few levels deep.
type ContainsQueryBuilder<
  T,
  TDepth extends Array<unknown> = [],
> = TDepth[`length`] extends 4
  ? false
  : IsAny<T> extends true
    ? false
    : T extends QueryBuilder<any>
      ? true
      : T extends BasicExpression | Aggregate | { readonly __brand: string }
        ? false
        : T extends object
          ? true extends {
              [K in keyof T]-?: ContainsQueryBuilder<T[K], [...TDepth, 0]>
            }[keyof T]
            ? true
            : false
          : false

export type WithoutBareSubquery<T> =
  ContainsQueryBuilder<T> extends true ? never : T

export type NonScalarSelectObject<T> = T extends SelectObject
  ? IsScalarSelectLike<T> extends true
    ? never
    : WithoutBareSubquery<T>
  : never

export type ResultTypeFromSelectValue<TSelectValue> =
  IsAny<TSelectValue> extends true
    ? any
    : WithoutRefBrand<
        NeedsExtraction<TSelectValue> extends true
          ? ExtractExpressionType<TSelectValue>
          : TSelectValue extends ToArrayWrapper<infer T>
            ? Array<T>
            : TSelectValue extends ConcatToArrayWrapper<any>
              ? string
              : TSelectValue extends MaterializeWrapper<infer T, infer IsSingle>
                ? IsSingle extends true
                  ? T | undefined
                  : Array<T>
                : TSelectValue extends {
                      readonly __brand: `CaseWhenWrapper`
                      readonly _result?: infer T
                    }
                  ? ResultTypeFromCaseWhen<T>
                  : TSelectValue extends IncludeWrapper<infer TChildContext>
                    ? Collection<GetResult<TChildContext>>
                    : TSelectValue extends AnyRef<infer _T>
                      ? ExtractRef<TSelectValue>
                      : TSelectValue extends RefLeaf<infer T>
                        ? IsNullableRef<TSelectValue> extends true
                          ? T | undefined
                          : T
                        : TSelectValue extends RefLeaf<infer T> | undefined
                          ? T | undefined
                          : TSelectValue extends RefLeaf<infer T> | null
                            ? IsNullableRef<
                                Exclude<TSelectValue, null>
                              > extends true
                              ? T | null | undefined
                              : T | null
                            : TSelectValue extends
                                  AnyRef<infer _T> | null | undefined
                              ? | ExtractRef<
                                    Exclude<TSelectValue, null | undefined>
                                  >
                                | Extract<TSelectValue, null | undefined>
                              : TSelectValue extends Aggregate<infer T>
                                ? T
                                : TSelectValue extends
                                      | string
                                      | number
                                      | boolean
                                      | null
                                      | undefined
                                  ? TSelectValue
                                  : TSelectValue extends Record<string, any>
                                    ? ResultTypeFromSelect<TSelectValue>
                                    : never
      >

/**
 * ResultTypeFromSelect - Infers the result type from a select object
 *
 * This complex type transforms the input to `select()` into the actual TypeScript
 * type that the query will return. It handles all the different kinds of values
 * that can appear in a select clause:
 *
 * **Ref/RefProxy Extraction**:
 * - `RefProxy<T>` → `T`: Extracts the underlying type
 * - `Ref<T> | undefined` → `T | undefined`: Preserves optionality
 * - `Ref<T> | null` → `T | null`: Preserves nullability
 *
 * **Expression Types**:
 * - `BasicExpression<T>` → `T`: Function results like `upper()` → `string`
 * - `Aggregate<T>` → `T`: Aggregation results like `count()` → `number`
 *
 * **JavaScript Literals** (pass through as-is):
 * - `string` → `string`: String literals remain strings
 * - `number` → `number`: Numeric literals remain numbers
 * - `boolean` → `boolean`: Boolean literals remain booleans
 * - `null` → `null`: Explicit null remains null
 * - `undefined` → `undefined`: Direct undefined values
 *
 * **Nested Objects** (recursive):
 * - Plain objects are recursively processed to handle nested projections
 * - RefProxy objects are detected and their types extracted
 *
 * Example transformation:
 * ```typescript
 * // Input:
 * { id: Ref<number>, name: Ref<string>, status: 'active', count: 42, profile: { bio: Ref<string> } }
 *
 * // Output:
 * { id: number, name: string, status: 'active', count: 42, profile: { bio: string } }
 * ```
 */
export type ResultTypeFromSelect<TSelectObject> =
  IsAny<TSelectObject> extends true
    ? any
    : IsTrueRef<TSelectObject> extends true
      ? ExtractDirectSelectRef<TSelectObject>
      : WithoutRefBrand<
          Prettify<{
            [K in keyof TSelectObject]: NeedsExtraction<
              TSelectObject[K]
            > extends true
              ? ExtractExpressionType<TSelectObject[K]>
              : TSelectObject[K] extends
                    | ToArrayWrapper<unknown>
                    | MaterializeWrapper<unknown, boolean>
                ? ResultTypeFromSelectValue<TSelectObject[K]>
                : TSelectObject[K] extends ConcatToArrayWrapper<any>
                  ? string
                  : TSelectObject[K] extends {
                        readonly __brand: `CaseWhenWrapper`
                        readonly _result?: infer T
                      }
                    ? ResultTypeFromCaseWhen<T>
                    : // include() subquery — produces a child Collection
                      TSelectObject[K] extends IncludeWrapper<
                          infer TChildContext
                        >
                      ? Collection<GetResult<TChildContext>>
                      : // Ref (full object ref or spread with RefBrand) - recursively process properties
                        TSelectObject[K] extends AnyRef<infer _T>
                        ? ExtractRef<TSelectObject[K]>
                        : // RefLeaf (simple property ref like user.name)
                          TSelectObject[K] extends RefLeaf<infer T>
                          ? IsNullableRef<TSelectObject[K]> extends true
                            ? T | undefined
                            : T
                          : // RefLeaf | undefined (schema-optional field)
                            TSelectObject[K] extends
                                RefLeaf<infer T> | undefined
                            ? T | undefined
                            : // RefLeaf | null (schema-nullable field)
                              TSelectObject[K] extends RefLeaf<infer T> | null
                              ? IsNullableRef<
                                  Exclude<TSelectObject[K], null>
                                > extends true
                                ? T | null | undefined
                                : T | null
                              : // Nullable and/or optional object-type schema field
                                TSelectObject[K] extends
                                    AnyRef<infer _T> | null | undefined
                                ? | ExtractRef<
                                      Exclude<
                                        TSelectObject[K],
                                        null | undefined
                                      >
                                    >
                                  | Extract<TSelectObject[K], null | undefined>
                                : TSelectObject[K] extends Aggregate<infer T>
                                  ? T
                                  : TSelectObject[K] extends
                                        | string
                                        | number
                                        | boolean
                                        | null
                                        | undefined
                                    ? TSelectObject[K]
                                    : TSelectObject[K] extends Record<
                                          string,
                                          any
                                        >
                                      ? ResultTypeFromSelect<TSelectObject[K]>
                                      : never
          }>
        >

// Distribute over caseWhen branch unions so projection branches remain a union
// of branch result shapes instead of being merged as one object type.
type ResultTypeFromCaseWhen<T> = T extends unknown
  ? ResultTypeFromSelectValue<T>
  : never

// Extract Ref or subobject with a spread or a Ref.
type ExtractRef<T> = T extends unknown
  ? IsTrueRef<T> extends true
    ? T extends RefLeaf<infer U>
      ? IsNullableRef<T> extends true
        ? U | undefined
        : U
      : never
    : Prettify<ResultTypeFromSelect<WithoutRefBrand<T>>>
  : never

// A direct selection merges a row ref into a new result object. An unmatched
// nullable join therefore produces an empty object instead of `undefined`.
// Keep the row's keys available while making every value optional for that
// unmatched branch.
type ExtractDirectSelectRef<T> =
  IsNullableRef<T> extends true
    ? NonNullable<ExtractRef<T>> | EmptySelectedRef<NonNullable<ExtractRef<T>>>
    : ExtractRef<T>

type EmptySelectedRef<T> = T extends object ? { [K in keyof T]?: never } : never

// A "true" Ref is one that is structurally equivalent to the canonical
// `Ref<U>` shape the query builder produces for its underlying user type
// `U` (taking the ref's own nullability into account). When `T` is a true
// ref, `ExtractRef` can safely return `U` directly; otherwise it must fall
// through to the recursive projection.
//
// Checking only that `T` has "no extra keys" beyond `keyof U` (plus the
// brand/virtual props) is not sufficient. A spread-derived object can keep
// exactly the keys of `U` while:
//   - changing a field's type, e.g. `{ ...u, code: u.slug }`, or
//   - dropping an optional key, e.g. `const { nickname, ...rest } = u`.
// Both must be recursively projected, not collapsed back to `U`. We
// therefore require strict structural equivalence against the canonical ref
// shape rather than a one-directional key-subset check.
type IsTrueRef<T> =
  T extends RefLeaf<infer U>
    ? RefShapeMatches<T, Ref<U, IsNullableRef<T>, true>> extends true
      ? true
      : RefShapeMatches<T, Ref<U, IsNullableRef<T>, false>> extends true
        ? true
        : false
    : false

// Strict structural equivalence between two ref shapes. Unlike plain
// bidirectional assignability, this is sensitive to *key presence* — an
// object that drops an optional key (e.g. `const { nickname, ...rest } = u`)
// is not considered equal to one that keeps `nickname?`, even though the two
// remain mutually assignable. A direct ref (`u.document`, a union member,
// etc.) is exactly the canonical `Ref` shape and matches here, so it returns
// `U` via the fast path; any spread-derived object differs (changed field
// types, dropped keys, or stripped `readonly` modifiers) and instead falls
// through to the recursive projection, which reconstructs the correct type.
type RefShapeMatches<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
    ? true
    : false

// Helper type to extract the underlying type from various expression types
type ExtractExpressionType<T> =
  T extends PropRef<infer U>
    ? U
    : T extends Value<infer U>
      ? U
      : T extends Func<infer U>
        ? U
        : T extends Aggregate<infer U>
          ? U
          : T extends BasicExpression<infer U>
            ? U
            : T

// Helper type to check if a type needs expression type extraction
type NeedsExtraction<T> = T extends
  PropRef<any> | Value<any> | Func<any> | Aggregate<any> | BasicExpression<any>
  ? true
  : false

/**
 * OrderByCallback - Type for orderBy clause callback functions
 *
 * Similar to WhereCallback, these receive refs for all available tables
 * and should return expressions that will be used for sorting.
 *
 * Example: `(refs) => refs.users.createdAt`
 */
export type OrderByCallback<TContext extends Context> = (
  refs: RefsForContext<TContext>,
) => any

/**
 * OrderByOptions - Configuration for orderBy operations
 *
 * Combines direction and null handling with string-specific sorting options.
 * The intersection with StringCollationConfig allows lexical, locale-aware,
 * or custom local string sorting. Nulls default to first in either direction.
 * See the [sorting law](https://tanstack.com/db/latest/docs/guides/sorting).
 */
export type OrderByOptions = {
  direction?: OrderByDirection
  nulls?: `first` | `last`
} & StringCollationConfig

/**
 * CompareOptions - Final resolved options for comparison operations
 *
 * This is the internal type used after all orderBy options have been resolved
 * to their concrete values. Unlike OrderByOptions, all fields are required
 * since defaults have been applied.
 */
export type CompareOptions = StringCollationConfig & {
  direction: OrderByDirection
  nulls: `first` | `last`
}

/**
 * GroupByCallback - Type for groupBy clause callback functions
 *
 * These callbacks receive refs for all available tables and should return
 * expressions that will be used for grouping query results.
 *
 * Example: `(refs) => refs.orders.status`
 */
export type GroupByCallback<TContext extends Context, TKeys = any> = (
  refs: RefsForContext<TContext>,
) => TKeys

// A declared list can admit an empty value. Preserve earlier definite grouping
// while recording that this call alone may contribute no grouping expressions.
export type WithGrouping<TContext extends Context, TKeys> =
  IsAny<TKeys> extends true
    ? TContext & { hasGrouping: true }
    : [TKeys] extends [ReadonlyArray<never>]
      ? TContext
      : [] extends TKeys
        ? TContext & { hasGrouping?: true }
        : TContext & { hasGrouping: true }

/**
 * A callback that an operator value receives before the query supplies its
 * context. Without noImplicitAny, TypeScript skips that inference and the
 * context is `any`; the callback is then untyped, as other unannotated
 * callbacks are in that mode.
 */
export type OperatorCallback<
  TContext extends Context,
  TCallback,
> = 0 extends 1 & TContext ? (refs: any) => any : TCallback

/**
 * JoinOnCallback - Type for join condition callback functions
 *
 * These callbacks receive refs for all available tables (including the newly
 * joined table) and should return a boolean expression defining the join condition.
 *
 * Important: The newly joined table is NOT marked as optional in this callback,
 * even for left/right/full joins, because optionality is applied AFTER the join
 * condition is evaluated.
 *
 * Example: `(refs) => eq(refs.users.id, refs.orders.userId)`
 */
export type JoinOnCallback<TContext extends Context> = (
  refs: RefsForContext<TContext>,
) => any

/**
 * FunctionalHavingRow - Type for the row parameter in functional having callbacks
 *
 * Functional having callbacks receive a namespaced row that includes:
 * - Table data from the schema (when available)
 * - $selected: The SELECT result fields (when select() has been called)
 *
 * After `select()` is called, this type includes `$selected` which provides access
 * to the SELECT result fields via `$selected.fieldName` syntax.
 *
 * Note: When used with GROUP BY, functional having receives `{ $selected: ... }` with the
 * aggregated SELECT results. When used without GROUP BY, it receives the full namespaced row
 * which includes both table data and `$selected`.
 *
 * Example: `({ $selected }) => $selected.sessionCount > 2`
 * Example (no GROUP BY): `(row) => row.user.salary > 70000 && row.$selected.user_count > 2`
 */
export type FunctionalHavingRow<TContext extends Context> = TContext[`schema`] &
  (TContext[`hasResult`] extends true ? { $selected: TContext[`result`] } : {})

/**
 * RefsForContext - Creates ref proxies for all tables/collections in a query context
 *
 * This is the main entry point for creating ref objects in query builder callbacks.
 * For nullable join sides (left/right/full joins), it produces `Ref<T, true>` instead
 * of `Ref<T> | undefined`. This accurately reflects that the proxy object is always
 * present at build time (it's a truthy proxy that records property access paths),
 * while the `Nullable` flag ensures the result type correctly includes `| undefined`.
 *
 * Examples:
 * - Required field: `Ref<User>` → user.name works, result is T
 * - Nullable join side: `Ref<User, true>` → user.name works, result is T | undefined
 *
 * After `select()` is called, this type also includes `$selected` which provides access
 * to the SELECT result fields via `$selected.fieldName` syntax.
 */
type KeysOfUnion<T> = T extends unknown ? keyof T : never
type ValueOfUnion<T, K extends PropertyKey> = T extends unknown
  ? K extends keyof T
    ? T[K]
    : never
  : never
type RefForContextValue<T, Nullable extends boolean = false> = T extends unknown
  ? IsPlainObject<T> extends true
    ? Ref<T, Nullable>
    : RefLeaf<T, Nullable>
  : never
type RefsSchemaForContext<TContext extends Context> =
  `refsSchema` extends keyof TContext
    ? IsExactlyUndefined<TContext[`refsSchema`]> extends true
      ? TContext[`schema`]
      : NonUndefined<TContext[`refsSchema`]>
    : TContext[`schema`]

type IsNullableContextKey<TContext extends Context, K extends PropertyKey> =
  TContext[`joinTypes`] extends Record<string, any>
    ? K extends keyof TContext[`joinTypes`]
      ? Extract<TContext[`joinTypes`][K], `left` | `full`> extends never
        ? false
        : true
      : K extends FromSourceNamesForOptionality<TContext>
        ? TContext[`hasUnionFrom`] extends true
          ? true
          : HasRightOrFullJoin<TContext>
        : false
    : K extends FromSourceNamesForOptionality<TContext>
      ? TContext[`hasUnionFrom`] extends true
        ? true
        : HasRightOrFullJoin<TContext>
      : false

type RefForContextSchemaValue<
  T,
  ForceNullable extends boolean,
> = ForceNullable extends true
  ? RefForContextValue<NonNullable<T>, true>
  : IsNonExactOptional<T> extends true
    ? IsNonExactNullable<T> extends true
      ? RefForOptionalNullableContextValue<NonUndefined<T>>
      : RefForContextValue<NonUndefined<T>, true>
    : IsNonExactNullable<T> extends true
      ? RefForContextValue<NonNull<T>, true> | Extract<T, null>
      : RefForContextValue<T>

type RefForOptionalNullableContextValue<T> = T extends null
  ? null
  : RefForContextValue<T, true>

type RefsForBranchResult<T, ForceNullable extends boolean> = T extends unknown
  ? {
      [K in keyof T]: ForceNullable extends true
        ? RefForContextValue<T[K], true>
        : RefForContextSchemaValue<T[K], false>
    }
  : never

type BranchUnionResultRefs<TContext extends Context> =
  typeof BranchUnionRefs extends keyof TContext
    ? RefsForBranchResult<
        TContext[typeof BranchUnionRefs],
        HasRightOrFullJoin<TContext>
      >
    : object

type JoinedRefsForContext<TContext extends Context> =
  TContext[`joinTypes`] extends Record<string, any>
    ? {
        [
          K in keyof TContext[`joinTypes`] & keyof TContext[`schema`]
        ]: RefForContextSchemaValue<
          TContext[`schema`][K],
          IsNullableContextKey<TContext, K>
        >
      }
    : object

export type RefsForContext<TContext extends Context> = {
  [
    K in Exclude<
      KeysOfUnion<RefsSchemaForContext<TContext>>,
      | keyof JoinedRefsForContext<TContext>
      | keyof BranchUnionResultRefs<TContext>
    >
  ]: RefForContextSchemaValue<
    ValueOfUnion<RefsSchemaForContext<TContext>, K>,
    IsNullableContextKey<TContext, K>
  >
} & (TContext[`hasResult`] extends true
  ? { $selected: Ref<TContext[`result`]> }
  : {}) &
  BranchUnionResultRefs<TContext> &
  JoinedRefsForContext<TContext>

/**
 * Type Detection Helpers
 *
 * These helpers distinguish between different kinds of optionality/nullability:
 * - IsExactlyUndefined: T is literally `undefined` (not `string | undefined`)
 * - IsOptional: T includes undefined (like `string | undefined`)
 * - IsExactlyNull: T is literally `null` (not `string | null`)
 * - IsNullable: T includes null (like `string | null`)
 * - IsNonExactOptional: T includes undefined but is not exactly undefined
 * - IsNonExactNullable: T includes null but is not exactly null
 *
 * The [T] extends [undefined] pattern prevents distributive conditional types,
 * ensuring we check the exact type rather than distributing over union members.
 */

// Helper type to check if T is exactly undefined
type IsExactlyUndefined<T> = [T] extends [undefined] ? true : false

// Helper type to check if T is exactly null
type IsExactlyNull<T> = [T] extends [null] ? true : false

// Helper type to check if T includes undefined (is optional)
type IsOptional<T> = undefined extends T ? true : false

// Helper type to check if T includes null (is nullable)
type IsNullable<T> = null extends T ? true : false

// Helper type to check if T is optional but not exactly undefined
type IsNonExactOptional<T> =
  IsOptional<T> extends true
    ? IsExactlyUndefined<T> extends false
      ? true
      : false
    : false

// Helper type to check if T is nullable but not exactly null
type IsNonExactNullable<T> =
  IsNullable<T> extends true
    ? IsExactlyNull<T> extends false
      ? true
      : false
    : false

/**
 * Type Extraction Helpers
 *
 * These helpers extract the "useful" part of a type by removing null/undefined:
 * - NonUndefined: `string | undefined` → `string` (preserves null if present)
 * - NonNull: `string | null` → `string` (preserves undefined if present)
 *
 * These are used when we need to handle optional and nullable types separately.
 * For cases where both null and undefined should be removed, use TypeScript's
 * built-in NonNullable<T> instead.
 */

// Helper type to extract non-undefined type
type NonUndefined<T> = T extends undefined ? never : T

// Helper type to extract non-null type
type NonNull<T> = T extends null ? never : T

/**
 * Virtual properties available on row-root Ref types in query builders.
 * These allow querying on sync status, origin, key, and collection ID.
 *
 * @example
 * ```typescript
 * // Filter by sync status
 * .where(({ user }) => eq(user.$hasPendingWrites, false))
 *
 * // Filter by origin
 * .where(({ order }) => eq(order.$origin, 'local'))
 *
 * // Access key in select
 * .select(({ user }) => ({
 *   key: user.$key,
 *   collectionId: user.$collectionId,
 * }))
 * ```
 */
type VirtualPropsRef<TKey extends string | number = string | number> = {
  readonly [K in keyof VirtualRowProps<TKey>]: RefLeaf<VirtualRowProps<TKey>[K]>
}

/**
 * Ref - The user-facing ref interface for the query builder
 *
 * This is a clean type that represents a reference to a value in the query,
 * designed for optimal IDE experience without internal implementation details.
 * It provides a recursive interface that allows nested property access while
 * preserving optionality and nullability correctly.
 *
 * The `Nullable` parameter indicates whether this ref comes from a nullable
 * join side (left/right/full). When `true`, the `Nullable` flag propagates
 * through all nested property accesses, ensuring the result type includes
 * `| undefined` for all fields accessed through this ref.
 *
 * Inferred row-root refs include virtual properties ($hasPendingWrites, $origin,
 * $key, $collectionId) for querying on row metadata. The default exported `Ref<T>`
 * shape is suitable for reusable helpers that can accept either a row root or
 * a recursively traversed user object, so it does not require those fields.
 * Use `Ref<T, false, true>` when a helper specifically requires a row root.
 *
 * Example usage:
 * ```typescript
 * // Clean interface - no internal properties visible
 * const users: Ref<{ id: number; profile?: { bio: string } }> = { ... }
 * users.id // Ref<number> - clean display
 * users.profile?.bio // Ref<string> - nested optional access works
 * const rootUsers: Ref<{ id: number }, false, true> = { ... }
 * rootUsers.$hasPendingWrites // RefLeaf<boolean> - row-root virtual property access
 *
 * // Nullable ref (left/right/full join side):
 * select(({ dept }) => ({ name: dept.name })) // result: string | undefined
 *
 * // Spread operations work cleanly:
 * select(({ user }) => ({ ...user })) // Returns User type, not Ref types
 * ```
 */
export type Ref<
  T = any,
  Nullable extends boolean = false,
  IncludeVirtualProps extends boolean = false,
> = T extends unknown ? RefBranch<T, Nullable, IncludeVirtualProps> : never

type RefBranch<
  T,
  Nullable extends boolean,
  IncludeVirtualProps extends boolean,
> = {
  [K in keyof T]: IsNonExactOptional<T[K]> extends true
    ? IsNonExactNullable<T[K]> extends true
      ? // Both optional and nullable
        IsPlainObject<NonNullable<T[K]>> extends true
        ? Ref<NonNullable<T[K]>, Nullable, false> | null | undefined
        : RefLeaf<NonUndefined<T[K]>, Nullable> | undefined
      : // Optional only
        IsPlainObject<NonUndefined<T[K]>> extends true
        ? Ref<NonUndefined<T[K]>, Nullable, false> | undefined
        : RefLeaf<NonUndefined<T[K]>, Nullable> | undefined
    : IsNonExactNullable<T[K]> extends true
      ? // Nullable only
        IsPlainObject<NonNull<T[K]>> extends true
        ? Ref<NonNull<T[K]>, Nullable, false> | null
        : RefLeaf<NonNull<T[K]>, Nullable> | null
      : // Required
        IsPlainObject<T[K]> extends true
        ? Ref<T[K], Nullable, false>
        : RefLeaf<T[K], Nullable>
} & RefLeaf<T, Nullable> &
  (IncludeVirtualProps extends true ? VirtualPropsRef : {})

/**
 * Ref - The user-facing ref type with clean IDE display
 *
 * An opaque branded type that represents a reference to a value in a query.
 * This shows as `Ref<T>` in the IDE without exposing internal structure.
 *
 * Example usage:
 * - Ref<number> displays as `Ref<number>` in IDE
 * - Ref<string> displays as `Ref<string>` in IDE
 * - No internal properties like __refProxy, __path, __type are visible
 */
declare const RefBrand: unique symbol
declare const NullableBrand: unique symbol
export type RefLeaf<T = any, Nullable extends boolean = false> = {
  readonly [RefBrand]?: T
} & ([Nullable] extends [true] ? { readonly [NullableBrand]?: true } : {})

// Detect NullableBrand by checking for the key's presence
export type IsNullableRef<T> = typeof NullableBrand extends keyof T
  ? true
  : false

// Remove brands per union member so Omit preserves discriminant-specific fields.
type WithoutRefBrand<T> = T extends unknown
  ? IsPlainObject<T> extends true
    ? Extract<keyof T, RefBrandKeys> extends never
      ? T
      : Omit<T, RefBrandKeys>
    : T
  : never

/**
 * MergeContextWithJoinType - Creates a new context after a join operation
 *
 * This is the core type that handles the complex logic of merging schemas
 * when tables are joined, applying the correct optionality based on join type.
 *
 * **Key Responsibilities**:
 * 1. **Schema Merging**: Combines existing schema with newly joined tables
 * 2. **Optionality Logic**: Applies join-specific optionality rules:
 *    - `LEFT JOIN`: New table becomes optional
 *    - `RIGHT JOIN`: Existing tables become optional
 *    - `FULL JOIN`: Both existing and new become optional
 *    - `INNER JOIN`: No tables become optional
 * 3. **State Tracking**: Updates hasJoins and joinTypes for future operations
 *
 * **Context Evolution**:
 * - `baseSchema`: Unchanged (always the original `from()` tables)
 * - `schema`: Expanded with new tables and proper optionality
 * - `hasJoins`: Set to true
 * - `joinTypes`: Updated to track this join type
 * - `result`: Preserved from previous operations
 * - All other context state is preserved
 */
export type MergeContextWithJoinType<
  TContext extends Context,
  TNewSchema extends ContextSchema,
  TJoinType extends `inner` | `left` | `right` | `full` | `outer` | `cross`,
> = Omit<TContext, `schema` | `refsSchema` | `hasJoins` | `joinTypes`> & {
  baseSchema: TContext[`baseSchema`]
  // Apply optionality immediately to the schema
  schema: ApplyJoinOptionalityToMergedSchema<
    TContext[`schema`],
    TNewSchema,
    TJoinType,
    FromSourceNamesForOptionality<TContext>
  >
  refsSchema: ApplyJoinOptionalityToMergedSchema<
    RefsSchemaForContext<TContext>,
    TNewSchema,
    TJoinType,
    FromSourceNamesForOptionality<TContext>
  >
  fromSourceName: TContext[`fromSourceName`]
  hasJoins: true
  // Track join types for reference
  joinTypes: (TContext[`joinTypes`] extends Record<string, any>
    ? TContext[`joinTypes`]
    : {}) & {
    [K in keyof TNewSchema & string]: TJoinType
  }
}

/**
 * ApplyJoinOptionalityToMergedSchema - Applies optionality rules when merging schemas
 *
 * This type implements the SQL join optionality semantics:
 *
 * **For Existing Tables**:
 * - `RIGHT JOIN` or `FULL JOIN`: Main table (from fromSourceName) becomes optional
 * - Other join types: Existing tables keep their current optionality
 * - Previously joined tables: Keep their already-applied optionality
 *
 * **For New Tables**:
 * - `LEFT JOIN` or `FULL JOIN`: New table becomes optional
 * - `INNER JOIN` or `RIGHT JOIN`: New table remains required
 *
 * **Examples**:
 * ```sql
 * FROM users LEFT JOIN orders  -- orders becomes optional
 * FROM users RIGHT JOIN orders -- users becomes optional
 * FROM users FULL JOIN orders  -- both become optional
 * FROM users INNER JOIN orders -- both remain required
 * ```
 *
 * The intersection (&) ensures both existing and new schemas are merged
 * into a single type while preserving all table references.
 */
export type ApplyJoinOptionalityToMergedSchema<
  TExistingSchema extends ContextSchema,
  TNewSchema extends ContextSchema,
  TJoinType extends `inner` | `left` | `right` | `full` | `outer` | `cross`,
  TFromSourceNames extends string,
> = {
  // Apply optionality to existing schema based on new join type
  [K in keyof TExistingSchema]: K extends TFromSourceNames
    ? // Main table becomes optional if the new join is a right or full join
      TJoinType extends `right` | `full`
      ? TExistingSchema[K] | undefined
      : TExistingSchema[K]
    : // Other tables remain as they are (already have their optionality applied)
      TExistingSchema[K]
} & {
  // Apply optionality to new schema based on join type
  [K in keyof TNewSchema]: TJoinType extends `left` | `full`
    ? // New table becomes optional for left and full joins
      TNewSchema[K] | undefined
    : // New table is required for inner and right joins
      TNewSchema[K]
}

/**
 * Utility type to infer the query result size (single row or an array)
 */
export type InferResultType<TContext extends Context> =
  TContext extends SingleResult
    ? GetResult<TContext> | undefined
    : Array<GetResult<TContext>>

type WithVirtualPropsIfAttachable<TResult> = TResult extends unknown
  ? TResult extends object
    ? IsPlainObject<TResult> extends true
      ? WithRequiredVirtualProps<TResult>
      : TResult
    : TResult
  : never

// Publication replaces every reserved field, including authored collisions and
// absent fields from unmatched whole-row selections. Intersecting would turn
// an authored incompatible field into never instead of publishing metadata.
type WithRequiredVirtualProps<T extends object> = WithVirtualProps<
  Omit<T, keyof VirtualRowProps>,
  string | number
>

type OptionalKeys<T> = {
  [K in keyof T]-?: {} extends Pick<T, K> ? K : never
}[keyof T]

type PrettifyIfPlainObject<T> =
  IsPlainObject<T> extends true
    ? OptionalKeys<T> extends never
      ? Prettify<T>
      : T
    : T
type FromSourceNamesForOptionality<TContext extends Context> =
  TContext[`fromSourceNames`] extends ReadonlyArray<infer TName>
    ? TName & string
    : TContext[`fromSourceName`]
type HasRightOrFullJoin<TContext extends Context> =
  TContext[`joinTypes`] extends Record<string, infer TJoinType>
    ? Extract<TJoinType, `right` | `full`> extends never
      ? false
      : true
    : false
type JoinedOnlyUnionFromResult<
  TBaseSchema extends ContextSchema,
  TSchema extends ContextSchema,
> = Prettify<
  {
    [P in keyof TBaseSchema]?: undefined
  } & {
    [P in Exclude<keyof TSchema, keyof TBaseSchema>]: TSchema[P]
  }
>
type UnionFromResult<
  TBaseSchema extends ContextSchema,
  TSchema extends ContextSchema,
  THasJoinedOnlyBranch extends boolean = false,
> =
  | {
      [K in keyof TBaseSchema]: Prettify<
        {
          [P in K]: NonUndefined<TSchema[Extract<P, keyof TSchema>]>
        } & {
          [P in Exclude<keyof TBaseSchema, K>]?: undefined
        } & {
          [P in Exclude<keyof TSchema, keyof TBaseSchema>]: TSchema[P]
        }
      >
    }[keyof TBaseSchema]
  | (THasJoinedOnlyBranch extends true
      ? JoinedOnlyUnionFromResult<TBaseSchema, TSchema>
      : never)
type ResultValue<TContext extends Context> = TContext[`hasResult`] extends true
  ? WithVirtualPropsIfAttachable<TContext[`result`]>
  : TContext[`hasUnionFrom`] extends true
    ? UnionFromResult<
        TContext[`baseSchema`],
        TContext[`schema`],
        HasRightOrFullJoin<TContext>
      >
    : TContext[`hasJoins`] extends true
      ? TContext[`schema`]
      : TContext[`schema`][TContext[`fromSourceName`]]

/**
 * GetResult - Determines the final result type of a query
 *
 * This type implements the logic for what a query returns based on its current state:
 *
 * **Priority Order**:
 * 1. **Explicit Result**: If `select()` was called, use the projected type
 * 2. **Join Query**: If joins exist, return all tables with proper optionality
 * 3. **Single Table**: Return just the main table from `from()`
 *
 * **Examples**:
 * ```typescript
 * // Single table query:
 * from({ users }).where(...) // → User[]
 *
 * // Join query without select:
 * from({ users }).leftJoin({ orders }, ...) // → { users: User, orders: Order | undefined }[]
 *
 * // Query with select:
 * from({ users }).select({ id: users.id, name: users.name }) // → { id: number, name: string }[]
 * ```
 *
 * The `Prettify` wrapper ensures clean type display in IDEs by flattening
 * complex intersection types into readable object types.
 */
// QueryRef sources and inline materialization expose the authored selection.
// Grouping alone contributes a missing public key; it supplies no Collection
// attribution and never replaces an explicitly authored field.
type WithGroupKey<T, Optional extends boolean = false> = T extends object
  ? `$key` extends keyof T
    ? T
    : T &
        (Optional extends true
          ? { readonly $key?: string | number }
          : { readonly $key: string | number })
  : T

export type GetRawResult<TContext extends Context> =
  TContext[`hasResult`] extends true
    ? TContext[`hasGrouping`] extends true
      ? WithGroupKey<TContext[`result`]>
      : TContext[`hasAggregate`] extends true
        ? WithGroupKey<TContext[`result`]>
        : `hasGrouping` extends keyof TContext
          ? WithGroupKey<TContext[`result`], true>
          : TContext[`result`]
    : ResultValue<TContext>

// Inline materialization bypasses a child Collection, so selected child values
// do not pass through Collection enrichment and must keep their runtime shape.
export type GetInlineResult<TContext extends Context> = GetRawResult<TContext>

export type GetResult<TContext extends Context> = Prettify<
  ResultValue<TContext>
>

type IsExactlyContext<TContext extends Context> = [Context] extends [TContext]
  ? [TContext] extends [Context]
    ? true
    : false
  : false

type RootScalarResultError = {
  readonly __tanstackDbRootQueryError__: `Top-level scalar results are not supported by createLiveQueryCollection() or queryOnce(). Return an object, or use the scalar query inside toArray(...) or concat(toArray(...)).`
}

export type RootObjectResultConstraint<TContext extends Context> =
  IsExactlyContext<TContext> extends true
    ? unknown
    : GetResult<TContext> extends object
      ? unknown
      : RootScalarResultError

type ContextFromQueryBuilder<TQuery extends QueryBuilder<any>> =
  TQuery extends QueryBuilder<infer TContext> ? TContext : never

export type RootQueryBuilder<TQuery extends QueryBuilder<any>> = TQuery &
  RootObjectResultConstraint<ContextFromQueryBuilder<TQuery>>

export type RootQueryFn<TQuery extends QueryBuilder<any>> = (
  q: InitialQueryBuilder,
) => RootQueryBuilder<TQuery>

export type RootQueryResult<TContext extends Context> =
  IsExactlyContext<TContext> extends true
    ? any
    : GetResult<TContext> extends object
      ? GetResult<TContext>
      : never

/**
 * ApplyJoinOptionalityToSchema - Legacy helper for complex join scenarios
 *
 * This type was designed to handle complex scenarios with multiple joins
 * where the optionality of tables might be affected by subsequent joins.
 * Currently used in advanced join logic, but most cases are handled by
 * the simpler `ApplyJoinOptionalityToMergedSchema`.
 *
 * **Logic**:
 * 1. **Main Table**: Becomes optional if ANY right or full join exists in the chain
 * 2. **Joined Tables**: Check their specific join type for optionality
 * 3. **Complex Cases**: Handle scenarios where subsequent joins affect earlier tables
 *
 * This is primarily used for edge cases and may be simplified in future versions
 * as the simpler merge-based approach covers most real-world scenarios.
 */
export type ApplyJoinOptionalityToSchema<
  TSchema extends ContextSchema,
  TJoinTypes extends Record<string, string>,
  TFromSourceName extends string,
> = {
  [K in keyof TSchema]: K extends TFromSourceName
    ? // Main table (from source) - becomes optional if ANY right or full join exists
      HasJoinType<TJoinTypes, `right` | `full`> extends true
      ? TSchema[K] | undefined
      : TSchema[K]
    : // Joined table - check its specific join type AND if it's affected by subsequent joins
      K extends keyof TJoinTypes
      ? TJoinTypes[K] extends `left` | `full`
        ? TSchema[K] | undefined
        : // For inner/right joins, check if this table becomes optional due to subsequent right/full joins
          // that don't include this table
          IsTableMadeOptionalBySubsequentJoins<
              K,
              TJoinTypes,
              TFromSourceName
            > extends true
          ? TSchema[K] | undefined
          : TSchema[K]
      : TSchema[K]
}

/**
 * IsTableMadeOptionalBySubsequentJoins - Checks if later joins affect table optionality
 *
 * This helper determines if a table that was initially required becomes optional
 * due to joins that happen later in the query chain.
 *
 * **Current Implementation**:
 * - Main table: Becomes optional if any right/full joins exist
 * - Joined tables: Not affected by subsequent joins (simplified model)
 *
 * This is a conservative approach that may be extended in the future to handle
 * more complex join interaction scenarios.
 */
type IsTableMadeOptionalBySubsequentJoins<
  TTableAlias extends string | number | symbol,
  TJoinTypes extends Record<string, string>,
  TFromSourceName extends string,
> = TTableAlias extends TFromSourceName
  ? // Main table becomes optional if there are any right or full joins
    HasJoinType<TJoinTypes, `right` | `full`>
  : // Joined tables are not affected by subsequent joins in our current implementation
    false

/**
 * HasJoinType - Utility to check if any join in a chain matches target types
 *
 * This type searches through all recorded join types to see if any match
 * the specified target types. It's used to implement logic like "becomes optional
 * if ANY right or full join exists in the chain".
 *
 * **How it works**:
 * 1. Maps over all join types, checking each against target types
 * 2. Creates a union of boolean results
 * 3. Uses `true extends Union` pattern to check if any were true
 *
 * **Example**:
 * ```typescript
 * HasJoinType<{ orders: 'left', products: 'right' }, 'right' | 'full'>
 * // → true (because products is a right join)
 * ```
 */
export type HasJoinType<
  TJoinTypes extends Record<string, string>,
  TTargetTypes extends string,
> = true extends {
  [K in keyof TJoinTypes]: TJoinTypes[K] extends TTargetTypes ? true : false
}[keyof TJoinTypes]
  ? true
  : false

/**
 * MergeContextForJoinCallback - Special context for join condition callbacks
 *
 * This type creates a context specifically for the `onCallback` parameter of join operations.
 * The key difference from `MergeContextWithJoinType` is that NO optionality is applied here.
 *
 * **Why No Optionality?**
 * In SQL, join conditions are evaluated BEFORE optionality is determined. Both tables
 * must be treated as available (non-optional) within the join condition itself.
 * Optionality is only applied to the result AFTER the join logic executes.
 *
 * **Example**:
 * ```typescript
 * .from({ users })
 * .leftJoin({ orders }, ({ users, orders }) => {
 *   // users is NOT optional here - we can access users.id directly
 *   // orders is NOT optional here - we can access orders.userId directly
 *   return eq(users.id, orders.userId)
 * })
 * .where(({ orders }) => {
 *   // NOW orders is optional because it's after the LEFT JOIN
 *   return orders?.status === 'pending'
 * })
 * ```
 *
 * The simple intersection (&) merges schemas without any optionality transformation.
 */
export type MergeContextForJoinCallback<
  TContext extends Context,
  TNewSchema extends ContextSchema,
> = Omit<TContext, `schema` | `refsSchema` | `hasJoins` | `joinTypes`> & {
  baseSchema: TContext[`baseSchema`]
  // Merge schemas without applying join optionality - both are non-optional in join condition
  schema: TContext[`schema`] & TNewSchema
  refsSchema: RefsSchemaForContext<TContext> & TNewSchema
  fromSourceName: TContext[`fromSourceName`]
  hasJoins: true
  joinTypes: (TContext[`joinTypes`] extends Record<string, any>
    ? TContext[`joinTypes`]
    : {}) & {
    [K in keyof TNewSchema & string]: `inner`
  }
}

/**
 * WithResult - Updates a context with a new result type after select()
 *
 * This utility type is used internally when the `select()` method is called
 * to update the context with the projected result type. It preserves all
 * other context properties while replacing the `result` field.
 *
 * **Usage**:
 * When `select()` is called, the query builder uses this type to create
 * a new context where `result` contains the shape of the selected fields.
 *
 * The double `Prettify` ensures both the overall context and the nested
 * result type display cleanly in IDEs.
 */
// Stop at query helpers and expressions: their internals are not fields of
// this selection. Aggregates in nested structured projections belong to it.
type SameAggregateAncestor<T, TAncestors extends ReadonlyArray<unknown>> = {
  [K in keyof TAncestors]: (<U>() => U extends T ? 1 : 2) extends <
    U,
  >() => U extends TAncestors[K] ? 1 : 2
    ? true
    : false
}[number]

export type ContainsAggregate<
  T,
  TAncestors extends ReadonlyArray<unknown> = [],
> =
  IsAny<T> extends true
    ? false
    : T extends Aggregate
      ? true
      : T extends BasicExpression | CaseWhenWrapper
        ? T extends { readonly __hasAggregate: true }
          ? true
          : false
        : typeof RefBrand extends keyof T
          ? false
          : T extends {
                readonly __brand:
                  | `IncludeWrapper`
                  | `ToArrayWrapper`
                  | `ConcatToArrayWrapper`
                  | `MaterializeWrapper`
                  | `CaseWhenWrapper`
              }
            ? false
            : true extends SameAggregateAncestor<T, TAncestors>
              ? false
              : T extends ReadonlyArray<infer TItem>
                ? ContainsAggregate<TItem, [...TAncestors, T]>
                : IsPlainObject<T> extends true
                  ? true extends ContainsAggregate<
                      T[keyof T],
                      [...TAncestors, T]
                    >
                    ? true
                    : false
                  : false

export type WithResult<
  TContext extends Context,
  TResult,
  TSelection = unknown,
> = Prettify<
  Omit<TContext, `result` | `hasResult` | `hasAggregate`> &
    Pick<TContext, `baseSchema` | `schema` | `fromSourceName`> & {
      result: PrettifyIfPlainObject<TResult>
      hasResult: true
      hasAggregate: ContainsAggregate<TSelection>
    }
>

/**
 * Prettify - Utility type for clean IDE display
 */
export type Prettify<T> = {
  [K in keyof T]: T[K]
} & {}

/**
 * IsPlainObject - Utility type to check if T is a plain object
 *
 * Returns `false` for:
 * - Arrays (ReadonlyArray)
 * - JavaScript built-ins (Date, Map, Set, etc.)
 * - Objects with `Symbol.toStringTag` (class instances like Temporal types,
 *   TypedArrays not already in JsBuiltIns, etc.) — these are not plain data objects
 */
export type IsPlainObject<T> = T extends unknown
  ? T extends object
    ? T extends ReadonlyArray<any>
      ? false
      : T extends JsBuiltIns
        ? false
        : T extends { readonly [Symbol.toStringTag]: string }
          ? false
          : true
    : false
  : false

type IsAny<T> = 0 extends 1 & T ? true : false

/**
 * JsBuiltIns - List of JavaScript built-ins
 */
type JsBuiltIns =
  | ArrayBuffer
  | ArrayBufferLike
  | AsyncGenerator<any, any, any>
  | BigInt64Array
  | BigUint64Array
  | DataView
  | Date
  | Error
  | Float32Array
  | Float64Array
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
  | Function
  | Generator<any, any, any>
  | Int16Array
  | Int32Array
  | Int8Array
  | Map<any, any>
  | Promise<any>
  | RegExp
  | Set<any>
  | string
  | Uint16Array
  | Uint32Array
  | Uint8Array
  | Uint8ClampedArray
  | WeakMap<any, any>
  | WeakSet<any>
