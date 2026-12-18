---
title: Testing Collection Adapters
id: guide/testing-collection-adapters
---

# Testing Collection Adapters

`@tanstack/db/collection-oracles` contains the oracles that TanStack DB runs
against its own collection adapters. Run the same oracles against your adapter
and your backend to check that live queries over your collections give the
results that TanStack DB promises.

An oracle checks a law, not a list of examples. Each oracle generates many
legal query and write histories, computes the expected result of each one
from the exact rows in your backend with an independent model, and compares
it with the rows and change events that your collections deliver. You supply
your backend, your collections, and a way to write to the backend. The oracle
supplies the histories, the expected results, and the comparison. The oracles
are built on [`@tanstack/oracles`](https://github.com/TanStack/oracles), so a
failure prints the law it broke, the shrunk history, and a command that
replays it.

## What the oracles check

| Oracle              | Law                                                                                                                                                                                                                                                                                                                                                  | Checked                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `predicatesOracle`  | A filtered query over an on-demand collection shows exactly the fixture rows that its filters select under SQL three-valued logic: comparisons, `like` and `ilike` (with `lower()`), `inArray`, `isNull`, `not`, `and`, `or`, over strings, numbers, `bigint`, `Date`, and members of the JSON field (`metadata.score`), plus null checks on the JSON field. Each row has its own key and unchanged values, JSON included, in order when ordered. | when `preload()` resolves                       |
| `paginationOracle`  | An ordered, windowed query shows the rows of exactly its window: one to three sort terms with explicit direction, null placement, and collation, any `offset` and `limit`, and `setWindow` moves. A second query on the same collection keeps its own window. Rows that rank equal may come in any order.                                              | when `preload()` and each `setWindow` resolve |
| `paginationRequestsOracle` | Each subset request that your backend receives with a limit orders by every sort term of the query, in order, with its direction, null placement, and collation, and no request selects a row that the query's filters reject. It needs `backendRequests` in your configuration. The filter clause assumes that your adapter sends each filter exactly: an adapter that sends a wider filter and filters the rows itself fails it. | the requests your backend received by `preload()` and each `setWindow` |
| `joinsOracle`       | An `inner`, `left`, `right`, or `full` join of Users, Posts, and Comments, over eager and on-demand collections, shows exactly the joined rows, including Users with several Posts, unmatched rows on either side, filters on an absent side, and ordered windows.                                                                                      | when `preload()` resolves                       |
| `liveUpdatesOracle` | Under a filtered query, inserts, updates, and deletes in your backend reach the query's rows, and the subscription's change events rebuild those rows at every callback. After `unsubscribe()`, no callback runs.                                                                                                                                      | after each write settles                        |

Every oracle compares whole rows: a row has exactly its table's fields with
their values unchanged, plus the live-query virtual properties (`$key`,
`$origin`, `$hasPendingWrites`, `$collectionId`). A row that carries another
field, such as a backend column outside the schema, fails.

Each file that defines an oracle opens with its law, the authority for it,
and its limits. Read them in `node_modules/@tanstack/db/src/collection-oracles/`.

## Requirements

- These packages in your test setup. `@tanstack/db` does not depend on
  them, so install them as devDependencies of your adapter:
  - `@tanstack/oracles` 0.0.7
  - `fast-check` 4
  - `vitest` 4.1 or later. The oracles register their tests with Vitest.
- An ES module test runtime in Node. `@tanstack/db/collection-oracles` has
  no CommonJS entry. A harness that runs in a browser, a WebView, or a mobile
  app can import `captureSeedData` and `generateSeedData` from
  `@tanstack/db/collection-oracles/fixture`, which needs none of these
  packages.
- A backend that can store the fixture tables `users`, `posts`, and
  `comments`, with the field names and value types of the exported
  `OracleUser`, `OraclePost`, and `OracleComment` types. Your adapter must
  deliver `Date` values as `Date`, `bigint` values as `bigint`, and JSON fields
  as objects.
- A collection for each table in eager mode and in on-demand mode. If your
  adapter has only one mode, use that mode for both.
- Functions that write to the backend directly, outside the collection:
  `insertUser`, `updateUser`, `deleteUser`, `insertPost`, and `deletePost`.
  The joins and live-updates oracles use them to make changes that your
  adapter must sync.
- For `paginationRequestsOracle`, a log of the subset requests that your
  backend receives: `backendRequests()` returns the requests received since
  its last call, oldest first, as the `LoadSubsetOptions` (`where`,
  `orderBy`, `limit`) that each one stands for, and forgets them. Record them
  where the backend receives them, after your adapter's translation. A Query
  Collection's `queryFn` receives them as `ctx.meta.loadSubsetOptions`; an
  adapter that sends SQL or URL parameters translates them back.

## Wire up your adapter

1. Generate the fixture rows and capture them before your backend receives
   them. The captured copy is the authority for every expected result.
2. Load the rows into your backend unchanged.
3. Create the collections.
4. Return a `CollectionOracleConfig`, with `backendRequests` for
   `paginationRequestsOracle` (a `CollectionOracleRequestsConfig`), and register each oracle with the
   adapter code it judges in `owns`.

```ts
import { createCollection } from '@tanstack/db'
import {
  captureSeedData,
  generateSeedData,
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  paginationRequestsOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { afterAll, beforeAll } from 'vitest'
import { acmeCollectionOptions } from '../src'
import { acmeTestBackend } from './backend'
import type {
  CollectionOracleRequestsConfig,
  OracleComment,
  OraclePost,
  OracleUser,
} from '@tanstack/db/collection-oracles'

let config: CollectionOracleRequestsConfig

beforeAll(async () => {
  // 1. Capture the rows before the backend receives them.
  const seed = generateSeedData()
  const fixture = captureSeedData(seed)

  // 2. Load them into the backend unchanged.
  const backend = await acmeTestBackend.start()
  await backend.insertMany(`users`, seed.users)
  await backend.insertMany(`posts`, seed.posts)
  await backend.insertMany(`comments`, seed.comments)

  // 3. Create one collection per table and sync mode.
  const tables = (syncMode: `eager` | `on-demand`) => ({
    users: createCollection<OracleUser>(
      acmeCollectionOptions({
        id: `oracle-users-${syncMode}`,
        table: `users`,
        syncMode,
        getKey: (user) => user.id,
      }),
    ),
    posts: createCollection<OraclePost>(
      acmeCollectionOptions({
        id: `oracle-posts-${syncMode}`,
        table: `posts`,
        syncMode,
        getKey: (post) => post.id,
      }),
    ),
    comments: createCollection<OracleComment>(
      acmeCollectionOptions({
        id: `oracle-comments-${syncMode}`,
        table: `comments`,
        syncMode,
        getKey: (comment) => comment.id,
      }),
    ),
  })

  // 4. Describe the backend to the oracles.
  config = {
    fixture,
    collections: { eager: tables(`eager`), onDemand: tables(`on-demand`) },
    mutations: {
      insertUser: (user) => backend.insert(`users`, user),
      updateUser: (id, updates) => backend.update(`users`, id, updates),
      deleteUser: (id) => backend.delete(`users`, id),
      insertPost: (post) => backend.insert(`posts`, post),
      deletePost: (id) => backend.delete(`posts`, id),
    },
    // The subset requests the backend received, for paginationRequestsOracle.
    backendRequests: () => backend.takeRequests(),
  }
})

afterAll(async () => {
  const { eager, onDemand } = config.collections
  await Promise.all(
    [eager, onDemand].flatMap((tables) =>
      Object.values(tables).map((collection) => collection.cleanup()),
    ),
  )
  await acmeTestBackend.stop()
})

const getConfig = () => Promise.resolve(config)

predicatesOracle(getConfig, { owns: [`src/acme.ts#acmeCollectionOptions`] })
paginationOracle(getConfig, { owns: [`src/acme.ts#acmeCollectionOptions`] })
paginationRequestsOracle(getConfig, {
  owns: [`src/acme.ts#acmeCollectionOptions`],
})
joinsOracle(getConfig, { owns: [`src/acme.ts#acmeCollectionOptions`] })
liveUpdatesOracle(getConfig, { owns: [`src/acme.ts#acmeCollectionOptions`] })
```

Register the oracles at the top level of the file, not inside a `describe`.
`getConfig` runs at the start of every history. Each history cleans up the
queries that it creates, and deletes the rows that it inserts, before the
next one starts.

## Find what your oracles miss: `owns`

`owns` names the adapter code that an oracle judges: source paths relative to
your package (`src/acme.ts`), or a function with its static call tree
(`src/acme.ts#acmeCollectionOptions`). Write it inline as a literal list, as
above. `oracle-gaps`, the gap report of `@tanstack/oracles`, reads it from the
call without running your tests.

The gap report changes your owned code one small edit at a time (a mutant)
and runs your oracle files against each edit. A mutant that every oracle
still passes is a gap: a change to your adapter that no law notices.

```sh
npx oracle-gaps --package . --source src/acme.ts --config vitest.oracles.config.ts --seed 1
```

A gap means a law needs a wider history or a closer comparison, or that the
adapter has code that no promise covers. Each run ends with a report of the
mutants that were killed, by which law, and the ones that survived.

## Rules for the configuration

- **Never read the fixture back from a collection.** `fixture` must return the
  rows as the backend first received them. An expected result that comes from
  your adapter cannot detect a bug in your adapter.
- **Keep the backend in its initial state between histories.** The oracles
  predict from `fixture` and from the rows that a history inserts. Every
  history deletes its own rows before it ends. If your own tests share the
  backend, they must do the same.
- **Write to the backend, not to the collection.** `mutations` must change the
  source of truth directly, as another client would. Your adapter must then
  deliver the change through sync. Each function can resolve as soon as the
  backend accepts the write. The oracles wait for the collection to show it.
- **Let each load read the backend.** The joins and live-updates oracles write
  to the backend between loads. If your adapter can answer a load from a
  cache that a released query left behind, clear that cache in `getConfig`,
  which runs before every history. The laws allow a cache-backed adapter to
  resolve `preload()` of a reacquired subset with the rows it cached when
  the subset was released, until its refetch lands. For example, a Query
  collection reacquiring a released subset shows its retained Query cache
  entry under the usual `staleTime` and `gcTime` rules, so its oracle setup
  removes the inactive on-demand entries in `getConfig`:

  ```ts
  const getConfig = () => {
    queryClient.removeQueries({
      queryKey: [`oracle`],
      type: `inactive`,
      predicate: (query) => query.queryKey[2] !== `eager`,
    })
    return Promise.resolve(config)
  }
  ```

  Leave eager entries in place: a removed eager entry restarts with a first
  fetch, and a refetch during a first fetch joins it (next rule). Test your
  cache's own freshness rules separately.
- **Refetch after each backend write, outside a first load.** A Query
  collection's `collection.utils.refetch()` and `queryClient.invalidateQueries()`
  follow Query Core: a refetch while the Query has data starts a new fetch,
  but a refetch while its first fetch is in flight joins that fetch, which
  read the backend before the write. The write then arrives with the next
  fetch. Make your mutation functions refetch after the backend accepts the
  write, and do not remove an entry that a history's eager collection uses.
- **Accept rows whose parent does not exist.** The joins oracle inserts Posts
  whose `userId` matches no User, to produce the unmatched rows of `right`
  and `full` joins. Your adapter must show those rows correctly, so your
  test backend must accept them. A backend that enforces this foreign key
  rejects those writes, and the oracle reports the error.
- **Deliver each write within 10 seconds.** The joins oracle waits up to
  10 seconds for its owned rows to reach your eager collections, and the
  live-updates oracle polls each write's result for up to 10 seconds before
  it judges the rows. The limit is fixed: a slower delivery fails as a
  timeout. A delivery that
  is wrong for a while and then right passes: the oracles judge the settled
  rows and the change events, not the rows in between.
- **Run the oracle files serially** if several test files share one backend.
  Set `fileParallelism: false` in your Vitest configuration.

## Reproducing a failure

A failure names the law, the checkpoint, the difference, the shrunk history,
and an `oracle-replay` command that reruns it with the same seed.

`generateSeedData()` creates dates relative to the current time, so the rows
are different on each run. Pass `diagnostics` to `captureSeedData` to record
the exact rows that a run used:

```ts
import {
  captureSeedData,
  generateSeedData,
} from '@tanstack/db/collection-oracles/fixture'

const fixture = captureSeedData(generateSeedData(), {
  registration: `packages/acme-db-collection/e2e/oracles.e2e.test.ts`,
  provider: `Acme server 4.2`,
})
```

The function writes one `[db-e2e-fixture]` JSON line to the console, or to
`diagnostics.emit`. The line contains the encoded rows.

Dates that cross the adapter can go wrong only outside UTC. If your e2e
config picks a time zone for each run, the seed does not include it: set the
same `TZ` again when you replay a failure or compare two runs with a fixed
seed.

## Limits

The oracles judge the results that live queries over your collections show.
They do not judge your mutation handlers, optimistic state, persistence, or
error reporting. `paginationRequestsOracle` judges the order and the
filters of each request your backend receives, but not its cursor or offset,
so you can page through the data in any way that gives the correct rows. The histories are generated over one fixture of about 100 rows
per table, with ASCII strings; each oracle's file lists its further limits.

Your adapter may send a query's string order to its backend when the
backend collates as the query asks. `stringSort: 'lexical'` compares UTF-16
code units, as JavaScript's `<` does. A binary SQL collation, such as
SQLite's `BINARY` or PostgreSQL's `"C"`, compares code points. The two
differ only between a character above U+FFFF and one from U+E000 to
U+FFFF. The oracles do not test that difference: the adapter assumes that the
backend's collation is the query's. A green run means
that your adapter satisfies these laws for the histories that ran. It does
not prove that your adapter is correct for every history.
