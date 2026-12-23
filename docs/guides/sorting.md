---
title: Sorting
id: sorting
---

# Sorting

Use `orderBy` for every query whose order matters. To get the same rows on
each page, end the order with a unique field. For example, two issues can
share a timestamp, so use the issue ID to break the tie.

```ts
q.from({ issue: issues })
  .orderBy(({ issue }) => issue.updatedAt, 'desc')
  .orderBy(({ issue }) => issue.id, 'asc')
  .limit(20)
```

## The sorting law

Compare the terms from left to right. The first difference decides the order.
For a fixed set of comparison options, each term must give a consistent order
over its whole supported domain. This is a **total preorder**.
Distinct values can tie.

- Comparing a value with itself gives zero. Repeating a comparison gives the
  same sign. Swapping the arguments reverses the sign.
- Exactly one result holds for each pair. The first value sorts before the
  second, ties it, or sorts after it.
- Both ties and strict order are transitive. If `a` ties `b`, replacing one
  with the other cannot change how either compares with a third value.

This is the common rule behind [PostgreSQL B-trees](https://www.postgresql.org/docs/current/btree.html#BTREE-BEHAVIOR)
and [SQLite collations](https://www.sqlite.org/c3ref/create_collation.html).
TanStack DB follows these databases where they agree. They have different
types and defaults, so the rules below spell out the choices for JavaScript.

## What a tie means

A zero comparison means **sort equivalence** for this term. With numeric
string collation, `"02"` and `"2"` can tie. A later term still decides their
order. A filter using `eq` can distinguish those strings, and the two rows
keep separate keys. A cursor that needs the whole tie group must account for
both spellings.

A scan and an index serving the same query must agree on the order of unequal
values. When every term ties, [PostgreSQL](https://www.postgresql.org/docs/current/sql-select.html#SQL-ORDERBY)
and [SQLite](https://sqlite.org/lang_select.html#orderby) allow either row
first. The same freedom applies across TanStack DB query plans. A `limit` that
cuts through a tie can therefore select different rows. Add a unique final
term when that choice matters.

Some operations make a stronger promise within one plan. An
[unindexed `currentStateAsChanges` snapshot](https://github.com/TanStack/db/pull/2502)
keeps Collection iteration order for ties. The
[ordered window](https://github.com/TanStack/db/pull/957) breaks ties by row
key. [Materialized includes](https://github.com/TanStack/db/blob/main/packages/db/src/query/live/ARCHITECTURE.md)
use a stable tie-breaker, normally the child public key. These rules preserve
distinct occurrences. For example, two joined pairs can have identical
selected values and still need two keys. The order of
[change messages](../contributing/oracle-reviews/change-event-batch-order.md)
for different keys in one callback is independent of result order.

## Comparing values

- Each term defaults to ascending order. `null` and `undefined` tie and come
  first in either direction by default. Set `nulls: 'last'` to move them.
  Explicit null placement survives a change of direction.
- Numbers sort by value, including both infinities. In ascending numeric order,
  `-Infinity < 0 < Infinity < NaN`. All `NaN` values tie, following
  [PostgreSQL floating-point order](https://www.postgresql.org/docs/current/datatype-numeric.html#DATATYPE-FLOAT).
  Dates compare by timestamp. Invalid Dates take the position of `NaN`.
- Strings use the term's collation, falling back to the first source
  Collection's default. Lexical order compares UTF-16 code units. Locale
  options can change order and ties. Keep a custom comparator deterministic
  for its lifetime. An [index rejects](https://github.com/TanStack/db/pull/1949) a non-number
  or `NaN` result. The sign
  matters, so either infinity is a valid comparator result.
- Arrays compare element by element, using the same comparison rules.
  If one array is a prefix of the other, the shorter sorts first in ascending
  order. See [PostgreSQL array comparison](https://www.postgresql.org/docs/current/functions-array.html).

## Mixed kinds in local queries

The [December 9 decision recorded in slice 3](https://github.com/TanStack/db/pull/2571)
sets one ascending order for mixed kinds in scans and indexes. That work also
tracks [SQLite persistence alignment](https://github.com/TanStack/db/issues/2550).
The following rules depend on slice 3, which also uses storage-key order
for fully tied SQLite subset reads. Earlier versions can give different
results across these paths.

1. Numbers, bigints, booleans and Dates compare by numeric value. Use 0 and
   1 for booleans and the timestamp for a Date. `2` ties `2n` and comes before
   `10n`. `NaN` and invalid Dates tie at the end of this class.
2. Arrays, binary values, plain objects and Temporal values follow, in that
   order. An index orders different Temporal kinds by name.
3. Strings come next, then symbols. A numeric string stays a string.
   For example, `2` precedes `"1"`, as it does in
   [SQLite's storage-class order](https://www.sqlite.org/datatype3.html#sort_order).
   The same rule puts `[2]` before `["1"]`.

The `min` and `max` aggregates use this order, with strings in UTF-16
code-unit order, and skip `null` and `undefined` (see
[aggregate functions](./live-queries.md#minvalue-maxvalue)).

Storage can need an order where a query has no portable content order.
A scan can order binary values by runtime identity. An index can order their
contents. Two incompatible Temporal types can throw in a scan even though an
index stores them by kind. A storage order alone cannot justify using an
index to answer a query. Avoid reference identity as a cross-session sort key.

## Ordered on-demand pagination

Each authored sort expression must have one supported non-nullish value type
across the entire source. One page cannot establish this. Null and undefined
may accompany that type. Collection keys may still mix numbers and strings.
The local mixed-kind decision does not expand this
[on-demand contract](../contributing/oracle-reviews/2026-11-30-ordered-pagination-contract.md).

The provider must apply the requested filter and order before slicing.
Match direction, null placement, collation and tie behavior across pages.
For example, [PostgreSQL defaults to nulls last for ascending order](https://www.postgresql.org/docs/current/queries-order.html).
Specify `NULLS FIRST` when the query uses TanStack DB's default.
A local [custom string comparator](https://github.com/TanStack/db/pull/1904)
requires the filtered source so core can sort and slice it locally, unless its
collation sets [`trustProviderOrder`](./live-queries.md#custom-string-collations).
That option states that the provider orders and compares strings with exactly
that comparator.

See [server pagination](../collections/query-collection.md#server-pagination-with-live-queries)
for the provider contract and the [SQL comparison decision](../contributing/oracle-reviews/2026-12-02-sql-sort-consistency.md)
for the transitivity proof and counterexamples.
