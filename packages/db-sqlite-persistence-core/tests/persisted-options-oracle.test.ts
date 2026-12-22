// @vitest-environment node
/**
 * This file registers the shared persistence-options oracles on the core
 * entry: the public types that `persistedCollectionOptions` gives a caller,
 * judged by the compiler, and which caller utilities it admits, judged at
 * return or throw. It owns `src/persisted.ts#persistedCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...options, persistence }))           // → the same row, schema input, key and utility types as createCollection(options)
 * persistedCollectionOptions({ id, getKey, utils: { acceptMutations }, persistence }) // → throws InvalidPersistedCollectionConfigError before persistence resolves, for a local Collection
 * persistedCollectionOptions({ id, getKey, utils, sync, persistence })                // → the caller's utilities preserved, when the Collection is synced or no name is reserved
 * ```
 *
 * `persisted-options-type-oracle.ts` states the full laws, their authority,
 * the history grammar, the model and the comparison. This receiver compiles
 * each generated consumer against this package's `src/index.ts`, and calls the
 * core entry's `persistedCollectionOptions` for utility admission. It does not
 * compile a Query Collection consumer; the browser receiver does.
 */
import { describe } from 'vitest'
import { persistedCollectionOptions } from '../src/index.js'
import {
  registerPersistedOptionsTypeOracle,
  registerPersistedUtilityAdmissionOracle,
} from './persisted-options-type-oracle.js'

describe(`persisted collection options keep caller contracts through the core entry`, () => {
  registerPersistedOptionsTypeOracle(`core`, {
    owns: [`src/persisted.ts#persistedCollectionOptions`],
  })
  registerPersistedUtilityAdmissionOracle(`core`, persistedCollectionOptions, {
    owns: [`src/persisted.ts#persistedCollectionOptions`],
  })
})
