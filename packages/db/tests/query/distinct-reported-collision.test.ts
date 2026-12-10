// The issue fixed Math.random only before module initialization. Restore it
// before any test work; neither the hash implementation nor its output is mocked.
import { expect, it, vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { hash } from '../../../db-ivm/src/hashing/hash.js'
import {
  checkDistinctSnapshot,
  distinctCollisionValues,
} from '../../../db-ivm/tests/distinct-incrementalization-oracle.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'

const restoreRandom = vi.hoisted(() => {
  const nativeRandom = Math.random
  Math.random = () => 0.5
  return () => {
    Math.random = nativeRandom
  }
})
restoreRandom()

it(`keeps two selected rows with one digest distinct, with repeatable hash initialization`, async () => {
  // The reported pair (item-51277, item-90754) is tried first; when the hash
  // stream changes, a birthday search finds another pair under this
  // initialization. Reject setup if no pair collides.
  const rows = distinctCollisionValues(hash).slice(0, 2)
  process.stdout.write(
    `colliding pair ${JSON.stringify(rows.map((row) => row.id))} digests ${JSON.stringify(rows.map(hash))}\n`,
  )
  expect(hash(rows[0]!)).toBe(hash(rows[1]!))
  const source = createCollection(
    mockSyncCollectionOptions({
      id: `collision-repro`,
      getKey: (row: { id: string; value: number }) => row.id,
      initialData: [],
    }),
  )
  const query = createLiveQueryCollection({
    query: (q) =>
      q
        .from({ row: source })
        .select(({ row }) => ({ id: row.id, value: row.value }))
        .distinct(),
    startSync: true,
  })
  const retain = query.subscribeChanges(() => {})
  await withOracleCleanup(async () => {
    source.utils.begin()
    for (const value of rows) source.utils.write({ type: `insert`, value })
    await source.utils.commit()
    checkDistinctSnapshot(
      query.toArray,
      rows.map((row) => [row, 1]),
      0,
    )
  }, [
    () => retain.unsubscribe(),
    () => query.cleanup(),
    () => source.cleanup(),
  ])
})
