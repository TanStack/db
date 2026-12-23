---
title: Live Queries
id: live-queries
---

TanStack DB provides a powerful, type-safe query system that allows you to fetch, filter, transform, and aggregate data from collections using a SQL-like fluent API. All queries are **live** by default, meaning they automatically update when the underlying data changes.

The query system is built around an API similar to SQL query builders like Kysely or Drizzle. You chain methods together to compose a query, and each method returns a new query builder. The builder doesn't generally perform operations in call order. Instead, it composes the query into an incremental pipeline that gets compiled and executed efficiently. One exception is repeated `orderBy` calls: their call order defines sort precedence.

Live queries resolve to collections that automatically update when their underlying data changes. You can subscribe to changes, iterate over results, and use all the standard collection methods.

```ts
import { createCollection, liveQueryCollectionOptions, eq } from '@tanstack/db'

const activeUsers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
      .select(({ user }) => ({
        id: user.id,
        name: user.name,
        email: user.email,
      }))
}))
```

The result types are automatically inferred from your query structure, providing full TypeScript support. When you use a `select` clause, the result type matches your projection. Without `select`, you get the full schema with proper join optionality.

## Virtual properties

Live query results include computed, read-only virtual properties on every row:

- `$hasPendingWrites`: `true` while a pending local optimistic mutation affects the row; otherwise `false`. It is always `false` for local-only collections. It does not indicate server acknowledgement.
- `$origin`: Collection attribution for the current row. Optimistic rows are `"local"`; source rows use key and timing, not a source client ID. A peer write can be `"local"`. A truncate does not consume an active mutation's attribution for an untouched key. See [VirtualOrigin](../reference/type-aliases/VirtualOrigin.md) for settlement, truncate, and overlap rules. Local-only Collections always use `"local"`.
- `$key`: the row key for the result. Joined rows use a composite key for each
  pair, including whole-source selections and spreads. An explicit `getKey`
  replaces that key. Source-attributed selections retain the other source fields.
- `$collectionId`: the selected source Collection's ID for a whole-row `.select` or a `.select` projection that spreads a source row, including a joined row. With multiple source spreads, the last spread supplies the metadata. Other projections receive the live-query Collection's ID, regardless of selected virtual field names. A functional `.fn.select()` retains source metadata only when it returns a source row directly. A new object, including a spread, receives the live-query Collection's metadata.

These props can be used in `where`, `select`, and `orderBy` clauses. They are added to
query outputs automatically and should not be persisted back to storage.

These metadata rules apply to published Collection row roots, including
Collection-valued includes. Intermediate subquery projections, `.fn.select()`,
`.fn.where()` and `.fn.having()` inputs, inline includes and Effect outputs keep
their authored fields. For example, an intermediate projection with
`$collectionId: 'application'` exposes that string to a downstream callback.
Publishing that value as a Collection row supplies genuine computed metadata.
Read source metadata before projection when you need the source's attribution.


## Table of Contents

- [Creating Live Query Collections](#creating-live-query-collections)
- [One-shot Queries with queryOnce](#one-shot-queries-with-queryonce)
- [From Clause](#from-clause)
- [Where Clauses](#where-clauses)
- [Select Projections](#select)
- [Joins](#joins)
- [Subqueries](#subqueries)
- [Includes](#includes)
- [groupBy and Aggregations](#groupby-and-aggregations)
- [findOne](#findone)
- [Distinct](#distinct)
- [Order By, Limit, and Offset](#order-by-limit-and-offset)
- [Composable Queries](#composable-queries)
- [Reactive Effects (createEffect)](#reactive-effects-createeffect)
- [Expression Functions Reference](#expression-functions-reference)
- [Functional Variants](#functional-variants)

## Creating Live Query Collections

To create a live query collection, you can use `liveQueryCollectionOptions` with `createCollection`, or use the convenience function `createLiveQueryCollection`.

### Using liveQueryCollectionOptions

The fundamental way to create a live query is using `liveQueryCollectionOptions` with `createCollection`:

```ts
import { createCollection, liveQueryCollectionOptions, eq } from '@tanstack/db'

const activeUsers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
      .select(({ user }) => ({
        id: user.id,
        name: user.name,
      }))
}))
```

### Configuration Options

For more control, you can specify additional options:

```ts
const activeUsers = createCollection(liveQueryCollectionOptions({
  id: 'active-users', // Optional: auto-generated if not provided
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
      .select(({ user }) => ({
        id: user.id,
        name: user.name,
      })),
  getKey: (user) => user.id, // Optional: uses stream key if not provided
  startSync: true, // Optional: starts the live query's sync run immediately
}))
```
| Option | Type | Description |
|--------|------|-------------|
| `id` | `string` (optional) | An optional unique identifier for the live query. If not provided, it will be auto-generated. This is useful for debugging and logging. |
| `query` | `QueryBuilder` or function | The query definition, this is either a `Query` instance or a function that returns a `Query` instance. |
| `getKey` | `(item) => string \| number` (optional) | A function that extracts a unique key from each row. If not provided, the stream's internal key will be used. For simple cases this is the key from the parent collection, but in the case of joins, the auto-generated key will be a composite of the parent keys. Using `getKey` is useful when you want to use a specific key from a parent collection for the resulting collection. |
| `schema` | `Schema` (optional) | Optional schema for validation |
| `startSync` | `boolean` (optional) | Whether to start the live query's sync run immediately. Defaults to `false`. A live query reads local memory: until it has a subscriber or a preload, it shows only rows its source collections already hold and starts no network work for them. |
| `gcTime` | `number` (optional) | Garbage collection time in milliseconds. Defaults to `5000` (5 seconds). |
| `autoIndex` | `'off' \| 'eager'` (optional) | Automatic indexing for this live-query collection's output. Defaults to `'off'`. Eager indexing requires `defaultIndexType`. |
| `defaultIndexType` | `IndexConstructor` (optional) | Index implementation used for automatic indexes and `createIndex` calls that omit `indexType`, such as `BasicIndex` or `BTreeIndex`. |

### Indexing Intermediate Results

When another query reads a live-query collection, indexes on that collection
can speed up downstream filters and ordered pages. Set the indexing options on
the collection that holds the intermediate results:

```ts
import { BasicIndex, createLiveQueryCollection } from '@tanstack/db'

const cachedUsers = createLiveQueryCollection({
  query: (q) => q.from({ user: usersCollection })
    .select(({ user }) => ({ id: user.id, name: user.name })),
  autoIndex: 'eager',
  defaultIndexType: BasicIndex,
})

const firstUsers = createLiveQueryCollection((q) =>
  q.from({ user: cachedUsers })
    .orderBy(({ user }) => user.name)
    .limit(20)
)
```

The downstream query creates a matching index on `cachedUsers` when needed.
These options also work inside `liveQueryCollectionOptions` and framework hook
config objects. Each live-query collection controls its own indexing policy;
the options do not change its source collections. Setting `defaultIndexType`
alone leaves automatic indexing off and supplies the type for manual indexes.
React and Preact retain these options in a mounted binding until its query or
nonempty `queryKey` changes. Independent React Suspense bindings share an
output Collection only when their supplied Collection options agree; object
and function options must use the same references. `DbClient.preloadLiveQuery`
requires `defaultIndexType` for every eager declaration, even when rows are
already cached.

### Convenience Function

For simpler cases, you can use `createLiveQueryCollection` as a shortcut:

```ts
import { createLiveQueryCollection, eq } from '@tanstack/db'

const activeUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => eq(user.active, true))
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
    }))
)
```

## One-shot Queries with queryOnce

If you need a one-time snapshot (no ongoing reactivity), use `queryOnce`. It
creates a live query collection, preloads it, extracts the results, and cleans
up automatically so you do not have to remember to call `cleanup()`.

```ts
import { eq, queryOnce } from '@tanstack/db'

// Basic one-shot query
const activeUsers = await queryOnce((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => eq(user.active, true))
    .select(({ user }) => ({ id: user.id, name: user.name }))
)

// Single result with findOne()
const user = await queryOnce((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => eq(user.id, userId))
    .findOne()
)
```

Use `queryOnce` for scripts, background tasks, data export, or AI/LLM context
building. `findOne()` resolves to `undefined` when no rows match. For UI
bindings and reactive updates, use live queries instead.

### Using with Frameworks

In React, you can use the `useLiveQuery` hook:

```tsx
import { eq, useLiveQuery } from '@tanstack/react-db'

function UserList() {
  const { data: activeUsers } = useLiveQuery({
    query: (q) =>
      q
        .from({ user: usersCollection })
        .where(({ user }) => eq(user.active, true)),
  })

  return (
    <ul>
      {activeUsers.map(user => (
        <li key={user.id}>{user.name}</li>
      ))}
    </ul>
  )
}
```

In Angular, you can use the `injectLiveQuery` function:

```typescript
import { Component } from '@angular/core'
import { injectLiveQuery } from '@tanstack/angular-db'

@Component({
  selector: 'user-list',
  template: `
    @for (user of activeUsers.data(); track user.id) {
      <li>{{ user.name }}</li>
    }
  `
})
export class UserListComponent {
  activeUsers = injectLiveQuery((q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
  )
}
```

> **Note:** React hooks derive query identity from structured query IR by
> default. Dependency-array hook forms were removed in the first 1.0 RC. Use
> derived query identity or an explicit, nonempty `queryKey`. In React and
> Preact, an unhashable query without a nonempty `queryKey` throws
> `UnhashableQueryIRError`. See the
> [React Adapter
> documentation](../framework/react/overview#query-identity) for details.

For server rendering and hydration, live query preloading transports the ordered
query result without implicitly serializing its source collections. Explicit
collection preloading still transports normalized collection rows. See the
[SSR and Hydration guide](./ssr.md).

#### When React Needs a Query Key

Use `queryKey` when the query contains opaque runtime logic that cannot be represented in structured IR, such as `.fn.where`, `.fn.select`, or `.fn.having`. The key becomes the explicit identity for that query:

```tsx
function UserSearch({ search }: { search: string }) {
  const { data } = useLiveQuery({
    queryKey: [usersCollection.id, 'search', search],
    query: (q) =>
      q
        .from({ user: usersCollection })
        .fn.where(({ user }) =>
          user.name.toLowerCase().includes(search.toLowerCase())
        ),
  })

  return <div>{data.length} users</div>
}
```

You can also provide a `queryKey` as a performance escape hatch for a very hot render path, but normal structured queries should omit it.

For bindings that compare query identity, treat the key and its nested values
as immutable. Fresh plain objects and arrays with equal contents keep the
authored query; record property order does not matter. Replace changed nested
objects and their parents to invalidate the query on the next framework update.
Mutating a key in place has no supported invalidation behavior.

Query identity matters where a hook compares it to decide whether to compile
again: React and Preact compare it on every render, and a `DbClient` matches
preloaded and hydrated queries by it. Those hooks throw
`UnhashableQueryIRError` when they compile an opaque, unhashable query without
`queryKey`; an empty `queryKey` counts as none. React development builds also
warn once when deriving identity becomes expensive, pointing to the same
`queryKey` escape hatch. Vue, Solid, Angular, and Svelte without a `DbClient`
compile again whenever their reactive reads change, so they need no identity
and accept any query.

The derived identity names each source by its Collection ID. While a hook that
compares identity is mounted, each Collection ID its queries read must keep
naming one source Collection object; a different object under an ID the hook
already read throws `SourceCollectionIdReuseError` instead of returning rows
from the old source.

For more details on framework integration, see the [React](../framework/react/overview), [Preact](../framework/preact/overview), [Vue](../framework/vue/overview), [Solid](../framework/solid/overview), [Svelte](../framework/svelte/overview), and [Angular](../framework/angular/overview) adapter documentation.

### Using with React Suspense

For React applications, you can use the `useLiveSuspenseQuery` hook to integrate with React Suspense boundaries. This hook suspends rendering while data loads initially, then streams updates without re-suspending.

For SQLite persisted Collections, you can opt into a network-first initial render on every query source. A completed restore can release React or Solid Suspense after a network deadline or source failure. On-demand sources apply this to each query demand that settled online before. React also handles a failed client query stream this way. See [Render after SQLite restore](./sqlite-persistence.md#render-after-sqlite-restore) for setup and limits.

```tsx
import { useLiveSuspenseQuery } from '@tanstack/react-db'
import { Suspense } from 'react'

function UserList() {
  // This will suspend until data is ready
  const { data } = useLiveSuspenseQuery({
    query: (q) =>
      q
        .from({ user: usersCollection })
        .where(({ user }) => eq(user.active, true)),
  })

  // data is always defined - no need for optional chaining
  return (
    <ul>
      {data.map(user => (
        <li key={user.id}>{user.name}</li>
      ))}
    </ul>
  )
}

function App() {
  return (
    <Suspense fallback={<div>Loading users...</div>}>
      <UserList />
    </Suspense>
  )
}
```

#### Type Safety

The key difference from `useLiveQuery` is that `data` is always defined (never `undefined`). The hook suspends during initial load, so by the time your component renders, data is guaranteed to be available:

```tsx
function UserStats() {
  const { data } = useLiveSuspenseQuery({
    query: (q) => q.from({ user: usersCollection }),
  })

  // TypeScript knows data is Array<User>, not Array<User> | undefined
  return <div>Total users: {data.length}</div>
}
```

#### Error Handling

Combine with Error Boundaries to handle loading errors:

```tsx
import { ErrorBoundary } from 'react-error-boundary'

function App() {
  return (
    <ErrorBoundary fallback={<div>Failed to load users</div>}>
      <Suspense fallback={<div>Loading users...</div>}>
        <UserList />
      </Suspense>
    </ErrorBoundary>
  )
}
```

#### Reactive Updates

After the initial load, data updates stream in without re-suspending:

```tsx
function UserList() {
  const { data } = useLiveSuspenseQuery({
    query: (q) => q.from({ user: usersCollection }),
  })

  // Suspends once during initial load
  // After that, data updates automatically when users change
  // UI never re-suspends for live updates
  return (
    <ul>
      {data.map(user => (
        <li key={user.id}>{user.name}</li>
      ))}
    </ul>
  )
}
```

#### Re-suspending on Query Identity Changes

When the derived query identity changes, the hook re-suspends to load new data:

```tsx
function FilteredUsers({ minAge }: { minAge: number }) {
  const { data } = useLiveSuspenseQuery({
    query: (q) =>
      q
        .from({ user: usersCollection })
        .where(({ user }) => gt(user.age, minAge)),
  })

  return (
    <ul>
      {data.map(user => (
        <li key={user.id}>{user.name} - {user.age}</li>
      ))}
    </ul>
  )
}
```

#### When to Use Which Hook

- **Use `useLiveSuspenseQuery`** when:
  - You want to use React Suspense for loading states
  - You prefer handling loading/error states with `<Suspense>` and `<ErrorBoundary>` components
  - You want guaranteed non-undefined data types
  - The query always needs to run (not conditional)

- **Use `useLiveQuery`** when:
  - You prefer conditional rendering for optional query inputs
  - You prefer handling loading/error states within your component
  - You want to show loading states inline without Suspense
  - You need access to `status` and `isLoading` flags
  - **You're using a router with loaders** (React Router, TanStack Router, etc.) - preload in the loader and use `useLiveQuery` in the component

```tsx
// useLiveQuery - handle states in component
function UserList() {
  const { data, status, isLoading } = useLiveQuery({
    query: (q) => q.from({ user: usersCollection }),
  })

  if (isLoading) return <div>Loading...</div>
  if (status === 'error') return <div>Error loading users</div>

  return <ul>{data?.map(user => <li key={user.id}>{user.name}</li>)}</ul>
}

// useLiveSuspenseQuery - handle states with Suspense/ErrorBoundary
function UserList() {
  const { data } = useLiveSuspenseQuery({
    query: (q) => q.from({ user: usersCollection }),
  })

  return <ul>{data.map(user => <li key={user.id}>{user.name}</li>)}</ul>
}

// useLiveQuery with router loader - recommended pattern
// In your route configuration:
const route = {
  path: '/users',
  loader: async () => {
    // Preload the collection in the loader
    await usersCollection.preload()
    return null
  },
  component: UserList,
}

// In your component:
function UserList() {
  // Collection is already loaded, so data is immediately available
  const { data } = useLiveQuery({
    query: (q) => q.from({ user: usersCollection }),
  })

  return <ul>{data?.map(user => <li key={user.id}>{user.name}</li>)}</ul>
}
```

### Stale Data and the Health Tree

Every live query hook also returns `health`, a health tree with one node for
the query and one for each source alias. After the query is ready, a source
that loses its sync connection keeps its rows, and `status` stays `ready`. The
problem appears only in `health`, and `isSyncError` becomes `true`:

```tsx
function UserList() {
  const { data, isLoading, isLoadingError, isCrashed, isSyncError } =
    useLiveQuery((q) => q.from({ user: usersCollection }))

  if (isLoading) return <div>Loading...</div>
  if (isLoadingError) return <div>Error loading users</div>
  if (isCrashed) return <div>Local storage failed</div>

  return (
    <>
      {isSyncError && <div>Users may be out of date</div>}
      <ul>
        {data.map((user) => (
          <li key={user.id}>{user.name}</li>
        ))}
      </ul>
    </>
  )
}
```

> **Important:** `isLoadingError` means the first load failed and there is
> nothing to show; offer `collection.reload()`. `isCrashed` means local storage
> broke: only cleanup with its dependents and a fresh start recover. To show a
> "data may be out of date" banner, check `isSyncError` or `health`.
> `useLiveSuspenseQuery` also returns `health`, and after its first render it
> throws only for a crash.

See [Loading and Sync Errors](./error-handling.md#loading-and-sync-errors)
for the shape of the tree, `failureReason` and `error`, and how to reload.

### Conditional Queries

For optional inputs, prefer rendering the query component only after the inputs exist. That avoids creating a live query before all required values exist.

```tsx
import { useLiveQuery } from '@tanstack/react-db'

function TodosPanel({ userId }: { userId?: string }) {
  if (!userId) return <div>Please select a user</div>

  return <TodoList userId={userId} />
}

function TodoList({ userId }: { userId: string }) {
  const { data } = useLiveQuery({
    query: (q) =>
      q
        .from({ todos: todosCollection })
        .where(({ todos }) => eq(todos.userId, userId)),
  })

  return (
    <ul>
      {data.map(todo => (
        <li key={todo.id}>{todo.text}</li>
      ))}
    </ul>
  )
}
```

The `query` callback can return `undefined` or `null` to disable a query. This still uses derived identity, so captured structured values do not need a dependency array:

```tsx
const { data, isEnabled, status } = useLiveQuery({
  query: (q) => {
    if (!userId) return undefined

    return q
      .from({ todos: todosCollection })
      .where(({ todos }) => eq(todos.userId, userId))
  },
})
```

The top-level callback form supports the same behavior. When the query is disabled:
- `status` is `'disabled'`
- `data`, `state`, `collection`, and `health` are `undefined`
- `isEnabled` is `false`
- `isReady` is `true`
- `isLoading`, `isIdle`, `isLoadingError`, `isCrashed`, `isSyncError`, and `isCleanedUp` are all `false`

### Alternative Input Forms

#### Returning a Query Builder (Standard)

The standard React pattern is an object with a query builder. For structured queries, React derives the identity from the query IR:

```tsx
const { data } = useLiveQuery({
  query: (q) =>
    q.from({ todos: todosCollection })
     .where(({ todos }) => eq(todos.completed, false)),
})
```

#### Returning a Pre-created Collection

You can also subscribe to an existing collection directly:

```tsx
const activeUsersCollection = createLiveQueryCollection((q) =>
  q.from({ users: usersCollection })
   .where(({ users }) => eq(users.active, true))
)

function UserList() {
  const { data } = useLiveQuery(activeUsersCollection)

  return <ul>{data.map(user => <li key={user.id}>{user.name}</li>)}</ul>
}
```

#### Returning a LiveQueryCollectionConfig

You can return a configuration object to specify additional options like a custom ID:

```tsx
const { data } = useLiveQuery({
  query: (q) =>
    q.from({ items: itemsCollection })
     .select(({ items }) => ({ id: items.id })),
  id: 'items-view', // Custom ID for debugging
  gcTime: 10000 // Custom garbage collection time
})
```

This is particularly useful when you need to:
- Attach a stable ID for debugging or logging
- Configure collection-specific options like `gcTime` or `getKey`
- Conditionally switch between different collection configurations

## From Clause

The foundation of every query is the `from` method, which specifies the source collection or subquery. You can alias the source using object syntax.

Use `from()` with a single source. To combine multiple independent sources
without a join, use [`unionAll()`](#source-level-unionall) instead.

### Method Signature

```ts
from({
  [alias]: Collection | Query
}): Query
```

**Parameters:**
- `[alias]` - A Collection or Query instance.

### Basic Usage

Start with a basic query that selects all records from a collection:

```ts
const allUsers = createCollection(liveQueryCollectionOptions({
  query: (q) => q.from({ user: usersCollection })
}))
```

The result contains all users with their full schema. You can iterate over the results or access them by key:

```ts
// Get all users as an array
const users = allUsers.toArray

// Get a specific user by ID
const user = allUsers.get(1)

// Check if a user exists
const hasUser = allUsers.has(1)
```

Use aliases to make your queries more readable, especially when working with multiple collections:

```ts
const users = createCollection(liveQueryCollectionOptions({
  query: (q) => q.from({ u: usersCollection })
}))

// Access fields using the alias
const userNames = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ u: usersCollection })
      .select(({ u }) => ({
        name: u.name,
        email: u.email,
      }))
}))
```

### `unionAll`

Use `unionAll()` as a start method, in the same place you would use `from()`,
to combine independent sources without a join. It has two forms:

```ts
unionAll({
  [alias]: Collection | Query,
  [alias2]: Collection | Query
}): Query

unionAll(branchQuery, branchQuery2, ...branchQueries): Query
```

#### Source-Level `unionAll`

The object form combines collection or subquery sources. Conceptually, this
behaves like `UNION ALL`: each raw result row comes from exactly one source
alias, and inactive aliases are `undefined`.

```ts
import { coalesce, createLiveQueryCollection } from '@tanstack/db'

const timeline = createLiveQueryCollection((q) =>
  q
    .unionAll({
      message: messagesCollection,
      toolCall: toolCallsCollection,
    })
    .orderBy(({ message, toolCall }) =>
      coalesce(message.timestamp, toolCall.timestamp),
    )
)
```

Without `select()`, the result type is an exclusive union:

```ts
type TimelineRow =
  | { message: Message; toolCall?: undefined }
  | { message?: undefined; toolCall: ToolCall }
```

Use subqueries when each branch needs its own filtering or shaping before the
sources are combined.

If you project branch values with `select()`, you control the inactive branch
shape. For example, `caseWhen()` projections use `null` when no branch matches
unless you provide a default value.

#### Query-Branch `unionAll`

You can also pass built queries directly. This form unions the result rows from
each branch query. Downstream clauses operate on that shared result shape, so
ordering can reference shared fields directly instead of using `coalesce()`.
A branch without `select()` keeps its normal query result shape; for example, a
joined branch enters the union as a namespaced row.

```ts
const timeline = createLiveQueryCollection((q) => {
  const messageRows = q
    .from({ message: messagesCollection })
    .select(({ message }) => ({
      type: `message` as const,
      id: message.id,
      body: message.text,
      timestamp: message.timestamp,
    }))

  const toolCallRows = q
    .from({ toolCall: toolCallsCollection })
    .select(({ toolCall }) => ({
      type: `toolCall` as const,
      id: toolCall.id,
      body: toolCall.name,
      timestamp: toolCall.timestamp,
    }))

  return q
    .unionAll(messageRows, toolCallRows)
    .orderBy(({ timestamp }) => timestamp)
})
```

## Where Clauses

Use `where` clauses to filter your data based on conditions. You can chain multiple `where` calls - they are combined with `and` logic.

The `where` method takes a callback function that receives an object containing your table aliases and returns a boolean expression. You build these expressions using comparison functions like `eq()`, `gt()`, and logical operators like `and()` and `or()`. This declarative approach allows the query system to optimize your filters efficiently. These are described in more detail in the [Expression Functions Reference](#expression-functions-reference) section. This is very similar to how you construct queries using Kysely or Drizzle.

It's important to note that the `where` method is not a function that is executed on each row or the results, its a way to describe the query that will be executed. This declarative approach works well for almost all use cases, but if you need to use a more complex condition, there is the functional variant as `fn.where` which is described in the [Functional Variants](#functional-variants) section.

### Method Signature

```ts
where(
  condition: (row: TRow) => Expression<boolean>
): Query
```

**Parameters:**
- `condition` - A callback function that receives the row object with table aliases and returns a boolean expression

### Basic Filtering

Filter users by a simple condition:

```ts
import { eq } from '@tanstack/db'

const activeUsers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
}))
```

### Multiple Conditions

Chain multiple `where` calls for AND logic:

```ts
import { eq, gt } from '@tanstack/db'

const adultActiveUsers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
      .where(({ user }) => gt(user.age, 18))
}))
```

### Complex Conditions

Use logical operators to build complex conditions:

```ts
import { eq, gt, or, and } from '@tanstack/db'

const specialUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => 
      and(
        eq(user.active, true),
        or(
          gt(user.age, 25),
          eq(user.role, 'admin')
        )
      )
    )
)
```

### Available Operators

The query system provides several comparison operators:

```ts
import { eq, gt, gte, lt, lte, like, ilike, inArray, and, or, not } from '@tanstack/db'

// Equality
eq(user.id, 1)

// Comparisons
gt(user.age, 18)    // greater than
gte(user.age, 18)   // greater than or equal
lt(user.age, 65)    // less than
lte(user.age, 65)   // less than or equal

// String matching
like(user.name, 'John%')    // case-sensitive pattern matching
ilike(user.name, 'john%')   // case-insensitive pattern matching

// Array membership
inArray(user.id, [1, 2, 3])

// Logical operators
and(condition1, condition2)
or(condition1, condition2)
not(condition)
```

For a complete reference of all available functions, see the [Expression Functions Reference](#expression-functions-reference) section.

### Comparison semantics

Comparisons follow SQL/PostgreSQL conventions rather than raw JavaScript:

- **`null` / `undefined` use three-valued logic.** Any comparison involving `null` or `undefined` evaluates to `UNKNOWN`, so the row is not matched. For example `eq(user.score, null)` matches nothing — use a dedicated null check (e.g. `isUndefined`) to match missing values.
- **`NaN` follows PostgreSQL float semantics.** `eq(row.value, NaN)` matches `NaN` rows. In ascending numeric order, `NaN` follows even `Infinity`. An invalid Date behaves like `NaN`. See [comparing values](./sorting.md#comparing-values) for direction and null placement.

#### Value classes

A value class is a class whose instances define a `toJSON()` method, such as the `RecordId` of the `surrealdb` SDK or a decimal type. Queries compare its instances by their serialized value rather than by reference, so a distinct instance with the same `toJSON()` result matches:

```tsx
// userId and user.id are both RecordId instances, not the same object
const { data: user } = useLiveQuery({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.id, userId))
      .findOne(),
})
```

This applies to `eq`, `inArray`, join conditions, `groupBy`, indexes and ordering, and to query identity: two captures with equal `toJSON()` results are the same query, so the hook needs no `queryKey`, and a `queryKey` may contain value class instances.

- A value class instance never equals a plain value, even one equal to its serialization: `eq(user.id, 'user:abc')` does not match a `RecordId` that serializes to `'user:abc'`.
- Instances of two classes that serialize to the same value are equal.
- Ordering and range predicates (`gt`, `gte`, `lt`, `lte`) use a value class's serialized value, never `valueOf()`. Beside other kinds of values, a value class takes the place of a plain object in the [order of mixed kinds](./sorting.md#mixed-kinds-in-local-queries): after numbers, Dates, arrays and binary values, and before Temporal values and strings. Value classes come before the plain objects and other reference-compared objects of that place.
- Range predicates compare arrays element by element in the order sorting gives them, whether or not they hold a value class: `[2]` is less than `[10]`. Where sorting would order two plain objects, binary values, symbols or other reference-compared values by identity, range predicates treat the arrays as equal from that element on.
- Built-in values keep their own rules: a `Date` compares by its timestamp, binary data by its bytes, and Temporal values by their own rules. Plain objects, arrays, and class instances without `toJSON()` compare by reference. A `Map`, `Set`, `RegExp` or `ArrayBuffer` keeps its built-in rule even in a subclass that defines `toJSON()`, so it is not a value class.
- Treat value class instances as immutable. TanStack DB reads an instance's `toJSON()` once, the first time it compares or hashes it, and keeps using that serialization for the instance's lifetime, even after it leaves every query and row. To change a value, such as a `URL`'s path, create a new instance (`new URL(url)`) instead of mutating one that TanStack DB has already seen.

## Select

Use `select` to specify which fields to include in your results and transform your data. Without `select`, you get the full schema.

Similar to the `where` clause, the `select` method takes a callback function that receives an object containing your table aliases and returns an object with the fields you want to include in your results. These can be combined with functions from the [Expression Functions Reference](#expression-functions-reference) section to create computed fields. You can also use the spread operator to include all fields from a table.

### Method Signature

```ts
select(
  projection: (row: TRow) => Record<string, Expression>
): Query
```

**Parameters:**
- `projection` - A callback function that receives the row object with table aliases and returns the selected fields object

### Basic Selects

Select specific fields from your data:

````ts
const userNames = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
      email: user.email,
    }))
)

/*
Result type: { id: number, name: string, email: string }

```ts
for (const row of userNames) {
  console.log(row.name)
}
```
*/
````

### Field Renaming

Rename fields in your results:

```ts
const userProfiles = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({
      userId: user.id,
      fullName: user.name,
      contactEmail: user.email,
    }))
)
```

### Computed Fields

Create computed fields using expressions:

```ts
import { gt, length } from '@tanstack/db'

const userStats = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
      isAdult: gt(user.age, 18),
      nameLength: length(user.name),
    }))
)
```

### Using Functions and Including All Fields

Transform your data using built-in functions:

````ts
import { concat, upper, gt } from '@tanstack/db'

const formattedUsers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .select(({ user }) => ({
        ...user, // Include all user fields
        displayName: upper(concat(user.firstName, ' ', user.lastName)),
        isAdult: gt(user.age, 18),
      }))
}))

/*
Result type:
{
  id: number,
  name: string,
  email: string,
  displayName: string,
  isAdult: boolean,
}
*/
````

For a complete list of available functions, see the [Expression Functions Reference](#expression-functions-reference) section.

## Joins

Use `join` to combine data from multiple collections. Joins default to `left` join type and support equality conditions combined with `and()`.

Joins in TanStack DB are a way to combine data from multiple collections, and are conceptually very similar to SQL joins. When two collections are joined, the result is a new collection that contains the combined data as single rows. The new collection is a live query collection, and will automatically update when the underlying data changes.

A `join` without a `select` will return row objects that are namespaced with the aliases of the joined collections.

The result type of a join will take into account the join type, with the optionality of the joined fields being determined by the join type.

> [!TIP]
> If you need hierarchical results instead of flat joined rows (e.g., each project with its nested issues), see [Includes](#includes) below.

### Method Signature

```ts nocheck
join(
  { [alias]: Collection | Query },
  condition: (row: TRow) => Expression<boolean>, // `eq(...)` or `and(eq(...), ...)`
  joinType?: 'left' | 'right' | 'inner' | 'full'
): Query
```

**Parameters:**
- `aliases` - An object where keys are alias names and values are collections or subqueries to join
- `condition` - A callback function that receives the combined row object and returns an equality or a conjunction of equalities
- `joinType` - Optional join type: `'left'` (default), `'right'`, `'inner'`, or `'full'`

### Basic Joins

Join users with their posts:

````ts
const userPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .join({ post: postsCollection }, ({ user, post }) => 
      eq(user.id, post.userId)
    )
)

/*
Result type: 
{ 
  user: User,
  post?: Post, // post is optional because it is a left join
}

```ts
for (const row of userPosts) {
  console.log(row.user.name, row.post?.title)
}
```
*/
````

### Compound Join Conditions

Use `and()` when rows must match on more than one field:

```ts
const inventory = createLiveQueryCollection((q) =>
  q.from({ product: productsCollection })
    .innerJoin({ stock: inventoryCollection }, ({ product, stock }) =>
      and(eq(product.sku, stock.sku), eq(product.region, stock.region))
    )
)
```

Every equality must match. Nested `and()` expressions and reversed equality
operands are supported. A `null` or `undefined` operand does not match, even
when the opposite operand is also nullish. Outer joins still retain unmatched
rows. `or()` and comparisons such as `gt()` are not supported in join conditions.
Each equality must compare an expression from the joined source with one from
an available source. A field-to-literal filter such as `eq(stock.active, true)`
belongs in `.where()`, not the join condition. Invalid source bindings fail
during query compilation.

For on-demand sources, the first equality controls candidate loading and index
selection. Later equalities filter those candidates in the join. Put a selective
equality on a plain field first: starting with a region may load more rows than
starting with a SKU. A computed joined-side operand such as `lower(stock.code)`
can disable lazy loading and load the whole joined source, even when a later
condition uses a plain field. Choose this order before creating the live-query
Collection. Reordered equalities have the same semantic query identity. A React
hook that reuses an existing Collection keeps that Collection's original loading
plan, so reordering during a rerender does not replan it. A newly compiled
Collection uses the supplied order. A tuple with any nullish component contributes
no keyed demand when lazy loading applies.


### Join Types

Specify the join type as the third parameter:

```ts
const activeUserPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .join(
      { post: postsCollection }, 
      ({ user, post }) => eq(user.id, post.userId),
      'inner', // `inner`, `left`, `right` or `full`
    )
)
```

Or using the aliases `leftJoin`, `rightJoin`, `innerJoin` and `fullJoin` methods:

### Left Join
```ts
// Left join - all users, even without posts
const allUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .leftJoin(
      { post: postsCollection }, 
      ({ user, post }) => eq(user.id, post.userId),
    )
)

/*
Result type:
{
  user: User,
  post?: Post, // post is optional because it is a left join
}
*/
```

### Right Join

```ts
// Right join - all posts, even without users
const allPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .rightJoin(
      { post: postsCollection }, 
      ({ user, post }) => eq(user.id, post.userId),
    )
)

/*
Result type:
{
  user?: User, // user is optional because it is a right join
  post: Post,
}
*/
```

### Inner Join

```ts
// Inner join - only matching records
const activeUserPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .innerJoin(
      { post: postsCollection }, 
      ({ user, post }) => eq(user.id, post.userId),
    )
)

/*
Result type:
{
  user: User,
  post: Post,
}
*/
```

### Full Join

```ts
// Full join - all users and all posts
const allUsersAndPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .fullJoin(
      { post: postsCollection }, 
      ({ user, post }) => eq(user.id, post.userId),
    )
)

/*
Result type:
{
  user?: User, // user is optional because it is a full join
  post?: Post, // post is optional because it is a full join
}
*/
```

### Multiple Joins

Chain multiple joins in a single query:

```ts
const userPostComments = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .join({ post: postsCollection }, ({ user, post }) => 
      eq(user.id, post.userId)
    )
    .join({ comment: commentsCollection }, ({ post, comment }) => 
      eq(post.id, comment.postId)
    )
    .select(({ user, post, comment }) => ({
      userName: user.name,
      postTitle: post.title,
      commentText: comment.text,
    }))
)
```

## Subqueries

Subqueries allow you to use the result of one query as input to another, they are embedded within the query itself and are compile to a single query pipeline. They are very similar to SQL subqueries that are executed as part of a single operation.

Note that subqueries are not the same as using a live query result in a `from` or `join` clause in a new query. When you do that the intermediate result is fully computed and accessible to you, subqueries are internal to their parent query and not materialised to a collection themselves and so are more efficient.

See the [Caching Intermediate Results](#caching-intermediate-results) section for more details on using live query results in a `from` or `join` clause in a new query.

### Subqueries in `from` Clauses

Use a subquery as the main source:

```ts
const activeUserPosts = createCollection(liveQueryCollectionOptions({
  query: (q) => {
    // Build the subquery first
    const activeUsers = q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
    
    // Use the subquery in the main query
    return q
      .from({ activeUser: activeUsers })
      .join({ post: postsCollection }, ({ activeUser, post }) => 
        eq(activeUser.id, post.userId)
      )
  }
}))
```

### Subqueries in `join` Clauses

Join with a subquery result:

```ts
const userRecentPosts = createCollection(liveQueryCollectionOptions({
  query: (q) => {
    // Build the subquery first
    const recentPosts = q
      .from({ post: postsCollection })
      .where(({ post }) => gt(post.createdAt, '2024-01-01'))
      .orderBy(({ post }) => post.createdAt, 'desc')
      .limit(1)
    
    // Use the subquery in the main query
    return q
      .from({ user: usersCollection })
      .join({ recentPost: recentPosts }, ({ user, recentPost }) => 
        eq(user.id, recentPost.userId)
      )
  }
}))
```

### Subquery deduplication  

When the same subquery is used multiple times within a query, it's automatically deduplicated and executed only once:

```ts
const complexQuery = createCollection(liveQueryCollectionOptions({
  query: (q) => {
    // Build the subquery once
    const activeUsers = q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.active, true))
    
    // Use the same subquery multiple times
    return q
      .from({ activeUser: activeUsers })
      .join({ post: postsCollection }, ({ activeUser, post }) => 
        eq(activeUser.id, post.userId)
      )
      .join({ comment: commentsCollection }, ({ activeUser, comment }) => 
        eq(activeUser.id, comment.userId)
      )
  }
}))
```

In this example, the `activeUsers` subquery is used twice but executed only once, improving performance.

### Complex Nested Subqueries

Build complex queries with multiple levels of nesting:

```ts
import { count, createCollection, eq, liveQueryCollectionOptions } from '@tanstack/db'

const topUsers = createCollection(liveQueryCollectionOptions({
  query: (q) => {
    // Build the post count subquery
    const postCounts = q
      .from({ post: postsCollection })
      .groupBy(({ post }) => post.userId)
      .select(({ post }) => ({
        userId: post.userId,
        count: count(post.id),
      }))
    
    // Build the user stats subquery
    const userStats = q
      .from({ user: usersCollection })
      .join({ postCount: postCounts }, ({ user, postCount }) => 
        eq(user.id, postCount.userId)
      )
      .select(({ user, postCount }) => ({
        id: user.id,
        name: user.name,
        postCount: postCount.count,
      }))
      .orderBy(({ $selected }) => $selected.postCount, 'desc')
      .limit(10)
    
    // Use the user stats subquery in the main query
    return q.from({ userStats })
  }
}))
```

## Includes

Includes let you nest subqueries inside `.select()` to produce hierarchical results. Instead of joins that flatten 1:N relationships into repeated rows, each parent row gets a nested collection of its related items.

Wrap a child query in `include()` to get a live child Collection, or in `toArray()` or `materialize()` to get inline values. A child query in `.select()` without one of these throws `IncludeOperatorRequiredError`. These functions bring the include code with them, so an app that never includes subqueries does not bundle it.

```ts
import { createLiveQueryCollection, eq, include } from '@tanstack/db'

const projectsWithIssues = createLiveQueryCollection((q) =>
  q.from({ p: projectsCollection }).select(({ p }) => ({
    id: p.id,
    name: p.name,
    issues: include(q
      .from({ i: issuesCollection })
      .where(({ i }) => eq(i.projectId, p.id))
      .select(({ i }) => ({
        id: i.id,
        title: i.title,
      }))),
  })),
)
```

Each project's `issues` field is a live `Collection` that updates incrementally as the underlying data changes.

### Correlation Condition

The child query's `.where()` must contain an `eq()` that links a child field to a parent field — this is the **correlation condition**. It tells the system how children relate to parents.

```ts
// The correlation condition: links issues to their parent project
.where(({ i }) => eq(i.projectId, p.id))
```

The correlation condition can appear as a standalone `.where()`, or inside an `and()`:

```ts
// Also valid — correlation is extracted from inside and()
.where(({ i }) => and(eq(i.projectId, p.id), eq(i.status, 'open')))
```

The correlation field does not need to be included in the parent's `.select()`.

### Additional Filters

Child queries support additional `.where()` clauses beyond the correlation condition, including filters that reference parent fields:

```ts
q.from({ p: projectsCollection }).select(({ p }) => ({
  id: p.id,
  name: p.name,
  issues: include(q
    .from({ i: issuesCollection })
    .where(({ i }) => eq(i.projectId, p.id))       // correlation
    .where(({ i }) => eq(i.createdBy, p.createdBy)) // parent-referencing filter
    .where(({ i }) => eq(i.status, 'open'))          // pure child filter
    .select(({ i }) => ({
      id: i.id,
      title: i.title,
    }))),
}))
```

Parent-referencing filters are fully reactive — if a parent's field changes, the child results update automatically.

### Ordering and Limiting

Child queries support `.orderBy()` and `.limit()`, applied per parent:

```ts
q.from({ p: projectsCollection }).select(({ p }) => ({
  id: p.id,
  name: p.name,
  issues: include(q
    .from({ i: issuesCollection })
    .where(({ i }) => eq(i.projectId, p.id))
    .orderBy(({ i }) => i.createdAt, 'desc')
    .limit(5)
    .select(({ i }) => ({
      id: i.id,
      title: i.title,
    }))),
}))
```

Each project gets its own top-5 issues, not 5 issues shared across all projects.

### toArray

`include()` makes each child result a live `Collection`. If you want a plain array instead, wrap the child query with `toArray()`:

```ts
import { createLiveQueryCollection, eq, toArray } from '@tanstack/db'

const projectsWithIssues = createLiveQueryCollection((q) =>
  q.from({ p: projectsCollection }).select(({ p }) => ({
    id: p.id,
    name: p.name,
    issues: toArray(
      q
        .from({ i: issuesCollection })
        .where(({ i }) => eq(i.projectId, p.id))
        .select(({ i }) => ({
          id: i.id,
          title: i.title,
        })),
    ),
  })),
)
```

With `toArray()`, the project row is re-emitted whenever its issues change. With `include()`, the child `Collection` updates independently.

### materialize

`materialize()` is a single helper that covers both multi-row and single-row includes:

- When the wrapped subquery returns multiple rows, the parent receives `Array<T>` — same shape as `toArray()`.
- When the wrapped subquery ends in `.findOne()`, the parent receives `T | undefined` — a single object, or `undefined` when no child matches.

This spares callers from unwrapping a singleton array whenever they know the child query yields at most one row. Reactive semantics match `toArray()`: the parent row is re-emitted whenever the underlying children change, including insert / update / delete transitions and rows moving in or out of a match.

```ts
import { createLiveQueryCollection, eq, materialize } from '@tanstack/db'

// Multi-row → issues: Array<Issue>
const projectsWithIssues = createLiveQueryCollection((q) =>
  q.from({ p: projectsCollection }).select(({ p }) => ({
    ...p,
    issues: materialize(
      q
        .from({ i: issuesCollection })
        .where(({ i }) => eq(i.projectId, p.id)),
    ),
  })),
)

// Singleton → project: Project | undefined
const issuesWithProject = createLiveQueryCollection((q) =>
  q.from({ i: issuesCollection }).select(({ i }) => ({
    ...i,
    project: materialize(
      q
        .from({ p: projectsCollection })
        .where(({ p }) => eq(p.id, i.projectId))
        .findOne(),
    ),
  })),
)
```

The singleton vs. array result type is inferred from whether the wrapped query ends in `.findOne()` — no extra type annotation is required.

Like `toArray()`, `materialize()` is only valid as a top-level value in `.select()` — it cannot be nested inside expression helpers such as `coalesce()` or `eq()`.

Do not return child queries, `toArray()`, `materialize()`, or query expressions such as `eq()` and `caseWhen()` from `.fn.select()`. Functional select callbacks run after the compiler builds the query graph, so they cannot add query operations to it.

### Aggregates

You can use aggregate functions in child queries. Aggregates are computed per parent:

```ts
import { count, createLiveQueryCollection, eq, include } from '@tanstack/db'

const projectsWithCounts = createLiveQueryCollection((q) =>
  q.from({ p: projectsCollection }).select(({ p }) => ({
    id: p.id,
    name: p.name,
    issueCount: include(q
      .from({ i: issuesCollection })
      .where(({ i }) => eq(i.projectId, p.id))
      .select(({ i }) => ({ total: count(i.id) }))),
  })),
)
```

Each project gets its own count. The count updates reactively as issues are added or removed.

### Nested Includes

Includes nest arbitrarily. For example, projects can include issues, which include comments:

```ts
const tree = createLiveQueryCollection((q) =>
  q.from({ p: projectsCollection }).select(({ p }) => ({
    id: p.id,
    name: p.name,
    issues: include(q
      .from({ i: issuesCollection })
      .where(({ i }) => eq(i.projectId, p.id))
      .select(({ i }) => ({
        id: i.id,
        title: i.title,
        comments: include(q
          .from({ c: commentsCollection })
          .where(({ c }) => eq(c.issueId, i.id))
          .select(({ c }) => ({
            id: c.id,
            body: c.body,
          }))),
      }))),
  })),
)
```

Each level updates independently and incrementally — adding a comment to an issue does not re-process other issues or projects.

### Using Includes with React

When using includes with React, each child `Collection` needs its own `useLiveQuery` subscription to receive reactive updates. Pass the child collection to a subcomponent that calls `useLiveQuery(childCollection)`:

```tsx
import { useLiveQuery } from '@tanstack/react-db'
import { eq, include } from '@tanstack/db'

function ProjectList() {
  const { data: projects } = useLiveQuery({
    query: (q) =>
      q.from({ p: projectsCollection }).select(({ p }) => ({
        id: p.id,
        name: p.name,
        issues: include(q
          .from({ i: issuesCollection })
          .where(({ i }) => eq(i.projectId, p.id))
          .select(({ i }) => ({
            id: i.id,
            title: i.title,
          }))),
      })),
  })

  return (
    <ul>
      {projects.map((project) => (
        <li key={project.id}>
          {project.name}
          {/* Pass the child collection to a subcomponent */}
          <IssueList issuesCollection={project.issues} />
        </li>
      ))}
    </ul>
  )
}

function IssueList({ issuesCollection }) {
  // Subscribe to the child collection for reactive updates
  const { data: issues } = useLiveQuery(issuesCollection)

  return (
    <ul>
      {issues.map((issue) => (
        <li key={issue.id}>{issue.title}</li>
      ))}
    </ul>
  )
}
```

Each `IssueList` component independently subscribes to its project's issues. When an issue is added or removed, only the affected `IssueList` re-renders — the parent `ProjectList` does not.

> [!NOTE]
> You must pass the child collection to a subcomponent and subscribe with `useLiveQuery`. Reading `project.issues` directly in the parent without subscribing will give you the collection object, but the component won't re-render when the child data changes.

## groupBy and Aggregations

Use `groupBy` to group your data and apply aggregate functions. When you use aggregates in `select` without `groupBy`, the entire result set is treated as a single group.

Aggregate functions such as `count()` bring the grouping code with them. A `groupBy` with no aggregate wraps its keys in `groupKeys()` instead; without it, the query throws `GroupingOperatorRequiredError`:

```ts
import { createLiveQueryCollection, groupKeys } from '@tanstack/db'

const departments = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .groupBy(groupKeys(({ user }) => user.departmentId))
    .select(({ user }) => ({ departmentId: user.departmentId })),
)
```

`groupKeys()` built outside `.groupBy()` needs the query's context as a type argument. Without it, the callback is untyped:

```ts
import { groupKeys } from '@tanstack/db'
import type { ContextFromSource } from '@tanstack/db'

type UserQuery = ContextFromSource<{ user: typeof usersCollection }>
export const byDepartment = groupKeys<UserQuery>(({ user }) => user.departmentId)
```

### Method Signature

```ts
groupBy(
  grouper: (row: TRow) => Expression | Expression[]
): Query
```

**Parameters:**
- `grouper` - A callback function that receives the row object and returns the grouping key(s). Can return a single value or an array for multi-column grouping

### Basic Grouping

Group users by their department and count them:

```ts
import { count, avg } from '@tanstack/db'

const departmentStats = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .groupBy(({ user }) => user.departmentId)
      .select(({ user }) => ({
        departmentId: user.departmentId,
        userCount: count(user.id),
        avgAge: avg(user.age),
      }))
}))
```

> [!NOTE]
> In `groupBy` queries, and in a `select` that uses an aggregate without
> `groupBy`, every property in your `select` clause must have one value per group.
> Each property must be one of these, or an expression built only from them:
> - An aggregate function (like `count`, `sum`, `avg`)
> - A property that was used in the `groupBy` clause
> - A literal value
> - In an included subquery, a field of the parent row
>
> A source field outside an aggregate throws, and so does a spread. The same rule
> applies to `having`, which can also read `$selected`.

> [!WARNING]
> `fn.select()` cannot be used with `groupBy()`. The `groupBy` operator needs to statically analyze the `select` clause to discover which aggregate functions (`count`, `sum`, `max`, etc.) to compute for each group. Since `fn.select()` is an opaque JavaScript function, the compiler cannot inspect it. Use the standard `.select()` API when combining with `groupBy()`.

### Multiple Column Grouping

Group by multiple columns by returning an array from the callback:

```ts
const userStats = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .groupBy(({ user }) => [user.departmentId, user.role])
      .select(({ user }) => ({
        departmentId: user.departmentId,
        role: user.role,
        count: count(user.id),
        avgSalary: avg(user.salary),
      }))
}))
```

### Aggregate Functions

Use various aggregate functions to summarize your data:

```ts
import { count, sum, avg, min, max } from '@tanstack/db'

const orderStats = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ order: ordersCollection })
      .groupBy(({ order }) => order.customerId)
      .select(({ order }) => ({
        customerId: order.customerId,
        totalOrders: count(order.id),
        totalAmount: sum(order.amount),
        avgOrderValue: avg(order.amount),
        minOrder: min(order.amount),
        maxOrder: max(order.amount),
      }))
}))
```

See the [Aggregate Functions](#aggregate-functions) section for a complete list of available aggregate functions.

### Having Clauses

Filter aggregated results using `having` - this is similar to the `where` clause, but is applied after the aggregation has been performed.

#### Method Signature

```ts
having(
  condition: (row: TRow) => Expression<boolean>
): Query
```

**Parameters:**
- `condition` - A callback function that receives table references (and `$selected` if the query contains a `select()` clause) and returns a boolean expression

```ts
// Using aggregate functions directly
const highValueCustomers = createLiveQueryCollection((q) =>
  q
    .from({ order: ordersCollection })
    .groupBy(({ order }) => order.customerId)
    .having(({ order }) => gt(sum(order.amount), 1000))
)

// Using SELECT fields via $selected (recommended when select() is used)
const highValueCustomersWithSelect = createLiveQueryCollection((q) =>
  q
    .from({ order: ordersCollection })
    .groupBy(({ order }) => order.customerId)
    .select(({ order }) => ({
      customerId: order.customerId,
      totalSpent: sum(order.amount),
      orderCount: count(order.id),
    }))
    .having(({ $selected }) => gt($selected.totalSpent, 1000))
)
```

### Implicit Single-Group Aggregation

When you use aggregates without `groupBy`, the entire result set is grouped:

```ts
const overallStats = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({
      totalUsers: count(user.id),
      avgAge: avg(user.age),
      maxSalary: max(user.salary),
    }))
)
```

This is equivalent to grouping the entire collection into a single group.

### Accessing Grouped Data

Grouped results can be accessed by the group key:

```ts
const deptStats = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .groupBy(({ user }) => user.departmentId)
      .select(({ user }) => ({
        departmentId: user.departmentId,
        count: count(user.id),
      }))
}))

// Access by department ID
const engineeringStats = deptStats.get(1)
```

> **Note**: Grouped results are keyed differently based on the grouping:
> - **Single column grouping**: A string or number group value is the key (e.g., `deptStats.get(1)`). A `null`, `undefined`, boolean, or bigint group value gets a string key instead, because Collection keys are strings or numbers. A string that starts with TanStack DB's reserved `\u0000tanstack-db:` prefix also gets a different string key. Read these keys from the row's `$key`.
> - **Multiple column grouping**: Keyed by a JSON string of the grouped values (e.g., `userStats.get('[1,"admin"]')`)
> - **Custom keys**: A `getKey` option on the live query replaces these keys.

## findOne

Use `findOne` to return a single result instead of an array. This is useful when you expect to find at most one matching record, such as when querying by a unique identifier.

The `findOne` method changes the return type from an array to a single object or `undefined`. When no matching record is found, the result is `undefined`.

### Method Signature

```ts
findOne(): Query
```

### Basic Usage

Find a specific user by ID:

```ts
const user = createLiveQueryCollection((q) =>
  q
    .from({ users: usersCollection })
    .where(({ users }) => eq(users.id, 1))
    .findOne()
)

// Result type: User | undefined
// If user with id=1 exists: { id: 1, name: 'John', ... }
// If not found: undefined
```

### With React Hooks

Use `findOne` with `useLiveQuery` to get a single record:

```tsx
import { useLiveQuery } from '@tanstack/react-db'
import { eq } from '@tanstack/db'

function UserProfile({ userId }: { userId: string }) {
  const { data: user, isLoading } = useLiveQuery({
    query: (q) =>
      q
        .from({ users: usersCollection })
        .where(({ users }) => eq(users.id, userId))
        .findOne(),
  })

  if (isLoading) return <div>Loading...</div>
  if (!user) return <div>User not found</div>

  return <div>{user.name}</div>
}
```

### With Select

Combine `findOne` with `select` to project specific fields:

```ts
const userEmail = createLiveQueryCollection((q) =>
  q
    .from({ users: usersCollection })
    .where(({ users }) => eq(users.id, 1))
    .select(({ users }) => ({
      id: users.id,
      email: users.email,
    }))
    .findOne()
)

// Result type: { id: number, email: string } | undefined
```

### Return Type Behavior

The return type changes based on whether `findOne` is used:

```ts
// Without findOne - returns array
const users = createLiveQueryCollection((q) =>
  q.from({ users: usersCollection })
)
// Type: Array<User>

// With findOne - returns single object or undefined
const user = createLiveQueryCollection((q) =>
  q.from({ users: usersCollection }).findOne()
)
// Type: User | undefined
```

### Best Practices

**Use when:**
- Querying by unique identifiers (ID, email, etc.)
- You expect at most one result
- You want type-safe single-record access without array indexing

**Avoid when:**
- You might have multiple matching records (use regular queries instead)
- You need to iterate over results

## Distinct

Use `distinct` to remove duplicate rows from your query results based on the selected columns. The `distinct` operator ensures that each unique combination of selected values appears only once in the result set.

Implicit result keys are not guaranteed to stay the same across query rebuilds. Configure `getKey` from the selected values when your application needs stable keys.

> [!IMPORTANT]
> The `distinct` operator requires a `select` clause. You cannot use `distinct` without specifying which columns to select.

### Method Signature

```ts
distinct(): Query
```

### Basic Usage

Get unique values from a single column:

```ts
const uniqueCountries = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({ country: user.country }))
    .distinct()
)

// Result contains only unique countries
// If you have users from USA, Canada, and UK, the result will have 3 items
```

### Multiple Column Distinct

Get unique combinations of multiple columns:

```ts
const uniqueRoleSalaryPairs = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({
      role: user.role,
      salary: user.salary,
    }))
    .distinct()
)

// Result contains only unique role-salary combinations
// e.g., Developer-75000, Developer-80000, Manager-90000
```

### Edge Cases

#### Null Values

Null values are treated as distinct values:

```ts
const uniqueValues = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(({ user }) => ({ department: user.department }))
    .distinct()
)

// If some users have null departments, null will appear as a distinct value
// Result might be: ['Engineering', 'Marketing', null]
```

## Order By, Limit, and Offset

Use `orderBy`, `limit`, and `offset` to control the order and pagination of your results. Ordering is performed incrementally for optimal performance.

The [sorting law](./sorting.md) explains null placement, string collation,
mixed kinds and ties. If every term ties, a scan and an index can return
different rows at a limit. Add a unique final term for repeatable pages.

For [ordered on-demand pagination](./sorting.md#ordered-on-demand-pagination),
use one supported non-nullish value type per sort expression across the source.
Null and undefined may accompany that type. Collection keys may still mix
numbers and strings.

### Method Signatures

```ts
orderBy(
  selector: (row: TRow) => Expression,
  direction?: 'asc' | 'desc'
): Query

limit(count: number): Query

offset(count: number): Query
```

**Parameters:**
- `selector` - A callback function that receives the row object and returns the value to sort by
- `direction` - Sort direction: `'asc'` (default) or `'desc'`
- `count` - Number of rows to limit or skip

### Basic Ordering

Sort results by a single column:

```ts
const sortedUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .orderBy(({ user }) => user.name)
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
    }))
)
```

### Array-Valued Sort Fields

Array-valued fields use the first-difference ordering rule of
[PostgreSQL native arrays](https://www.postgresql.org/docs/current/functions-array.html).
Compare corresponding elements in order, using the configured element comparison.
The first unequal pair decides the result; later elements are not compared.
If every compared pair is equal, the shorter array comes first in ascending order.
For example, `[1, 9]` comes before `[2]`, and `[1]` comes before `[1, 9]`.
Descending order reverses these results.

This adopts the array ordering rule within TanStack DB's existing value domains
and comparison options. It does not adopt PostgreSQL array dimensions or lower
bounds. Equal arrays require comparing every element.

### Multiple Column Ordering

Order by multiple columns with repeated `orderBy` calls. Call order defines
precedence: the first orderBy call is the primary sort.
Each later call appends a tie-breaker, so it is used only when all earlier terms
compare equal:

```ts
const sortedUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .orderBy(({ user }) => user.departmentId, 'asc')
    .orderBy(({ user }) => user.name, 'asc')
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
      departmentId: user.departmentId,
    }))
)
```

Repeated calls are additive. This lets a reusable query that already has an
ordering be extended with another tie-breaker without replacing its earlier
terms.

### Ordering Is Explicit

Without an explicit orderBy, the iteration order of query results is not
guaranteed.
An ordered source collection does not implicitly propagate its order through a
derived query; add an `orderBy` to every query whose result order matters.

If an API returns rows in a meaningful order but does not include an ordering
field, store that position on each row and explicitly order by it. For example,
a Query Collection can add a `sourcePosition` when it receives the response:

```ts
import { createCollection, createLiveQueryCollection } from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { queryCollectionOptions } from '@tanstack/query-db-collection'

const queryClient = new QueryClient()

const postsCollection = createCollection(
  queryCollectionOptions({
    queryClient,
    queryKey: ['posts'],
    queryFn: async () => {
      const posts = await api.posts.list()
      return posts.map((post, sourcePosition) => ({
        ...post,
        sourcePosition,
      }))
    },
    getKey: (post) => post.id,
  }),
)

const postsInSourceOrder = createLiveQueryCollection((q) =>
  q
    .from({ post: postsCollection })
    .orderBy(({ post }) => post.sourcePosition, 'asc'),
)
```

Include `sourcePosition` in the collection's row type or schema. If another
derived query must preserve the same API order, give that query its own
`orderBy` call as well.

### `unionAll` Ordering

When ordering a source-level `unionAll` query, use a combined expression such as
`coalesce()` to produce one comparable value across branches. Query-branch
`unionAll()` can instead order by shared selected fields, as shown in the
[`unionAll()` examples](#unionall).

If the order expression sorts strings and the branch collections have different
default string collation settings, TanStack DB uses the first source collection's
collation as the default. Pass explicit `orderBy` compare options when you need
a specific string collation for the combined ordering:

```ts
const timeline = createLiveQueryCollection((q) =>
  q
    .unionAll({
      message: messagesCollection,
      toolCall: toolCallsCollection,
    })
    .select(({ message, toolCall }) => ({
      label: coalesce(message.title, toolCall.name),
    }))
    .orderBy(({ $selected }) => $selected.label, {
      stringSort: `locale`,
      locale: `en-US`,
    })
)
```

### Ordering by SELECT Fields

When you use `select()` with aggregates or computed values, you can order by those fields using the `$selected` namespace:

```ts
const topCustomers = createLiveQueryCollection((q) =>
  q
    .from({ order: ordersCollection })
    .groupBy(({ order }) => order.customerId)
    .select(({ order }) => ({
      customerId: order.customerId,
      totalSpent: sum(order.amount),
      orderCount: count(order.id),
      latestOrder: max(order.createdAt),
    }))
    .orderBy(({ $selected }) => $selected.totalSpent, 'desc')
    .limit(10)
)
```

An aggregate in `orderBy`, such as `.orderBy(({ order }) => sum(order.amount))`,
reads the value of the same aggregate in `select()`, as an aggregate in
`having` does. Select it as a field first. Otherwise the query throws
`AggregateFunctionNotInSelectError`.

### Descending Order

Use `desc` for descending order:

```ts
const recentPosts = createLiveQueryCollection((q) =>
  q
    .from({ post: postsCollection })
    .orderBy(({ post }) => post.createdAt, 'desc')
    .select(({ post }) => ({
      id: post.id,
      title: post.title,
      createdAt: post.createdAt,
    }))
)
```

### Pagination with `limit` and `offset`

Skip results using `offset`:

```ts
const page2Users = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .orderBy(({ user }) => user.name, 'asc')
    .limit(20)
    .offset(20) // Skip first 20 results
    .select(({ user }) => ({
      id: user.id,
      name: user.name,
    }))
)
```

## Pooled Live Queries

Pooling is an optional performance feature for screens with dozens or more
live queries of the same shape, such as one per list row. These queries can
share their work. Pass `pooledLiveQueries` as `pool` in a hook's
query config. Queries that filter one eager source with `eq(field, literal)`
then read one shared partition instead of compiling a graph each:

```tsx
import { eq, pooledLiveQueries } from '@tanstack/db'
import { useLiveQuery } from '@tanstack/react-db'

function TodoRow({ listId }: { listId: string }) {
  const { data } = useLiveQuery({
    query: (q) =>
      q.from({ todo: todosCollection }).where(({ todo }) => eq(todo.listId, listId)),
    pool: pooledLiveQueries,
  })
  // ...
}
```

Results are the same with or without pooling. Without `pool`, each query
compiles its own live-query Collection, and the app does not bundle pooling.
Suspense hooks and queries with a `DbClient` never pool. A pooled config can
contain only `query`, `pool`, and `gcTime`, plus the hook's own `queryKey`.
Any other option, including
`autoIndex`, `defaultIndexType`, or an explicitly supplied `undefined` field,
compiles its own Collection. Omit those fields when you want pooling.

## Composable Queries

Build complex queries by composing smaller, reusable parts. This approach makes your queries more maintainable and allows for better performance through caching.

### Conditional Query Building

Build queries based on runtime conditions:

```ts
import { Query, eq } from '@tanstack/db'

function buildUserQuery(options: { activeOnly?: boolean; limit?: number }) {
  let query = new Query().from({ user: usersCollection })
  
  if (options.activeOnly) {
    query = query.where(({ user }) => eq(user.active, true))
  }
  
  if (options.limit) {
    query = query.limit(options.limit)
  }
  
  return query.select(({ user }) => ({
    id: user.id,
    name: user.name,
  }))
}

const activeUsers = createLiveQueryCollection(buildUserQuery({ activeOnly: true, limit: 10 }))
```

### Caching Intermediate Results

The result of a live query collection is a collection itself, and will automatically update when the underlying data changes. This means that you can use the result of a live query collection as a source in another live query collection. This pattern is useful for building complex queries where you want to cache intermediate results to make further queries faster.

```ts
// Base query for active users
const activeUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => eq(user.active, true))
)

// Query that depends on active users
const activeUserPosts = createLiveQueryCollection((q) =>
  q
    .from({ user: activeUsers })
    .join({ post: postsCollection }, ({ user, post }) => 
      eq(user.id, post.userId)
    )
    .select(({ user, post }) => ({
      userName: user.name,
      postTitle: post.title,
    }))
)
```

### Reusable Query Definitions

You can use the `Query` class to create reusable query definitions. This is useful for building complex queries where you want to reuse the same query builder instance multiple times throughout your application.

```ts
import { Query, createLiveQueryCollection, eq } from '@tanstack/db'

// Create a reusable query builder
const userQuery = new Query()
  .from({ user: usersCollection })
  .where(({ user }) => eq(user.active, true))

// Use it in different contexts
const activeUsers = createLiveQueryCollection({
  query: userQuery.select(({ user }) => ({
    id: user.id,
    name: user.name,
  }))
})

// Or as a subquery
const userPosts = createLiveQueryCollection((q) =>
  q
    .from({ activeUser: userQuery })
    .join({ post: postsCollection }, ({ activeUser, post }) => 
      eq(activeUser.id, post.userId)
    )
)
```

### Reusable Callback Functions

Creating reusable query logic is a common pattern that improves code organization and maintainability. The recommended approach is to use callback functions with the `Ref<T>` type rather than trying to type `QueryBuilder` instances directly.

#### The Recommended Pattern

Use `Ref<MyType>` to create reusable filter and transform functions:

```ts
import type { Ref } from '@tanstack/db'
import { eq, gt, and } from '@tanstack/db'

// Create reusable filter callbacks
const isActiveUser = ({ user }: { user: Ref<User> }) =>
  eq(user.active, true)

const isAdultUser = ({ user }: { user: Ref<User> }) =>
  gt(user.age, 18)

const isActiveAdult = ({ user }: { user: Ref<User> }) =>
  and(isActiveUser({ user }), isAdultUser({ user }))

// Use them in queries - they work seamlessly with .where()
const activeAdults = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(isActiveUser)
      .where(isAdultUser)
      .select(({ user }) => ({
        id: user.id,
        name: user.name,
        age: user.age,
      }))
}))
```

The callback signature `({ user }: { user: Ref<User> }) => Expression` matches exactly what `.where()` expects, making it type-safe and composable.

#### Chaining Multiple Filters

You can chain multiple reusable filters:

```tsx
import { useLiveQuery } from '@tanstack/react-db'

const { data } = useLiveQuery({
  query: (q) =>
    q
      .from({ item: itemsCollection })
      .where(({ item }) => eq(item.id, 1))
      .where(activeItemFilter)      // Reusable filter 1
      .where(verifiedItemFilter)     // Reusable filter 2
      .select(({ item }) => ({ ...item })),
})
```

#### Using with Different Aliases

The pattern works with any table alias:

```ts
const activeFilter = ({ item }: { item: Ref<Item> }) =>
  eq(item.active, true)

// Works with any alias name
const query1 = new Query()
  .from({ item: itemsCollection })
  .where(activeFilter)

const query2 = new Query()
  .from({ i: itemsCollection })
  .where(({ i }) => activeFilter({ item: i }))  // Map the alias
```

#### Callbacks with Multiple Tables

For queries with joins, create callbacks that accept multiple refs:

```ts
const isHighValueCustomer = ({ user, order }: {
  user: Ref<User>
  order: Ref<Order>
}) => and(
  eq(user.active, true),
  gt(order.amount, 1000)
)

// Use directly in where clause
const highValueCustomers = createCollection(liveQueryCollectionOptions({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .join({ order: ordersCollection }, ({ user, order }) =>
        eq(user.id, order.userId)
      )
      .where(isHighValueCustomer)
      .select(({ user, order }) => ({
        userName: user.name,
        orderAmount: order.amount,
      }))
}))
```

#### Why Not Type QueryBuilder?

You might be tempted to create functions that accept and return `QueryBuilder`:

```ts
// ❌ Not recommended - overly complex typing
const applyFilters = <T extends QueryBuilder<unknown>>(query: T): T => {
  return query.where(({ item }) => eq(item.active, true))
}
```

This approach has several issues:

1. **Complex Types**: `QueryBuilder<T>` generic represents the entire query context including base schema, current schema, joins, result types, etc.
2. **Type Inference**: The type changes with every method call, making it impractical to type manually
3. **Limited Flexibility**: Hard to compose multiple filters or use with different table aliases

Instead, use callback functions that work with the `.where()`, `.select()`, and other query methods directly.

#### Reusable Select Transformations

You can also create reusable select projections:

```ts
const basicUserInfo = ({ user }: { user: Ref<User> }) => ({
  id: user.id,
  name: user.name,
  email: user.email,
})

const userWithStats = ({ user }: { user: Ref<User> }) => ({
  ...basicUserInfo({ user }),
  isAdult: gt(user.age, 18),
  isActive: eq(user.active, true),
})

const users = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .select(userWithStats)
)
```

This approach makes your query logic more modular, testable, and reusable across your application.

## Reactive Effects (createEffect)

While live query collections materialise query results into a collection you can subscribe to and iterate over, **reactive effects** let you respond to query result *changes* without materialising the full result set. Effects fire callbacks when rows enter, exit, or update within a query result.

This is useful for triggering side effects — sending notifications, syncing to external systems, generating AI responses, updating counters — whenever your data changes.

### When to Use Effects vs Live Query Collections

| Use case | Approach |
|----------|----------|
| Display query results in UI | Live query collection + `useLiveQuery` |
| React to changes (side effects) | `createEffect` / `useLiveQueryEffect` |
| Track new items entering a result set | `createEffect` with `onEnter` |
| Monitor items leaving a result set | `createEffect` with `onExit` |
| Respond to updates within a result set | `createEffect` with `onUpdate` |

### Basic Usage

```ts
import { createEffect, eq } from '@tanstack/db'

const effect = createEffect({
  query: (q) =>
    q
      .from({ msg: messagesCollection })
      .where(({ msg }) => eq(msg.role, 'user')),
  onEnter: async (event) => {
    console.log('New user message:', event.value)
    await generateResponse(event.value)
  },
})

// Later: stop the effect
await effect.dispose()
```

### Configuration

`createEffect` accepts an `EffectConfig` object:

```ts
const effect = createEffect({
  id: 'my-effect',            // Optional: auto-generated if not provided
  query: (q) => q.from(...), // Query to watch
  onEnter: (event, ctx) => { ... },  // Per-enter callback
  onUpdate: (event, ctx) => { ... }, // Per-update callback
  onExit: (event, ctx) => { ... },   // Per-exit callback
  onBatch: (events, ctx) => { ... }, // Full batch callback
  onError: (error, event) => { ... }, // Callback error handler
  onSourceError: (error) => { ... },  // Source collection error callback
  skipInitial: false,          // Skip deltas during initial load
})
```

| Option | Type | Description |
|--------|------|-------------|
| `id` | `string` (optional) | Identifier for debugging/tracing. Auto-generated as `live-query-effect-{n}` if not provided. |
| `query` | `QueryBuilder` or function | The query to watch. Accepts the same builder function or `QueryBuilder` instance as live query collections. |
| `onEnter` | `(event, ctx) => void \| Promise<void>` (optional) | Called once for each row entering the query result. |
| `onUpdate` | `(event, ctx) => void \| Promise<void>` (optional) | Called once for each row updating within the query result. |
| `onExit` | `(event, ctx) => void \| Promise<void>` (optional) | Called once for each row exiting the query result. |
| `onBatch` | `(events, ctx) => void \| Promise<void>` (optional) | Called once per graph run with the full unfiltered batch of delta events. |
| `onError` | `(error, event) => void` (optional) | Called when `onEnter`, `onUpdate`, `onExit`, or `onBatch` throws or rejects. |
| `onHealthChange` | `(health) => void` (optional) | Called with the Effect's health tree when a source's sync errors or a request error change after the Effect's initial load. |
| `onSourceError` | `(error) => void` (optional) | Called when a source collection fails its first load, crashes, or is cleaned up with `{ dependents: true }`. The effect is automatically disposed after this fires. If not provided, the error is logged to `console.error`. |
| `skipInitial` | `boolean` (optional) | When `true`, deltas from the initial data load are suppressed. Only subsequent changes fire handlers. Defaults to `false`. |

### Delta Events

Each delta event describes a single row change within the query result:

```ts
interface DeltaEvent<TRow, TKey> {
  type: 'enter' | 'exit' | 'update'
  key: TKey
  value: TRow
  previousValue?: TRow  // Only present for 'update' events
}
```

| Event type | Meaning | `value` | `previousValue` |
|------------|---------|---------|------------------|
| `enter` | Row entered the query result | The new row | — |
| `exit` | Row left the query result | The exiting row | — |
| `update` | Row changed but stayed in the result | The new row | The row before the change |

Unordered Effects classify graph deltas using result membership. They keep result keys without retaining projected rows or comparing projected values. A graph update can therefore notify handlers even when the projected fields compare equal. Ordered Effects retain the last coherent result for repair across graph runs and suppress equal-value updates. Callback presence does not change the delta values.

### Named Callbacks

Use the callback that matches the query-result transition you care about:

```ts
// Only new rows entering the result
createEffect({ onEnter: (event) => { ... }, ... })

// Only rows leaving the result
createEffect({ onExit: (event) => { ... }, ... })

// Only rows that changed but stayed in the result
createEffect({ onUpdate: (event) => { ... }, ... })

// Inspect the full mixed batch for a graph run
createEffect({ onBatch: (events) => { ... }, ... })
```

### Per-Row Callbacks vs `onBatch`

You can provide per-row callbacks, `onBatch`, or both:

```ts
createEffect({
  query: (q) => q.from({ user: usersCollection }),

  onEnter: (event, ctx) => {
    console.log(`enter: ${event.key}`)
  },

  onExit: (event, ctx) => {
    console.log(`exit: ${event.key}`)
  },

  onBatch: (events, ctx) => {
    console.log(`Batch of ${events.length} events`)
  },
})
```

Both handlers receive an `EffectContext`:

```ts
interface EffectContext {
  effectId: string   // The effect's ID
  signal: AbortSignal // Aborted when effect.dispose() is called
}
```

The `signal` is useful for cancelling in-flight async work when the effect is disposed:

```ts
createEffect({
  query: (q) => q.from({ task: tasksCollection }),
  onEnter: async (event, ctx) => {
    const result = await fetch('/api/process', {
      method: 'POST',
      body: JSON.stringify(event.value),
      signal: ctx.signal, // Cancelled on dispose
    })
    // ...
  },
})
```

### Skipping Initial Data

By default, effects process all data including the initial load. Set `skipInitial: true` to only respond to changes that happen after the initial sync:

```ts
// Only react to NEW messages, not existing ones
const effect = createEffect({
  query: (q) =>
    q.from({ msg: messagesCollection })
     .where(({ msg }) => eq(msg.role, 'user')),
  skipInitial: true,
  onEnter: async (event) => {
    await sendNotification(event.value)
  },
})
```

### Error Handling

Errors thrown by `onEnter`, `onUpdate`, `onExit`, or `onBatch` (sync or async) are caught and routed to `onError`. If no `onError` is provided, they are logged to `console.error`:

```ts
createEffect({
  query: (q) => q.from({ order: ordersCollection }),
  onEnter: async (event) => {
    await processOrder(event.value)
  },
  onError: (error, event) => {
    console.error(`Failed to process order ${event.key}:`, error)
    reportToErrorTracker(error)
  },
})
```

If a source collection fails its first load, crashes, or is cleaned up with `{ dependents: true }`, the effect automatically disposes itself. Use `onSourceError` to handle this. Other problems after the effect's initial load do not dispose it; they reach `onHealthChange`:

```ts
createEffect({
  query: (q) => q.from({ data: dataCollection }),
  onBatch: (events) => { ... },
  onSourceError: (error) => {
    console.warn('Data source failed, effect disposed:', error.message)
  },
})
```

### Disposal

`createEffect` returns an `Effect` handle with a `dispose()` method:

```ts
const effect = createEffect({ ... })

// Check if disposed
console.log(effect.disposed) // false

// Dispose: unsubscribes from sources, aborts the signal,
// and waits for in-flight async handlers to settle
await effect.dispose()

console.log(effect.disposed) // true
```

`dispose()` is idempotent — calling it multiple times is safe. It returns a promise that resolves when all in-flight async handlers have settled (via `Promise.allSettled`).

### Query Features

Effects support the full query system — everything you can do with live query collections works with effects:

```ts
// Joins
createEffect({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .join({ post: postsCollection }, ({ user, post }) =>
        eq(user.id, post.userId)
      )
      .select(({ user, post }) => ({
        userName: user.name,
        postTitle: post.title,
      })),
  onEnter: (event) => {
    console.log(`${event.value.userName} published "${event.value.postTitle}"`)
  },
})

// Filters
createEffect({
  query: (q) =>
    q
      .from({ user: usersCollection })
      .where(({ user }) => eq(user.role, 'admin')),
  onEnter: (event) => {
    console.log(`New admin: ${event.value.name}`)
  },
})

// OrderBy + Limit (top-K window)
createEffect({
  query: (q) =>
    q
      .from({ score: scoresCollection })
      .orderBy(({ score }) => score.points, 'desc')
      .limit(10),
  onBatch: (events) => {
    // Fires once per graph run with all enter/update/exit events
    for (const event of events) {
      console.log(`${event.type}: ${event.value.name} (${event.value.points} pts)`)
    }
  },
})
```

When using `orderBy` with `limit`, effects track a top-K window. You receive `enter` events when items enter the window and `exit` events when they're displaced.

### Transaction Coalescing

When multiple changes occur within a single transaction, effects coalesce them into a single batch. This means your handlers are called once with all the changes from that transaction, not once per individual write:

```ts
createEffect({
  query: (q) => q.from({ item: itemsCollection }),
  onBatch: (events) => {
    // If 3 items are inserted in one transaction,
    // this fires once with all 3 events
    console.log(`${events.length} items added`)
  },
})
```

### Using with React

The `useLiveQueryEffect` hook manages the effect lifecycle automatically —
creating on mount, disposing on unmount, and recreating when effect dependencies
change:

```tsx
import { useLiveQueryEffect } from '@tanstack/react-db'
import { eq } from '@tanstack/db'

function ChatComponent({ channelId }: { channelId: string }) {
  useLiveQueryEffect(
    {
      query: (q) =>
        q
          .from({ msg: messagesCollection })
          .where(({ msg }) => eq(msg.channelId, channelId)),
      skipInitial: true,
      onEnter: async (event) => {
        await playNotificationSound()
      },
    },
    [channelId] // Recreate effect when channelId changes
  )

  return <div>...</div>
}
```

The second argument is still a React-style dependency array for the effect
lifecycle. This is separate from `useLiveQuery` identity: React live query hooks
derive identity from structured IR by default and use `queryKey` only for opaque
or hot-path queries.

### Complete Example

Here's a more complete example showing an effect that monitors order status changes and sends notifications:

```ts
import { createEffect, eq } from '@tanstack/db'

const orderEffect = createEffect({
  id: 'order-status-monitor',
  query: (q) =>
    q
      .from({ order: ordersCollection })
      .join({ customer: customersCollection }, ({ order, customer }) =>
        eq(order.customerId, customer.id)
      )
      .where(({ order }) => eq(order.status, 'shipped'))
      .select(({ order, customer }) => ({
        orderId: order.id,
        customerEmail: customer.email,
        trackingNumber: order.trackingNumber,
      })),
  skipInitial: true,

  onEnter: async (event, ctx) => {
    await sendShipmentEmail({
      to: event.value.customerEmail,
      orderId: event.value.orderId,
      tracking: event.value.trackingNumber,
      signal: ctx.signal,
    })
  },

  onError: (error, event) => {
    console.error(`Failed to notify for order ${event.key}:`, error)
  },

  onSourceError: (error) => {
    alertOpsTeam('Order monitoring effect failed', error)
  },
})

// On application shutdown
await orderEffect.dispose()
```

## Expression Functions Reference

The query system provides a comprehensive set of functions for filtering, transforming, and aggregating data.

### Comparison Operators

#### `eq(left, right)`
Equality comparison:
```ts
eq(user.id, 1)
eq(user.name, 'John')
```

#### `gt(left, right)`, `gte(left, right)`, `lt(left, right)`, `lte(left, right)`
Numeric, string and date comparisons:
```ts
gt(user.age, 18)
gte(user.salary, 50000)
lt(user.createdAt, new Date('2024-01-01'))
lte(user.rating, 5)
```

#### `inArray(value, array)`
Check if a value is in an array:
```ts
inArray(user.id, [1, 2, 3])
inArray(user.role, ['admin', 'moderator'])
```

#### `like(value, pattern)`, `ilike(value, pattern)`
String pattern matching:
```ts
like(user.name, 'John%')    // Case-sensitive
ilike(user.email, '%@gmail.com')  // Case-insensitive
```

#### `isUndefined(value)`, `isNull(value)`
Check for missing vs null values:
```ts
// Check if a property is missing/undefined
isUndefined(user.profile)

// Check if a value is explicitly null
isNull(user.profile)
```

These functions are particularly important when working with joins and optional properties, as they distinguish between:
- `undefined`: The property is absent or not present
- `null`: The property exists but is explicitly set to null

**Example with joins:**
```ts
// Find users without a matching profile (left join resulted in undefined)
const usersWithoutProfiles = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .leftJoin(
      { profile: profilesCollection },
      ({ user, profile }) => eq(user.id, profile.userId)
    )
    .where(({ profile }) => isUndefined(profile))
)

// Find users with explicitly null bio field
const usersWithNullBio = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .where(({ user }) => isNull(user.bio))
)
```

### Logical Operators

#### `and(...conditions)`
Combine conditions with AND logic:
```ts
and(
  eq(user.active, true),
  gt(user.age, 18),
  eq(user.role, 'user')
)
```

#### `or(...conditions)`
Combine conditions with OR logic:
```ts
or(
  eq(user.role, 'admin'),
  eq(user.role, 'moderator')
)
```

#### `not(condition)`
Negate a condition:
```ts
not(eq(user.active, false))
```

### String Functions

#### `upper(value)`, `lower(value)`
Convert case:
```ts
upper(user.name)  // 'JOHN'
lower(user.email) // 'john@example.com'
```

#### `length(value)`
Get string or array length:
```ts
length(user.name)     // String length
length(user.tags)     // Array length
```

#### `concat(...values)`
Concatenate strings:
```ts
concat(user.firstName, ' ', user.lastName)
concat('User: ', user.name, ' (', user.id, ')')
```

### Mathematical Functions

#### `add(left, right)`
Add two numbers:
```ts
add(user.salary, user.bonus)
```

#### `subtract(left, right)`
Subtract two numbers:
```ts
subtract(user.salary, user.deductions)
```

#### `multiply(left, right)`
Multiply two numbers:
```ts
multiply(item.price, item.quantity)
```

#### `divide(left, right)`
Divide two numbers (returns `null` on divide-by-zero):
```ts
divide(order.total, order.itemCount)
```

#### Computed Columns in orderBy

You can use math functions directly in `orderBy` to sort by computed values. This is useful for ranking algorithms that combine multiple factors:

```ts
import { subtract, multiply, divide } from '@tanstack/db'

// HN-style ranking: balance rating with recency
// Date.now() is captured when this query is created. Recreate the query if
// you need the recency score to advance as time passes.
const rankedRecipes = createLiveQueryCollection((q) =>
  q
    .from({ r: recipesCollection })
    .orderBy(
      ({ r }) =>
        subtract(
          multiply(r.rating, r.timesMade), // weighted rating
          divide(
            subtract(Date.now(), r.lastMadeAt), // time since last made
            3600000 * 24 // convert ms to days
          )
        ),
      'desc'
    )
    .limit(20)
)
```

> **Note:** When using computed expressions in `orderBy` with `limit()`, lazy loading optimization is skipped (all matching data is loaded first, then sorted). For large collections where this matters, consider pre-computing the ranking score as a stored field.

### Utility Functions

#### `coalesce(...values)`
Return the first non-null/undefined value:
```ts
coalesce(user.displayName, user.name, 'Unknown')
```

This is useful for display fallbacks when the stored value is `null` or
`undefined`:

```ts
.select(({ document }) => ({
  ...document,
  displayTitle: coalesce(document.title, 'Untitled document'),
}))
```

If you also need to treat another value, such as an empty string, as missing,
use `caseWhen` to express that condition explicitly.

#### `caseWhen(condition, value, ...)`
Return the value for the first matching condition, similar to SQL `CASE WHEN`.
Arguments are provided as condition/value pairs followed by an optional default
value:

```ts
caseWhen(gt(user.age, 65), 'senior', gt(user.age, 18), 'adult', 'minor')
```

If no condition matches and no default value is provided, scalar expressions
return `null`.

Use `caseWhen` when a computed field needs conditional logic that cannot be
represented with `coalesce` alone. For example, to display a fallback for both
`null`/`undefined` and empty-string titles:

```ts
.select(({ document }) => ({
  ...document,
  displayTitle: caseWhen(
    eq(coalesce(document.title, ''), ''),
    'Untitled document',
    document.title,
  ),
}))
```

`caseWhen` can also be used in expression contexts such as `select`, `where`,
`orderBy`, `groupBy`, `having`, and equality join operands.

### Aggregate Functions

#### `count(value)`
Count non-null values:
```ts
count(user.id)        // Count all users
count(user.postId)    // Count users with posts
```

#### `sum(value)`
Sum numeric values:
```ts
sum(order.amount)
sum(user.salary)
```

#### `avg(value)`
Calculate average:
```ts
avg(user.salary)
avg(order.amount)
```

`sum` and `avg` skip `null` and `undefined`, as SQL does: `avg` divides by the
number of other values, so `avg` of `null` and `2` is `2`. A group with no
other value gives `undefined`, so over a field that can be `null` or
`undefined` the result type is `number | undefined`.

#### `min(value)`, `max(value)`
Find minimum and maximum values:
```ts
min(user.salary)
max(order.amount)
```

`min` and `max` skip `null` and `undefined`, as SQL does. They compare the
other values in the [sorting order](./sorting.md#mixed-kinds-in-local-queries),
with strings in UTF-16 code-unit order, which matches SQLite's default
collation for text below U+10000. When the group holds a value, the result is
one of them: a string is not converted to a number, and `NaN` sorts after
every other number. A group with no other value
gives `undefined`.

### Function Composition

Functions can be composed and chained:

```ts
// Complex condition
and(
  eq(user.active, true),
  or(
    gt(user.age, 25),
    eq(user.role, 'admin')
  ),
  not(inArray(user.id, bannedUserIds))
)

// Complex transformation
concat(
  upper(user.firstName),
  ' ',
  upper(user.lastName),
  ' (',
  user.id,
  ')'
)

// Complex aggregation
avg(add(user.salary, coalesce(user.bonus, 0)))
```

## Functional Variants

The functional variant API provides an alternative to the standard API, offering more flexibility for complex transformations. With functional variants, the callback functions contain actual code that gets executed to perform the operation, giving you the full power of JavaScript at your disposal.

> [!WARNING]
> The functional variant API cannot be optimized by the query optimizer or use collection indexes. It is intended for use in rare cases where the standard API is not sufficient.

### Functional Select

> [!WARNING]
> `fn.select()` cannot consume Collection-valued includes, even when the callback ignores or passes through that field. This also applies to nested Collection-valued includes. Use `toArray()` or `materialize()` in the upstream `.select()` to provide inline child values. Keep these helpers outside the functional callback.

Inline child updates rerun the functional projection. Arrays support JavaScript calculations, but do not expose Collection methods such as `get()`, `createIndex()`, or `subscribeChanges()`. To keep live child Collections, use standard `.select()`, or perform parent-only `.fn.select()` work before adding the child include.

> [!WARNING]
> `fn.select()` cannot be used with `groupBy()`. The `groupBy` operator needs to statically analyze the `select` clause to discover which aggregate functions to compute, which is not possible with an opaque JavaScript function. Use the standard `.select()` API for grouped queries.

Use `fn.select()` for complex transformations with JavaScript logic:

```ts
const userProfiles = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .fn.select((row) => ({
      id: row.user.id,
      displayName: `${row.user.firstName} ${row.user.lastName}`,
      salaryTier: row.user.salary > 100000 ? 'senior' : 'junior',
      emailDomain: row.user.email.split('@')[1],
      isHighEarner: row.user.salary > 75000,
    }))
)
```

### Functional Where

Use `fn.where()` for complex filtering logic:

```ts
const specialUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .fn.where((row) => {
      const user = row.user
      return user.active && 
             (user.age > 25 || user.role === 'admin') &&
             user.email.includes('@company.com')
    })
)
```

### Functional Having

Use `fn.having()` for complex aggregation filtering:

```ts
const highValueCustomers = createLiveQueryCollection((q) =>
  q
    .from({ order: ordersCollection })
    .groupBy(({ order }) => order.customerId)
    .select(({ order }) => ({
      customerId: order.customerId,
      totalSpent: sum(order.amount),
      orderCount: count(order.id),
    }))
    .fn.having(({ $selected }) => {
      return $selected.totalSpent > 1000 && $selected.orderCount >= 3
    })
)
```

### Complex Transformations

Functional variants excel at complex data transformations:

```ts
const userProfiles = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .fn.select((row) => {
      const user = row.user
      const fullName = `${user.firstName} ${user.lastName}`.trim()
      const emailDomain = user.email.split('@')[1]
      const ageGroup = user.age < 25 ? 'young' : user.age < 50 ? 'adult' : 'senior'
      
      return {
        userId: user.id,
        displayName: fullName || user.name,
        contactInfo: {
          email: user.email,
          domain: emailDomain,
          isCompanyEmail: emailDomain === 'company.com'
        },
        demographics: {
          age: user.age,
          ageGroup: ageGroup,
          isAdult: user.age >= 18
        },
        status: user.active ? 'active' : 'inactive',
        profileStrength: fullName && user.email && user.age ? 'complete' : 'incomplete'
      }
    })
)
```

### Type Inference

Functional variants maintain full TypeScript support:

```ts
const processedUsers = createLiveQueryCollection((q) =>
  q
    .from({ user: usersCollection })
    .fn.select((row): ProcessedUser => ({
      id: row.user.id,
      name: row.user.name.toUpperCase(),
      age: row.user.age,
      ageGroup: row.user.age < 25 ? 'young' : row.user.age < 50 ? 'adult' : 'senior',
    }))
)
```

### When to Use Functional Variants

Use functional variants when you need:
- Complex JavaScript logic that can't be expressed with built-in functions
- Integration with external libraries or utilities
- Full JavaScript power for custom operations

The callbacks in functional variants are actual JavaScript functions that get executed, unlike the standard API which uses declarative expressions. This gives you complete control over the logic but comes with the trade-off of reduced optimization opportunities.

However, prefer the standard API when possible, as it provides better performance and optimization opportunities.
