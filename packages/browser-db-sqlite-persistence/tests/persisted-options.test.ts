import { describe } from 'vitest'
// Browser re-export and Query Collection receiving paths use the core law.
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
