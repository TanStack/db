import type { History } from './live-query-dependency-publication-oracle.js'
import type { Observation } from '../oracle-property.js'

// Original failure recorded in docs/contributing/oracle-coverage.md under
// "Live-query dependency publication", and in
// https://github.com/TanStack/db/issues/2530: in a left or full join, one
// transaction that sets a key on one source and deletes the same key's row
// on the other publishes the joined row with the value from before the
// transaction.
const staleJoinHistories: Array<{ name: string; history: History }> = [
  {
    name: `an update of A beside a delete of B's row`,
    history: {
      shape: `chain`,
      inner: `standalone`,
      joined: `standalone`,
      seed: [],
      transactions: [
        [
          { source: `A`, key: 2, value: 0 },
          { source: `B`, key: 2, value: 0 },
        ],
        [
          { source: `B`, key: 2, value: null },
          { source: `A`, key: 2, value: 1 },
        ],
      ],
    },
  },
  {
    name: `an update of B beside a delete of A's row`,
    history: {
      shape: `chain`,
      inner: `standalone`,
      joined: `standalone`,
      seed: [],
      transactions: [
        [
          { source: `A`, key: 2, value: 0 },
          { source: `B`, key: 2, value: 0 },
        ],
        [
          { source: `A`, key: 2, value: null },
          { source: `B`, key: 2, value: 1 },
        ],
      ],
    },
  },
]

export { staleJoinHistories }

export function retainStartingRows(trace: ReadonlyArray<Observation>) {
  const start = trace.find((entry) => entry.checkpoint === `start`)!.value
  return trace.map((entry) =>
    entry.checkpoint === `transaction 0` ? { ...entry, value: start } : entry,
  )
}
