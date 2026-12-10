import { describe, expect, it } from 'vitest'
import {
  check,
  driver,
  model,
} from './live-query-dependency-publication-oracle.js'
import type { History } from './live-query-dependency-publication-oracle.js'
import type { Observation } from '../oracle-property.js'

// Open defect, recorded in docs/contributing/oracle-coverage.md under
// "Live-query dependency publication", and in
// https://github.com/TanStack/db/issues/2530: in a left or full join, one
// transaction that sets a key on one source and deletes the same key's row
// on the other publishes the joined row with the value from before the
// transaction. The oracle's grammar leaves this pair out. These witnesses run
// it through the oracle's own driver, model and check, and fail only on that
// defect's verdict, so `it.fails` turns red when the defect is fixed or when
// the history fails in another way.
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

// The failure that #2530 owes: the joined rows differ at the transaction
// that holds the pair. Any other result, a pass included, lets the body
// return, so `it.fails` reports it and someone looks.
const staleJoinSignature = {
  kind: `violation`,
  checkpoint: `transaction 1`,
  difference: `the joined rows`,
} as const

describe(`live-query dependency publication known defects`, () => {
  for (const { name, history } of staleJoinHistories)
    it.fails(`a full join publishes the rows after ${name}`, async () => {
      const trace: Array<Observation> = []
      try {
        await driver(history, (checkpoint, value) =>
          trace.push({ checkpoint, value }),
        )
      } catch {
        return
      }
      expect(check(history, trace, model(history))).not.toMatchObject(
        staleJoinSignature,
      )
    })
})
