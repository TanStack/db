// Both the distribution runner and property-mangling scan use these paths,
// relative to packages/db/tests, so adding a receiver cannot omit its names.
export const distTestFiles = [
  `query/compiler/cold-public-ir-oracle.test.ts`,
  `query/ordered-source-loader-state-oracle.test.ts`,
  `query/ordered-source-loader-state.test.ts`,
  `live-query-observer.test.ts`,
  `query/includes-publication-oracle.test.ts`,
  `query/bucket-facade-adapter.test.ts`,
  `collection-subscription.test.ts`,
  `source-health-covered-demand-oracle.test.ts`,
]
