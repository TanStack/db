// @vitest-environment node
/**
 * This oracle owns, for eager Electric tabs over Chromium OPFS with real
 * PostgreSQL, the promise that incompatible durable source progress rebuilds
 * the source baseline, checked on the reopened tabs, SQLite, the first SDK
 * request and status against rows read in PostgreSQL. It owns
 * `src/browser-persistence.ts`, `src/browser-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * reopen with incompatible durable source progress // → rebuilds a fresh source baseline
 * an interrupted replacement                       // → keeps the cached rows and reset marker until a complete source result applies
 * a later caller-supplied position                 // → cannot supersede that recovery
 * ```
 *
 * An eager Electric Collection with incompatible durable source progress
 * rebuilds the source baseline. An interrupted replacement preserves the
 * cached rows and reset marker until a complete source result applies. An
 * explicit caller position cannot supersede that recovery.
 *
 * The thirty histories and their observations are shared with Playwright.
 * The comparison uses rows read directly from PostgreSQL. It also compares
 * the cached baseline, first SDK request, and status before replacement.
 */
import { resolve } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../../db/tests/oracle-assertion-adapter'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import {
  runElectricSourcePrefix,
  sourcePrefixCellName,
  sourcePrefixCells,
  sourcePrefixCuts,
} from './electric-source-prefix-driver'

const entry = `/e2e/electric-source-prefix.opfs.html`
let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `${entry}?receiver`,
    ready: `electricSourcePrefixReceiverReady`,
    root: resolve(import.meta.dirname, `..`),
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

const law = `Electric source-prefix recovery`
const reachLaw = `source-prefix receiving reach`

type Plan = { history: (typeof sourcePrefixCells)[number] }

// The calibration's wrong observation rewrites only the final reopened tab's
// first request; a later fallback cannot repair that first cut.
const receive = (
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
  wrongFinalFirstRequest = false,
) =>
  recordAssertionJudgment(law, plan, observe, async () => {
    if (!browser) throw new Error(`Electric receiving browser did not start`)
    const { cuts, cleanupErrors, browserErrors } =
      await browser.captureFreshHistory((page) =>
        runElectricSourcePrefix(
          page.context(),
          new URL(entry, page.url()).href,
          wrongFinalFirstRequest
            ? { ...plan.history, wrongFinalFirstRequest }
            : plan.history,
          async (checkpoint, compare) => {
            try {
              await compare()
            } catch (error) {
              if (error instanceof Error && `matcherResult` in error)
                rejectAt(checkpoint, error)
              throw error
            }
          },
        ),
      )
    if (cleanupErrors.length || browserErrors.length)
      throw new Error([...cleanupErrors, ...browserErrors].join(`\n`))
    for (const cut of cuts) observe(cut, true)
  })

oracleProperty({
  id: `browser.electric-source-prefix.postgres-opfs`,
  law: {
    statement: `The reopened eager tabs and SQLite agree with a complete source result. Incompatible durable progress requires a fresh baseline, even when the caller supplies a later position or the previous replacement was interrupted.`,
    authority: `Electric collection cleanup and resume safety and the issue-2281 source-progress recovery decision.`,
    limits: `Thirty existing legal startup histories on real PostgreSQL, Electric HTTP, and Chromium OPFS. One shape, two membership directions, empty or disjoint peer advancement, and current or missing provenance.`,
  },
  owns: [
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  histories: {
    enumerated: sourcePrefixCells,
    states: [...new Set(sourcePrefixCells.flatMap(sourcePrefixCuts))],
  },
  label: sourcePrefixCellName,
  resolve: (history) => ({ history }),
  // The shared judgment compares a fresh source query with public and durable
  // rows after reopen. Browser startup and provider errors retain their cause.
  model: recordedAssertionJudgment,
  driver: (plan, observe) => receive(plan, observe),
  reached: ({ history }, trace) =>
    sourcePrefixCuts(history).filter((cut) =>
      trace.some(
        ({ checkpoint, value }) => checkpoint === cut && value === true,
      ),
    ),
  check: ({ history }, trace, judgment) => {
    if (judgment.kind !== `pass`) return judgment
    const missing = sourcePrefixCuts(history).find(
      (cut) =>
        !trace.some(
          ({ checkpoint, value }) => checkpoint === cut && value === true,
        ),
    )
    return missing
      ? violation(missing, `missing real startup observation`, reachLaw)
      : judgment
  },
  // An interrupted replacement with a caller position must begin its final
  // recovery from a fresh baseline, even when the final source head recovers.
  calibrations: ([`now`, `resume`] as const).map((callerCursor) => ({
    name: `a wrong first interrupted ${callerCursor} request even when the final source head recovers`,
    law,
    history: {
      enumerated: sourcePrefixCells.findIndex(
        (cell) =>
          cell.interrupted === true &&
          cell.present &&
          cell.callerCursor === callerCursor,
      ),
    },
    driver: (
      plan: Plan,
      observe: (checkpoint: string, value: unknown) => void,
    ) => receive(plan, observe, true),
  })),
  timeout: 180_000,
})
