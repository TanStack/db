// The existing cursor and WHERE owners judge ordered snapshots and indexed
// publication. Keep this selection shared by clean and source-mutant runs.
import base from './vite.config'

export default {
  ...base,
  test: {
    ...base.test,
    dir: `.`,
    include: [
      `tests/cursor-oracle.property.test.ts`,
      `tests/query/where-predicate-publication-oracle.property.test.ts`,
    ],
    coverage: { enabled: false },
    typecheck: { enabled: false },
  },
}
