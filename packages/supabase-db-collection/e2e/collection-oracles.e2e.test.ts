/**
 * The public collection oracles, run against Supabase collections over the
 * local Supabase stack of supabase-e2e-config.ts. Each oracle judges
 * `supabaseCollectionOptions`, the adapter entry that builds those
 * collections, so the gap report can mutate it and count the oracles' kills.
 * Each history gets fresh collections, and the previous history's are
 * cleaned up first. The on-demand collections read through a client that
 * logs each PostgREST query string, which postgrest-requests.ts reads back
 * as `LoadSubsetOptions` (`backendRequests`). `paginationRequestsOracle` is
 * not registered here: for a filter PostgREST cannot express, or one on a
 * parsed column, the adapter sends no filter and reads every row, which that
 * law rejects; it runs here once the adapter lowers such filters instead.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { createSupabaseE2E } from './supabase-e2e-config'

let e2e: Awaited<ReturnType<typeof createSupabaseE2E>>
const owned: Array<() => Promise<void>> = []
// Attempt every release, in reverse order, before reporting any failure.
const releaseOwned = async () => {
  const errors: Array<unknown> = []
  for (const cleanup of owned.splice(0).reverse()) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, `Supabase collection cleanup failed`)
}

beforeAll(async () => {
  e2e = await createSupabaseE2E(
    `packages/supabase-db-collection/e2e/collection-oracles.e2e.test.ts`,
  )
}, 120000)

afterAll(releaseOwned)

const getConfig = async () => {
  await releaseOwned()
  return e2e.getConfig((collection) => {
    owned.push(() => collection.cleanup())
  })
}

predicatesOracle(getConfig, {
  owns: [`src/db.ts#supabaseCollectionOptions`],
})
paginationOracle(getConfig, {
  owns: [`src/db.ts#supabaseCollectionOptions`],
})
joinsOracle(getConfig, { owns: [`src/db.ts#supabaseCollectionOptions`] })
liveUpdatesOracle(getConfig, {
  owns: [`src/db.ts#supabaseCollectionOptions`],
})
