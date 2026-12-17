/**
 * Ownership and observation helpers shared by the collection oracles.
 *
 * They own only the rows and queries that a test creates, and they release
 * them in reverse order even when the test fails. Expected values never come
 * from here: each oracle computes them from the captured fixture.
 */
import { expect, vi } from 'vitest'
import { createLiveQueryCollection } from '../index.js'
import type { Collection } from '../collection/index.js'
import type { CollectionOracleConfig, OracleUser as User } from './types.js'

/** Wait until `condition` holds, polling every `interval` milliseconds. */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  options: {
    timeout?: number
    interval?: number
    message?: string
  } = {},
): Promise<void> {
  const {
    timeout = 5000,
    interval = 50,
    message = `Condition not met`,
  } = options

  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await condition()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }

  throw new Error(`${message} (timeout after ${timeout}ms)`)
}

/**
 * Wait for a query to have data after preload. An on-demand adapter can
 * deliver the rows of a loaded subset after `preload()` resolves.
 */
export async function waitForQueryData<T extends object>(
  query: Collection<T>,
  options: {
    minSize?: number
    timeout?: number
  } = {},
): Promise<void> {
  const { minSize = 1, timeout = 2000 } = options

  await waitFor(() => query.size >= minSize, {
    timeout,
    interval: 10,
    message: `Query did not load data (expected >= ${minSize}, got ${query.size})`,
  })
}

export function assertCollectionSize<T extends object>(
  collection: Collection<T>,
  expectedSize: number,
  message?: string,
) {
  expect(collection.size, message).toBe(expectedSize)
}

export function assertAllItemsMatch<T extends object>(
  collection: Collection<T>,
  predicate: (item: T) => boolean,
  message?: string,
) {
  const items = Array.from(collection.state.values())
  const failingItems = items.filter((item) => !predicate(item))

  if (failingItems.length > 0) {
    throw new Error(
      message ??
        `${failingItems.length} item(s) did not match predicate: ${JSON.stringify(failingItems[0], (_key, value: unknown) => (typeof value === `bigint` ? `${value}n` : value))}`,
    )
  }
}

export function assertSorted<T, K extends keyof T>(
  items: Array<T>,
  field: K,
  direction: `asc` | `desc` = `asc`,
  message?: string,
) {
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1]![field]
    const curr = items[i]![field]

    if (direction === `asc` ? prev > curr : prev < curr) {
      throw new Error(
        message ??
          `Items not sorted ${direction === `asc` ? `ascending` : `descending`} by ${String(field)}: ${String(prev)} then ${String(curr)} at index ${i}`,
      )
    }
  }
}

/**
 * Run `run`, then clean up every query that it registered with `own`, even
 * when it throws. A single failure is rethrown as is; several are combined.
 */
export async function withQueryCleanup(
  run: (
    own: <T extends { cleanup: () => Promise<void> }>(query: T) => T,
  ) => Promise<void>,
) {
  const queries: Array<{ cleanup: () => Promise<void> }> = []
  const errors: Array<unknown> = []
  try {
    await run((query) => {
      // Register each returned peer before another constructor or await.
      queries.push(query)
      return query
    })
  } catch (error) {
    errors.push(error)
  } finally {
    // Retain the fixed peer arrays' concurrent cleanup intent. Each async
    // callback also captures a synchronous cleanup throw before the next peer.
    const outcomes = await Promise.allSettled(
      queries.map(async (query) => {
        await query.cleanup()
      }),
    )
    for (const outcome of outcomes) {
      if (outcome.status === `rejected`) errors.push(outcome.reason)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, `Query history and cleanup failed`)
}

/** A new User row with a fresh UUID, for a test to insert and own. */
export function userFixture(
  name: string,
  age: number,
  email: string | null = null,
): User {
  return {
    id: globalThis.crypto.randomUUID(),
    name,
    email,
    age,
    isActive: true,
    createdAt: new Date(1_710_381_566_535),
    metadata: null,
    deletedAt: null,
  }
}

/** Detached copies of the public User fields, without virtual properties. */
export function captureUserRows(rows: Iterable<User>): Array<User> {
  return Array.from(rows, (row) =>
    structuredClone({
      id: row.id,
      name: row.name,
      email: row.email,
      age: row.age,
      isActive: row.isActive,
      createdAt: row.createdAt,
      metadata: row.metadata,
      deletedAt: row.deletedAt,
    }),
  )
}

export function assertUserRows(
  actual: Array<User>,
  expected: Array<User>,
): void {
  const byId = (a: User, b: User) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  expect([...actual].sort(byId)).toStrictEqual([...expected].sort(byId))
}

export function waitForUserRows(
  query: { values: () => Iterable<User> },
  expected: Array<User>,
) {
  return vi.waitFor(
    () => {
      const actual = captureUserRows(query.values())
      assertUserRows(actual, expected)
      return actual
    },
    { timeout: 5000 },
  )
}

export function waitForOwnedUser(
  config: CollectionOracleConfig,
  expected: User,
) {
  return vi.waitFor(
    () => {
      const row = config.collections.eager.users.get(expected.id)
      expect(row).toBeDefined()
      assertUserRows(captureUserRows([row!]), [expected])
    },
    { timeout: 5000 },
  )
}

export interface OwnedUsers {
  track: <T extends { cleanup: () => Promise<void> }>(query: T) => T
  insert: (row: User) => Promise<() => Promise<void>>
}

/**
 * Run `run` with helpers that insert backend Users and track queries. Every
 * inserted User is deleted, and every tracked query cleaned up, in reverse
 * order after `run` settles.
 */
export async function withOwnedUsers(
  config: CollectionOracleConfig,
  run: (owned: OwnedUsers) => Promise<void>,
) {
  const mutations = config.mutations
  const cleanups: Array<() => Promise<void>> = []
  const errors: Array<unknown> = []
  try {
    // Eager mode can pause at zero subscribers. Own this observation before
    // any writes, and release it last so backing-row cleanup stays observed.
    const backing = createLiveQueryCollection((q) =>
      q.from({ user: config.collections.eager.users }),
    )
    cleanups.push(() => backing.cleanup())
    await backing.preload()
    expect(backing.status).toBe(`ready`)
    await run({
      track(query) {
        cleanups.push(() => query.cleanup())
        return query
      },
      async insert(row) {
        const id = row.id
        let needsDeletion = true
        const remove = async () => {
          if (!needsDeletion) return
          await mutations.deleteUser(id)
          needsDeletion = false
          await vi.waitFor(
            () => {
              expect(config.collections.eager.users.has(id)).toBe(false)
            },
            { timeout: 5000 },
          )
        }
        // Register before the provider call, including ambiguous failed inserts.
        cleanups.push(remove)
        await mutations.insertUser(structuredClone(row))
        await waitForOwnedUser(config, row)
        return remove
      },
    })
  } catch (error) {
    errors.push(error)
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, `User history and cleanup failed`)
}
