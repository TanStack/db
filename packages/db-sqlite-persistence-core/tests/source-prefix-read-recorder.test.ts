import { expect, it } from 'vitest'
import { createSourcePrefixReadRecorder } from './source-prefix-read-recorder'
import type { SQLiteDriver } from '../src'

it(`measures payload bytes and batches across reordered and aliased projections`, async () => {
  const input: SQLiteDriver = {
    exec: async () => {},
    run: async () => {},
    query: async <T>(sql: string): Promise<ReadonlyArray<T>> =>
      (sql.includes(`AS payload`)
        ? [{ row_version: 3, payload: `text` }]
        : [
            { replay_json: `é` },
            { replay_json: null },
          ]) as unknown as ReadonlyArray<T>,
    transaction: (task) => task(input),
    transactionWithDriver: (task) => task(input),
  }
  const reads = createSourcePrefixReadRecorder(input)
  await reads.driver.query(`SELECT replay_json FROM applied_tx`)
  reads.start()
  await reads.driver.transaction((scoped) =>
    scoped.query(`SELECT replay_json FROM applied_tx`).then(() => undefined),
  )
  await reads.driver.transactionWithDriver!((scoped) =>
    scoped
      .query(`SELECT row_version, replay_json AS payload FROM applied_tx`)
      .then(() => undefined),
  )
  const measured = reads.stop()
  await reads.driver.query(`SELECT replay_json FROM applied_tx`)
  expect(measured).toEqual({
    fetchedPayloads: 3,
    fetchedBytes: 6,
    queryBatches: [
      { rows: 2, bytes: 2 },
      { rows: 1, bytes: 4 },
    ],
  })
})
