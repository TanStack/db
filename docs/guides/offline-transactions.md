---
title: Offline Transactions
id: offline-transactions
---

`@tanstack/offline-transactions` gives the leader a durable outbox for pending mutations. The executor retries stored mutations when it can reach the server. The leader restores their optimistic state after a restart.

The outbox stores pending writes. [SQLite persistence](./sqlite-persistence.md) stores Collection rows. It can also save sync metadata for supported adapters. You can use either package alone or use them together.

## Start on the web

Install the package:

```sh
npm install @tanstack/offline-transactions
```

This example starts from an existing `todos` Collection. The server must accept the same idempotency key on repeated requests.

Keep the `collections` registry keys and Collection IDs stable across restarts. The executor uses that registry to restore stored mutations.

An action chooses its path when invoked. If `executor.isOfflineEnabled` is false then, it uses the online-only path without durable retry. If it selects the offline path but loses leadership before its outbox write, the transaction rejects with `NonRetriableError` and rolls back its optimistic change.

```ts
import {
  NonRetriableError,
  startOfflineExecutor,
} from '@tanstack/offline-transactions'

type Todo = { id: string; title: string; completed: boolean }

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpError'
  }
}

const executor = startOfflineExecutor({
  collections: { todos },
  mutationFns: {
    saveTodo: async ({ transaction, idempotencyKey }) => {
      const todo = transaction.mutations[0]?.modified as Todo | undefined
      if (!todo) throw new NonRetriableError('Todo mutation is missing')

      const response = await fetch('/api/todos', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(todo),
      })

      if (response.status === 422) {
        throw new NonRetriableError('The server rejected this todo')
      }
      // This todo API treats these responses as permanent.
      if ([404, 405, 409, 410].includes(response.status)) {
        throw new NonRetriableError(`Todo request rejected: ${response.status}`)
      }
      if (!response.ok) throw new HttpError(response.status)

      // Wait for a server read or sync observation here if your app needs it.
    },
  },
})

await executor.waitForInit()

const addTodo = executor.createOfflineAction<Todo>({
  mutationFnName: 'saveTodo',
  onMutate: (todo) => {
    todos.insert(todo)
  },
})

const transaction = addTodo({
  id: crypto.randomUUID(),
  title: 'Buy milk',
  completed: false,
})

// Report final failure. This promise can stay pending offline.
void transaction.when('settled').catch((error) => console.error(error))
```

`onMutate` must be synchronous. It applies the optimistic change before the executor writes the outbox entry. If that write fails, the transaction fails. A visible optimistic change alone does not prove durable storage.

When `isOfflineEnabled` is true, the executor calls the named `mutationFn` after it records the transaction. A temporary error leaves the entry available for retry. `NonRetriableError` marks a permanent failure and rolls back optimistic state.
The todo examples assume 404, 405, 409, 410, and 422 are permanent for their
server. Change that classification to match your server contract. Responses
such as 408 and 429 can be recoverable.

Set `shouldRetry(error, retryCount)` on the executor config to change the
retry decision after a named mutation function rejects. Return `true` to retry,
`false` to stop, or `undefined` to keep the default decision. For example, the
hook can return `true` for a recoverable 401 and `undefined` for other errors:

```ts
shouldRetry: (error) =>
  error instanceof HttpError && error.status === 401 ? true : undefined,
```

`fetch` does not reject on an HTTP error response. The named mutation function
above throws an `HttpError` that carries the numeric status. Retry a 401 only
when the app can refresh its credentials between attempts.
The hook receives the named mutation function's `Error` and a retry count of
`0` on the first failure. The same `Error` instance is passed through; a
rejection with a non-`Error` value is converted to an `Error` and may lose
custom fields.
The hook is synchronous and shared by all named mutation functions. An async
hook returns a Promise, which fails its outbox row. Put function-specific
context on the thrown error when retry rules differ between functions.
`NonRetriableError` always stops without calling the hook. Retry delays and
configured jitter remain unchanged. A retried offline transaction keeps its
FIFO position. If the hook throws or returns another value, the executor
records a terminal rejection, removes only that outbox row, and rejects its
`when('settled')` promise with the hook failure. Once deletion is acknowledged,
queued transactions continue in creation order. New commits may join the queue
during cleanup, but cannot run ahead of the failed row's deletion. A fresh
executor does not replay the failed row. The named mutation function error is
logged; the hook failure is the caller-facing and stored error. Stored errors
retain `name`, `message`, and `stack`, but a restart does not restore an
arbitrary error subclass or its custom fields. If writing the terminal marker or
deleting the row fails, the caller still rejects with the hook failure while
the executor stops with the storage error and retains queued work. A saved
marker prevents a provider call on restart; an unmarked row can replay.

If an outbox phase write or deletion fails after `mutationFn` settles, the
executor stops processing queued work, and its batch promise rejects with the
storage error. The affected transaction's `when('settled')` promise also rejects
with the storage error after a successful mutation function, with the named
mutation function error after a terminal provider failure, or with the hook
error after a retry decision failure. After storage recovers,
restart the offline executor over the retained outbox. A durable phase marker
prevents another named mutation function call. If the marker write failed,
that function may be called again.

The executor sends a stable `idempotencyKey` with each attempt. A server can receive an attempt more than once, especially after a restart or leadership change. Make the server treat repeated keys as one logical mutation.

## Wait for the right result

`waitForInit()` waits for storage setup, leader election, and the initial outbox read. It does not wait for every pending mutation to reach the server.

`transaction.when('settled')` settles when the offline transaction completes
or fails. Successful settlement means the configured `mutationFn` returned and
the storage adapter acknowledged outbox deletion. It proves server confirmation
only if that function waits for a server acknowledgement, read-back, or sync
observation. If deletion fails, the promise rejects with the storage error.
A server must honor the supplied idempotency key because a crash before
the executor records provider completion can replay the request.

Do not await `transaction.when('settled')` before you show an offline page. A pending mutation can keep that promise open until connectivity returns. Use it to update submission status or report a final error.

For a multi-step manual transaction, use `createOfflineTransaction`:

```ts
const offlineTransaction = executor.createOfflineTransaction({
  mutationFnName: 'saveBatch',
  autoCommit: false,
})

offlineTransaction.mutate(() => {
  todos.insert({ id: crypto.randomUUID(), title: 'First', completed: false })
  todos.insert({ id: crypto.randomUUID(), title: 'Second', completed: false })
})

void offlineTransaction.commit().catch((error) => console.error(error))
```

Register `saveBatch` in `mutationFns` before you use this example. `commit()` can remain pending during an offline period. The executor also offers `createOfflineAction` for one synchronous optimistic action.

## Storage and leadership

On the web, the executor tests IndexedDB first. It uses localStorage if IndexedDB is unavailable. You can pass a `storage` adapter to choose a different store.

One tab leads outbox processing. The executor prefers Web Locks and then BroadcastChannel for leader election. By default, a follower uses the normal online mutation path without an outbox entry; with `followerWrites: 'durable'`, an initialized follower saves to the shared outbox instead, as described below. The same online-only path applies when durable storage is unavailable.

If neither election API exists, the current fallback treats the tab as the leader. It does not coordinate multiple tabs.

Check `mode`, `storageDiagnostic`, and `isOfflineEnabled` after `waitForInit()`. `mode` describes storage availability. `isOfflineEnabled` also requires leadership.

```ts
await executor.waitForInit()

console.log(executor.mode)
console.log(executor.storageDiagnostic)
console.log(executor.isOfflineEnabled)
```

Set `followerWrites: 'durable'` to keep a follower's writes when it goes offline or closes. The follower saves each write to the shared outbox, and the current or next leader sends it. A write whose tab closes before it can tell the current leader about the save waits for the next leader's replay. The follower's transaction settles with the leader's result. This requires BroadcastChannel: a follower without it uses the online path, while a tab that leads still saves its own writes to the outbox. Every tab that shares the outbox must set the same `followerWrites` mode: a default-mode tab opens no channel, so as leader it never hears a follower's saved write, and it records no outcome for a write it rejects or removes. A follower's write made before `waitForInit()` resolves also uses the online path, while a tab that already leads, for example in `onLeadershipChange(true)` during startup, waits for initialization instead; await `waitForInit()` before writing. A reloaded follower does not show another tab's pending writes optimistically until they sync. The leader records a rejection before it removes the row, so a follower that misses the report still fails with the server's error; a write with no record completed. A rejection record stays until its tab reads it; a leader's replay prunes records older than seven days, and a write saved longer ago than that keeps waiting instead of reading a missing record as success. Every tab must register its collections under the same keys, which also name the channel the tabs share; collection ids may differ. Every tab must also use the same outbox store: the channel does not include the store, and a removal reaches only the leader's store, so a write saved to another store stays pending there even after its removal resolves. Without `storage`, each tab probes on its own and falls back to localStorage when IndexedDB is unavailable; pass the same `storage`, such as `new IndexedDBAdapter()`, in every tab to rule that out. A leader that cannot read a follower's saved write reports it and keeps the write pending, and a leader whose outbox replay failed replays again when connectivity changes. Removing a saved write with `removeFromOutbox()` or `clearOutbox()` before it is sent fails its writer's transaction. A follower asks the leader to make the removal, because only the leader knows whether the server call started; a call that already started keeps the server's outcome, while a write waiting to retry after a retryable failure fails with the removal error. A removal waits for a call that is already running, so it can take as long as that call; if the call fails retryably, the removal then removes the retry and fails the write with the removal error. The row stays while the call runs, so a leader that closes meanwhile leaves the write to the next leader, which can send it again, as it would without the removal. An executor that replaces a disposed one over the same Collection objects also settles the writes its predecessor saved when another tab settled them meanwhile. Without BroadcastChannel, and in the default mode, a tab that saved a write as leader and lost leadership before it was sent learns no outcome from the outbox, so its transaction keeps waiting.

Use `onStorageFailure` when the built-in web stores are unavailable. Use `onLeadershipChange` when the UI needs to show which tab owns the outbox. A follower can become the leader after the current leader leaves.

## React Native and Expo

Install the package, its network detector, and storage for the example adapter. Copy the [AsyncStorageAdapter example](https://github.com/TanStack/db/blob/main/examples/react-native/offline-transactions/src/db/AsyncStorageAdapter.ts) into your app before you import it:

```sh
npm install @tanstack/offline-transactions @react-native-community/netinfo @react-native-async-storage/async-storage
```

```ts
import { startOfflineExecutor } from '@tanstack/offline-transactions/react-native'
import { AsyncStorageAdapter } from './AsyncStorageAdapter'

const executor = startOfflineExecutor({
  collections: { todos },
  storage: new AsyncStorageAdapter('offline-todos:'),
  mutationFns: { saveTodo },
})

await executor.waitForInit()
```

The `saveTodo` function and `todos` Collection use the same roles as the web example. `AsyncStorageAdapter` is an application adapter. The package does not export it. A custom adapter must implement `get`, `set`, `delete`, `keys`, and `clear` from `StorageAdapter`.

The executor does not probe a custom storage adapter. If the initial outbox read fails, `waitForInit()` rejects. Handle that error during app startup.

The React Native entry point uses `ReactNativeOnlineDetector` by default. It uses NetInfo and app state events. Pass `onlineDetector` if your app needs another connectivity rule.

## Inspect and manage pending work

```ts
const entries = await executor.peekOutbox()
const pending = executor.getPendingCount()
const running = executor.getRunningCount()
```

The counts describe local work. An outbox entry can include a retry count, next attempt time, and last error. None of these values proves that the server applied the mutation.

`beforeRetry` can remove entries during replay. `onUnknownMutationFn` reports an entry whose registered function is missing. Keep mutation function names stable across releases, or define a migration for stored entries.

The executor also exposes `removeFromOutbox(id)` and `clearOutbox()`. Use these
only when the application decides to discard pending writes. An acknowledged
removal does not cancel a running named mutation function. If that call later
fails, its waiting promises reject with the named mutation function error and
the removed row is not retried. With `followerWrites: 'durable'`, a removal
instead waits for a call already running in the same runtime: if the call
succeeds or fails terminally, its outcome stands, and if it fails with a
retryable error, its waiting promises reject with the removal error and the row
is not retried. Call `dispose()` when the executor's owner ends.

You can replace an executor to change its configuration while keeping the same
Collections and durable outbox. Disposal stops new processing and releases
resources. It preserves pending optimistic state and caller promises. A
successor in the same runtime that replays the outbox and retains every configured
Collection object under its existing registry key settles the original transaction
receipts and per-ID waiters. An unchanged ancillary Collection does not transfer
callers when an affected Collection object changes. Core's conflicting-transaction
rollback rules still apply to pending restored snapshots. You can
construct a new storage adapter over that outbox. Without resumed work, the
callers remain pending. This does not transfer promises across tabs or a page
reload. On logout, separately clean up the account's Collections and decide
whether to keep or discard its stored outbox.

## Use SQLite persistence with the outbox

This React Native recipe stores applied Collection rows in OP-SQLite and pending mutations in AsyncStorage. The Query Collection supplies server sync. Install the packages for both stores and for Query Collection sync:

```sh
npm install @tanstack/db @tanstack/query-core @tanstack/query-db-collection \
  @tanstack/react-native-db-sqlite-persistence @op-engineering/op-sqlite \
  @tanstack/offline-transactions @react-native-async-storage/async-storage \
  @react-native-community/netinfo
```

Copy the [AsyncStorage adapter](https://github.com/TanStack/db/blob/main/examples/react-native/offline-transactions/src/db/AsyncStorageAdapter.ts) into your app. It implements `StorageAdapter`. Neither package exports this adapter. Use an absolute server URL that your device can reach.

Keep the SQLite file name, Collection ID, `todos` registry key, `saveTodo` name, and outbox prefix stable across restarts. The server must treat repeated `Idempotency-Key` values as one mutation. The executor can retry a request after the server applies it.

```ts
import { open } from '@op-engineering/op-sqlite'
import { QueryClient } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import {
  NonRetriableError,
  startOfflineExecutor,
} from '@tanstack/offline-transactions/react-native'
import { queryCollectionOptions } from '@tanstack/query-db-collection'
import {
  createReactNativeSQLitePersistence,
  persistedCollectionOptions,
} from '@tanstack/react-native-db-sqlite-persistence'
import { AsyncStorageAdapter } from './AsyncStorageAdapter'

type Todo = { id: string; title: string; completed: boolean }
const apiUrl = 'https://api.example.com/todos' // Replace with your server URL.

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpError'
  }
}

const database = open({ name: 'todos.sqlite', location: 'default' })
const persistence = createReactNativeSQLitePersistence({ database })
const queryClient = new QueryClient()

const todos = createCollection(
  persistedCollectionOptions<Todo, string>({
    ...queryCollectionOptions<Todo, string>({
      id: 'todos',
      queryClient,
      queryKey: ['todos'],
      queryFn: async () => {
        const response = await fetch(apiUrl)
        if (!response.ok) throw new Error('Could not load todos')
        return (await response.json()) as Array<Todo>
      },
      getKey: (todo) => todo.id,
    }),
    persistence,
    schemaVersion: 1,
  }),
)

const executor = startOfflineExecutor({
  collections: { todos },
  storage: new AsyncStorageAdapter('offline-todos:'),
  mutationFns: {
    saveTodo: async ({ transaction, idempotencyKey }) => {
      const todo = transaction.mutations[0]?.modified as Todo | undefined
      if (!todo) throw new NonRetriableError('Todo mutation is missing')

      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(todo),
      })

      if (response.status === 422) {
        throw new NonRetriableError('The server rejected this todo')
      }
      // This todo API treats these responses as permanent.
      if ([404, 405, 409, 410].includes(response.status)) {
        throw new NonRetriableError(`Todo request rejected: ${response.status}`)
      }
      if (!response.ok) throw new HttpError(response.status)
      await todos.utils.refetch()
    },
  },
})

await executor.waitForInit()
void todos.preload().catch((error) => console.error(error))

const addTodo = executor.createOfflineAction<Todo>({
  mutationFnName: 'saveTodo',
  onMutate: (todo) => {
    todos.insert(todo)
  },
})

const transaction = addTodo({
  id: crypto.randomUUID(),
  title: 'Buy milk',
  completed: false,
})
void transaction.when('settled').catch((error) => console.error(error))
```

For the leader, `waitForInit()` waits for the initial outbox read and optimistic restoration attempt. It does not make `todos` ready. The separate `preload()` call starts Collection loading without blocking offline actions. A screen that needs initial rows can await `todos.preload()` and handle a rejection.

The final `refetch()` asks the server for current rows after a successful write. By default, it can resolve when that read fails. The offline transaction can then settle successfully because the POST succeeded. That read error does not itself request an outbox retry. Check `todos.health` (or the `health` tree of a live query over it) to report or retry the read.

The [React Native offline transactions example](https://github.com/TanStack/db/tree/main/examples/react-native/offline-transactions) shows the full app structure. Its API client does not yet send an idempotency key, so use the request pattern above when you adapt it. The [shopping list example](https://github.com/TanStack/db/tree/main/examples/react-native/shopping-list) also shows Electric sync.

The [Electron example](https://github.com/TanStack/db/tree/main/examples/electron/offline-first) uses a custom SQLite-backed `StorageAdapter` for the outbox. That adapter is separate from the persisted Collection tables.

## Mutation value codecs

The default outbox format preserves its existing JSON, Date, and Temporal behavior. For other mutation value domains, set `mutationCodec` to a codec with a stable `id`, synchronous `encode(value): string`, and synchronous `decode(encoded): unknown`.

Encoded transactions use wire version 4 and retain the codec ID. Configure the same codec on restart. Missing or mismatched codecs, and decoder failures, reject the outbox read with the transaction ID while keeping its storage entry. Readers without version 4 support cannot replay these records. Default writers still emit version 3. A configured codec can read older records through their original decoder.

The codec applies to `modified`, `original`, and `changes`. Transaction metadata keeps the default encoding. Codec functions must not perform network calls. TanStack's Convex adapter supplies `convexMutationCodec` for Convex values and removed fields.
