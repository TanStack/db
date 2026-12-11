// The existing cursor and WHERE owners judge ordered snapshots, filtered
// scans and indexed publication. The comparison and index owners judge the
// comparators they sort with, and the indexed ordered read. Keep this
// selection shared by clean and source-mutant runs.
import base from './vite.config'

export default {
  ...base,
  test: {
    ...base.test,
    dir: `.`,
    include: [
      `tests/comparison-oracle.property.test.ts`,
      `tests/cursor-oracle.property.test.ts`,
      `tests/index-update-oracle.property.test.ts`,
      `tests/reverse-index-oracle.property.test.ts`,
      `tests/stored-row-scan-oracle.property.test.ts`,
      `tests/query/custom-index-order-selection-oracle.test.ts`,
      `tests/query/mixed-index-order-oracle.test.ts`,
      `tests/query/where-predicate-publication-oracle.property.test.ts`,
    ],
    coverage: { enabled: false },
    typecheck: { enabled: false },
  },
}
