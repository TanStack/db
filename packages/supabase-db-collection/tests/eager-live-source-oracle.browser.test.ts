/**
 * This oracle owns the Supabase adapter's shared eager promises in actual
 * Chromium: eager live-source delivery, eager reload, initial-gate failure
 * and initial-receipt cleanup, each checked on the Collection at its shared
 * checkpoints. It owns `src/db.ts#supabaseCollectionOptions` and
 * `src/realtime.ts#syncTableSubscription`.
 *
 * ```ts
 * collection.preload() // → fulfills when the first PostgREST read applies; the rows equal it
 *                      // → rejects, when the initial gate fails terminally
 * collection.reload()  // → the previous rows until a complete result arrives, then exactly that result
 * collection.cleanup() // → removes the Realtime channel, at most once
 *                      // → an empty cleaned-up snapshot and no detached error, when the initial receipt is held or applied
 * ```
 *
 * The same shared eager model checks the Supabase boundary inside Chromium.
 * The shared modules state the full laws:
 * `../../db-adapter-conformance/src/eager-live-source-oracle.ts`,
 * `../../db-adapter-conformance/tests/eager-reload-oracle-suite.ts` and
 * `../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite.ts`.
 * This receiver runs each production path in a Chromium page
 * (`eager-receiving.browser.html`) and reports Chromium's own detached errors
 * as violations.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import {
  eagerLiveSourceHistories,
  eagerLiveSourceLaw,
  eagerLiveSourceRequiredStates,
} from '../../db-adapter-conformance/tests/eager-live-source-property-oracle'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../../browser-db-sqlite-persistence/tests/adapter-chromium-host'
import {
  registerEagerGateFailureConformance,
  registerEagerReloadConformance,
} from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import {
  supabaseGateAdapter,
  supabaseReloadAdapter,
} from './eager-reload-receiving-driver'
import { supabaseEagerDriver } from './eager-receiving-driver'
import type {
  runSupabaseEager,
  runSupabaseGate,
  runSupabaseInitialReceipt,
  runSupabaseReload,
} from './eager-receiving.browser'

let host: Awaited<ReturnType<typeof startAdapterChromium>>
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/supabase-db-collection/tests/eager-receiving.browser.html`,
    ready: `runSupabaseEager`,
    plugins: [
      {
        name: `supabase-version`,
        config: () => ({
          define: {
            __SUPABASE_DB_COLLECTION_VERSION__: JSON.stringify(`test`),
          },
        }),
      },
    ],
  })
}, 120_000)
afterAll(async () => host.close())

const property = `adapter-conformance.eager-live-source.supabase`

oracleProperty({
  id: `${property}.chromium`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#syncTableSubscription`,
  ],
  law: eagerLiveSourceLaw,
  histories: {
    ...eagerLiveSourceHistories(supabaseEagerDriver),
    runs: 100,
    fixedSeeds: [2118],
  },
  model: eagerLiveSourceRequiredStates,
  driver: async (history, observe) => {
    const result = await captureBrowserHistory(host, () =>
      host.page.evaluate(
        (h) =>
          (
            window as unknown as { runSupabaseEager: typeof runSupabaseEager }
          ).runSupabaseEager(h),
        history,
      ),
    )
    for (const state of result.reached) observe(`reach`, state)
    if (result.violation) observe(`violation`, result.violation)
    if (result.browserErrors.length) observe(`detached`, result.browserErrors)
  },
  check: (_history, trace, required) => {
    for (const { checkpoint, value } of trace) {
      if (checkpoint === `violation`) {
        const found = value as { step: number; law: string; message: string }
        return violation(`step ${found.step}`, found.message, found.law)
      }
      if (checkpoint === `detached`)
        return violation(checkpoint, JSON.stringify(value), `HEALTH-5`)
    }
    const reached = new Set(trace.map(({ value }) => value))
    const missing = required.filter((state) => !reached.has(state))
    return missing.length === 0
      ? pass
      : violation(`reach`, `missing ${missing.join(`, `)}`, `constructed reach`)
  },
  timeout: 120_000,
})

registerEagerReloadConformance(
  `adapter.supabase.eager-reload.chromium`,
  supabaseReloadAdapter,
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    replacement: `snapshot-and-sweep`,
    receive: async (history, id, mutant) => {
      const raw = await captureBrowserHistory(host, () =>
        host.page.evaluate(
          ({ h, key, mutate }) =>
            (
              window as unknown as {
                runSupabaseReload: typeof runSupabaseReload
              }
            ).runSupabaseReload(h, key, mutate),
          { h: history, key: id, mutate: mutant },
        ),
      )
      return { ...raw, receivingErrors: raw.browserErrors }
    },
  },
)

registerEagerGateFailureConformance(
  `adapter.supabase.eager-gate.chromium`,
  supabaseGateAdapter,
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    entries: [`fresh`, `reload`],
    receive: async (history, id) => {
      const raw = await captureBrowserHistory(host, () =>
        host.page.evaluate(
          ({ h, key }) =>
            (
              window as unknown as { runSupabaseGate: typeof runSupabaseGate }
            ).runSupabaseGate(h, key),
          { h: history, key: id },
        ),
      )
      return { ...raw, receivingErrors: raw.browserErrors }
    },
  },
)

registerInitialReceiptConformance(
  `adapter.supabase.initial-receipt.chromium`,
  async (history) => {
    const result = await captureBrowserHistory(host, () =>
      host.page.evaluate(
        (input) =>
          (
            window as unknown as {
              runSupabaseInitialReceipt: typeof runSupabaseInitialReceipt
            }
          ).runSupabaseInitialReceipt(input),
        history,
      ),
    )
    return {
      ...result,
      detachedErrors: [
        ...new Set([...result.detachedErrors, ...result.browserErrors]),
      ],
    }
  },
  {
    owns: [`src/db.ts#supabaseCollectionOptions`],
    limits: `Chromium, controlled PostgREST transport and initial applied receipt; no durable-storage claim.`,
  },
)
