import { oracleProperty } from '../../db/tests/oracle-property'
import {
  checkOrderedMutationTrace,
  driveOptimisticOrderedRefetch,
  modelOrderedMutation,
  orderedMutationHistories,
} from './optimistic-ordered-refetch-run-oracle'

// All 24 original histories remain finite inputs to the same production path.
// Each cut formerly counted by local reach is now a required native observation.
oracleProperty({
  id: `query.ordered-mutation-outcome`,
  law: {
    statement: `Optimistic ordered CRUD keeps its immediate publication while persistence is held, then follows the authoritative backend window and handler outcome.`,
    authority: `queryCollectionOptions mutation and ordered-refetch contracts; oracle-coverage.md, Query DB ordered refetch`,
    limits: `Finite QueryClient histories with a bounded inbox window, the handler-refetch path, and an optional report for an earlier applied archive answer. The Node and Chromium receivers share the comparison. HTTP and framework hosts remain outside this witness.`,
  },
  owns: [`src/query.ts#queryCollectionOptions`],
  histories: orderedMutationHistories,
  model: modelOrderedMutation,
  driver: driveOptimisticOrderedRefetch,
  check: checkOrderedMutationTrace,
})
