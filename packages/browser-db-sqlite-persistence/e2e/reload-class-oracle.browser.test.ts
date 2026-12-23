// @vitest-environment node
/**
 * This receiver owns the reload promise in real Chromium, checked on the SQL
 * and row comparison the page returns after each fixed history settles. It
 * owns `src/browser-coordinator.ts`, `src/browser-persistence.ts` and
 * `../db-sqlite-persistence-core/src/persisted.ts`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ persistence })).preload() // → issues no setup statement, when an earlier session completed setup
 *                                                                         // → ends with every setup fact present, when setup was partial
 *                                                                         // → keeps the lawful stored rows, within the shared setup, snapshot, registry and election budgets
 * ```
 *
 * The fixed reload laws observe real Chromium Web Locks, worker SQL and OPFS.
 * `db-sqlite-persistence-core/tests/reload-class-oracle.ts` states the full
 * law, its authority, model and limits. This receiver runs that module's
 * existing fixed histories through `reload-class-oracle.opfs.html`; the page
 * judges the complete SQL and row observation before it returns its verdict.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  expectedReload,
  fixedReloadHistories,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined

beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/reload-class-oracle.opfs.html`,
    ready: `runReloadClassHistory`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

oracleProperty({
  id: `sqlite-reload.class.chromium-opfs`,
  law: {
    statement: `A reload repairs missing setup and preserves lawful rows within the shared model's setup, snapshot, registry, and election budgets.`,
    authority: `The shared reload-class contract in db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `The existing fixed reload histories in real Chromium. The page judges the complete SQL and row observation before returning its verdict.`,
  },
  owns: [
    `src/browser-coordinator.ts`,
    `src/browser-persistence.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  histories: fixedReloadHistories.map(([name, history]) => ({ name, history })),
  label: ({ name }) => name,
  resolve: ({ history }) => history,
  model: (history) => expectedReload(history),
  driver: async (history, observe) => {
    const host = browser
    if (!host) throw new Error(`Chromium reload receiving host did not start`)
    const result = await host.captureFreshHistory(async (page) => ({
      cleanupErrors: [],
      violations: await page.evaluate(
        (input) => window.runReloadClassHistory!(input),
        history,
      ),
    }))
    observe(`reload comparison`, result)
  },
  check: (_, trace) =>
    differs(
      `reload comparison`,
      `real OPFS reload preserves rows and respects the work budget`,
      trace.find(({ checkpoint }) => checkpoint === `reload comparison`)?.value,
      { violations: [], browserErrors: [], cleanupErrors: [] },
    ) ?? pass,
  timeout: 120_000,
})
