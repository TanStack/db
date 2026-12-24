/** Query-return work only: these measurements impose no numeric product law. */
import type { SQLiteDriver } from '../src'

export function createSourcePrefixReadRecorder(driver: SQLiteDriver) {
  let counting = false
  let batches: Array<{ rows: number; bytes: number }> = []
  const encoder = new TextEncoder()
  const instrument = (input: SQLiteDriver): SQLiteDriver => ({
    ...input,
    exec: (sql) => input.exec(sql),
    run: (sql, params) => input.run(sql, params),
    query: async <T>(sql: string, params?: ReadonlyArray<unknown>) => {
      const result = await input.query<T>(sql, params)
      // Recognize the payload independently of its projection order. The
      // explicit-AS alias form is also supported. Counting starts only for
      // the named proof call, so setup and the identity control stay separate.
      const payload =
        /\breplay_json\b(?:\s+AS\s+["`]?([A-Za-z_]\w*)["`]?)?/i.exec(sql)
      if (counting && payload && /\bFROM\s+["`]?applied_tx\b/i.test(sql)) {
        const field = payload[1] ?? `replay_json`
        let bytes = 0
        for (const row of result) {
          if (row === null || typeof row !== `object` || !(field in row))
            throw new Error(`The journal work recorder cannot find ${field}`)
          const value: unknown = Reflect.get(row, field)
          if (value !== null && typeof value !== `string`)
            throw new Error(
              `The journal work recorder received a non-text payload`,
            )
          if (typeof value === `string`)
            bytes += encoder.encode(value).byteLength
        }
        batches.push({ rows: result.length, bytes })
      }
      return result
    },
    transaction: (task) =>
      input.transaction((scoped) => task(instrument(scoped))),
    ...(input.transactionWithDriver
      ? {
          transactionWithDriver: <T>(
            task: (scoped: SQLiteDriver) => Promise<T>,
          ) =>
            input.transactionWithDriver!((scoped) => task(instrument(scoped))),
        }
      : {}),
  })
  return {
    driver: instrument(driver),
    start: () => {
      batches = []
      counting = true
    },
    stop: () => {
      counting = false
      return {
        fetchedPayloads: batches.reduce((sum, batch) => sum + batch.rows, 0),
        fetchedBytes: batches.reduce((sum, batch) => sum + batch.bytes, 0),
        queryBatches: batches.map((batch) => ({ ...batch })),
      }
    },
  }
}
