/** Actual local-only Collections over one real factory; values stay in the oracle. */
import { createCollection } from '@tanstack/db'
import {
  PersistedCollectionDurabilityError,
  persistedCollectionOptions,
} from '../src'
import type { PersistedCollectionPersistence } from '../src'
import type {
  LocalMutationHistory,
  LocalMutationResult,
  LocalMutationRow,
} from './sync-metadata-schema-local-mutation-oracle'

// The Browser page imports this driver, so it must not load the oracle
// module, which loads `@tanstack/oracles` and its Node-only dependencies.
const row = (h: LocalMutationHistory, id: number, stage: number) => ({
  id,
  v: { stage, value: h.value },
})

export async function recordLocalMutationSchema(
  h: LocalMutationHistory,
  createHost: () => Promise<{
    persistence: PersistedCollectionPersistence
    close: () => Promise<void> | void
  }>,
): Promise<LocalMutationResult> {
  const result: LocalMutationResult = { diagnostics: [] }
  const cleanup: Array<() => unknown> = []
  const id = `schema-local-items`
  const target = { kind: `eager` as const, collectionId: id }
  try {
    const host = await createHost()
    cleanup.unshift(() => host.close())
    const start = async (schemaVersion: number) => {
      const options = persistedCollectionOptions<LocalMutationRow, number>({
        id,
        schemaVersion,
        getKey: (row) => row.id,
        persistence: host.persistence,
      })
      const collection = createCollection(options)
      cleanup.unshift(() => collection.cleanup())
      await collection.preload()
      return { collection, adapter: options.persistence.adapter }
    }
    const durableRows = async (
      adapter: Awaited<ReturnType<typeof start>>[`adapter`],
    ) =>
      Object.fromEntries(
        (await adapter.loadResumeSnapshot(target)).rows.map((row) => [
          row.key,
          structuredClone(row.value),
        ]),
      ) as Record<string, LocalMutationRow>
    const original = await start(1)
    await original.collection.insert(row(h, 1, 1)).when(`settled`)
    const current = await start(h.resolution === `same-schema` ? 1 : 2)
    await current.collection.insert(row(h, 2, 2)).when(`settled`)
    try {
      const transaction =
        h.mutation === `insert`
          ? original.collection.insert(row(h, 3, 3))
          : original.collection.update(1, (draft) => {
              draft.v = row(h, 1, 3).v
            })
      await transaction.when(`settled`)
      result.outcome = { kind: `fulfilled` }
    } catch (error) {
      result.outcome = {
        kind: `rejected`,
        name: error instanceof Error ? error.name : String(error),
        durability: error instanceof PersistedCollectionDurabilityError,
      }
    }
    result.durable = await durableRows(current.adapter)
    const fresh = await start(h.resolution === `same-schema` ? 1 : 2)
    result.fresh = Object.fromEntries(
      [...fresh.collection.base.entries()].map(([key, row]) => [
        key,
        structuredClone(row),
      ]),
    )
  } catch (error) {
    result.diagnostics.push(
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    )
  } finally {
    for (const release of cleanup) {
      try {
        await release()
      } catch (error) {
        result.diagnostics.push(`cleanup: ${String(error)}`)
      }
    }
  }
  return result
}
