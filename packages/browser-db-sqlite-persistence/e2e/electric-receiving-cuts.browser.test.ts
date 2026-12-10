// @vitest-environment node
/** Bound wrong-subject controls for the real receiving driver's comparisons.
 * The regular receiving properties supply the unchanged-subject controls and
 * shared judgments. These ordinary tests expose former false greens before
 * the observation-cut repairs; they do not define alternative product results.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import { runElectricCoveredDeletion } from './electric-peer-deletion-driver'
import { runInterleavedElectricPublication } from './electric-interleaved-delivery-driver'
import {
  runElectricSourcePrefix,
  sourcePrefixCells,
} from './electric-source-prefix-driver'

function calibrationComparison<T>(_checkpoint: string, judge: () => T): T {
  const failed = (error: unknown): never => {
    if (error instanceof Error && `matcherResult` in error)
      throw new Error(`calibrated receiving comparison rejected`, {
        cause: error,
      })
    throw error
  }
  try {
    const result = judge()
    return result && typeof result === `object` && `then` in result
      ? (Promise.resolve(result).catch(failed) as T)
      : result
  } catch (error) {
    return failed(error)
  }
}

const entry = `/packages/browser-db-sqlite-persistence/e2e/electric-source-prefix.opfs.html`
let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `${entry}?receiver`,
    ready: `electricSourcePrefixReceiverReady`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

it(`rejects an ordinary lagging update omitted behind a matching peer write`, async () => {
  const host = browser!
  await expect(
    host.captureFreshHistory(async (page) => {
      await runElectricCoveredDeletion(
        page.context(),
        new URL(entry, page.url()).href,
        {
          schedule: `peer deletion after an ordinary partial callback`,
          omitOrdinaryUpdate: true,
        },
        calibrationComparison,
      )
      return { cleanupErrors: [] }
    }),
  ).rejects.toHaveProperty(
    `message`,
    `calibrated receiving comparison rejected`,
  )
}, 180_000)

it.each([`coalesced stale`, `held initial snapshot`] as const)(
  `rejects a %s lagging recovery that never applies despite a healthy survivor`,
  async (schedule) => {
    const host = browser!
    await expect(
      host.captureFreshHistory(async (page) => {
        await runInterleavedElectricPublication(
          page.context(),
          new URL(entry, page.url()).href,
          new URL(`/electric/v1/shape`, page.url()).href,
          { schedule, missingLaggingRecovery: true },
          calibrationComparison,
        )
        return { cleanupErrors: [] }
      }),
    ).rejects.toHaveProperty(
      `message`,
      `calibrated receiving comparison rejected`,
    )
  },
  180_000,
)

it.each([`now`, `resume`] as const)(
  `rejects a wrong first interrupted %s request even when the final source head recovers`,
  async (callerCursor) => {
    const cell = sourcePrefixCells.find(
      (candidate) =>
        candidate.interrupted &&
        candidate.present &&
        candidate.callerCursor === callerCursor,
    )!
    const host = browser!
    await expect(
      host.captureFreshHistory(async (page) => {
        await runElectricSourcePrefix(
          page.context(),
          new URL(entry, page.url()).href,
          {
            ...cell,
            wrongFinalFirstRequest: true,
          },
          calibrationComparison,
        )
        return { cleanupErrors: [] }
      }),
    ).rejects.toHaveProperty(
      `message`,
      `calibrated receiving comparison rejected`,
    )
  },
  180_000,
)
