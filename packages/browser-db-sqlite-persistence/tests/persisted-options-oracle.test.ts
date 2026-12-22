/**
 * This file registers the shared persistence-options oracles on the browser
 * entry, which re-exports `persistedCollectionOptions`: the public types it
 * gives a caller, judged by the compiler, and which caller utilities it admits,
 * judged at return or throw. It owns `src/index.ts`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...options, persistence }))                  // → the same row, schema input, key and utility types as createCollection(options)
 * createCollection(persistedCollectionOptions({ ...queryCollectionOptions(q), persistence })) // → the Query Collection's utility types, refetch included, as createCollection(queryCollectionOptions(q))
 * persistedCollectionOptions({ id, getKey, utils: { acceptMutations }, persistence })        // → throws InvalidPersistedCollectionConfigError before persistence resolves, for a local Collection
 * persistedCollectionOptions({ id, getKey, utils, sync, persistence })                       // → the caller's utilities preserved, when the Collection is synced or no name is reserved
 * ```
 *
 * `db-sqlite-persistence-core/tests/persisted-options-type-oracle.ts` states
 * the full laws, their authority, the history grammar, the model and the
 * comparison. This receiver compiles each generated consumer against the
 * browser package's `src/index.ts`, adds the Query Collection receiving path,
 * and calls the browser entry's `persistedCollectionOptions` for utility
 * admission.
 */
import { describe } from 'vitest'
import { persistedCollectionOptions } from '../src/index.js'
import {
  registerPersistedOptionsTypeOracle,
  registerPersistedUtilityAdmissionOracle,
} from '../../db-sqlite-persistence-core/tests/persisted-options-type-oracle.js'

describe(`persisted collection options keep caller contracts through the browser entry`, () => {
  registerPersistedOptionsTypeOracle(`browser`, { owns: [`src/index.ts`] })
  registerPersistedUtilityAdmissionOracle(
    `browser`,
    persistedCollectionOptions,
    {
      owns: [`src/index.ts`],
    },
  )
})
