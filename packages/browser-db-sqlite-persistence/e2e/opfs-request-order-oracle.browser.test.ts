// @vitest-environment node
/**
 * This oracle owns the promise that a real Chromium OPFS connection answers
 * admitted SQL in order through an access-handle handoff, checked on each
 * request's settlement and the reopened rows. It owns
 * `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase` and
 * `src/opfs-worker.ts#executeSqlInWorker`.
 *
 * ```ts
 * requests admitted before close // → settle in order, and close settles after them
 * a request after close          // → rejects
 * reopen                         // → recovers the answered writes
 * ```
 *
 * A real Chromium OPFS connection preserves request order through an access
 * handle handoff. The worker settles admitted SQL before close and rejects
 * later SQL. The shared model compares each settlement and the reopened rows.
 * The histories exercise one competing handle and one connection lifecycle.
 */
import { resolve } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import {
  findRequestOrderViolation,
  requestOrderExamples,
} from '../tests/opfs-request-order-oracle'
import type { OPFSRequestOrderResult } from './opfs-request-order.opfs'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/e2e/opfs-request-order.opfs.html`,
    ready: `opfsRequestOrderReady`,
    root: resolve(import.meta.dirname, `..`),
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
})
afterAll(async () => {
  await host?.close()
})

oracleProperty({
  id: `opfs.request-order-chromium`,
  law: {
    statement: `The SQLite worker answers admitted requests in order and close settles after them. The connection rejects later requests and reopen recovers the answered writes.`,
    authority: `The shared OPFS request-order contract in tests/opfs-request-order-oracle.ts.`,
    limits: `The shared enumerated histories in one Chromium context, with a real OPFS handle handoff and a reopened connection.`,
  },
  owns: [
    `src/opfs-database.ts#openBrowserWASQLiteOPFSDatabase`,
    `src/opfs-worker.ts#executeSqlInWorker`,
  ],
  histories: requestOrderExamples.map((history, index) => ({ history, index })),
  label: ({ index }) => String(index),
  resolve: (entry) => entry,
  model: ({ history }) => history,
  driver: async ({ index }, observe) => {
    const activeHost = host
    if (!activeHost)
      throw new Error(`The Chromium receiving host did not start`)
    await activeHost.page.waitForFunction(
      () => window.__tanstackOPFSRequestOrderOracle !== undefined,
      undefined,
      { timeout: 110_000 },
    )
    const result: OPFSRequestOrderResult = await activeHost.page.evaluate(
      () => window.__tanstackOPFSRequestOrderOracle!,
    )
    if (activeHost.errors.length > 0)
      throw new Error(`Chromium page errors: ${activeHost.errors.join(`, `)}`)
    if (result.status !== `complete`) throw new Error(result.primaryFailure)
    if (result.results.length !== requestOrderExamples.length)
      throw new Error(`Chromium did not execute every request-order history`)
    observe(`settlements and reopened rows`, result.results[index])
  },
  check: (_plan, observations, history) => {
    const [sample] = observations
    const result = sample?.value as
      | Extract<
          OPFSRequestOrderResult,
          { status: `complete` }
        >[`results`][number]
      | undefined
    if (!result || JSON.stringify(result.history) !== JSON.stringify(history))
      return violation(
        `receiving history`,
        `the authored history was not observed`,
      )
    const failure = findRequestOrderViolation(history, result.observation)
    return failure ? violation(`settlements and reopened rows`, failure) : pass
  },
  timeout: 120_000,
})
