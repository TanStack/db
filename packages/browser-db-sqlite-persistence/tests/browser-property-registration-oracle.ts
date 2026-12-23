/**
 * This module owns no product law: it registers the Browser coordinator
 * owners' existing generated campaigns through `oracleProperty`. Each
 * registration takes the `owns` list its caller passes, unchanged.
 *
 * ```ts
 * registerBrowserProperty(arbitrary, { id, owns, runs, fixedSeed }, statement, judge) // → one oracleProperty with that id, owns list, run budget and seed
 * registerBrowserProperty(arbitrary, { id, owns, runs, fixedSeed, examples }, statement, judge) // → also replays the examples under the `retained` cell id
 * ```
 *
 * The caller's judge keeps its independent model and comparisons at its
 * original checkpoints; the law statement, authority and limits stay the
 * caller's. This module adds no coverage. It also keeps the former
 * package-specific replay spellings working through `browserReplayAlias`.
 */
import fc from 'fast-check'
import { afterEach, beforeEach, describe } from 'vitest'
import {
  configureDbOracles,
  isGeneratedOracleCampaign,
  oracleCellId,
  oracleProperty,
} from '../../db/tests/oracle-config'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import type { GeneratedHistories } from '../../db/tests/oracle-config'

type BrowserCampaign<THistory> = {
  id: string
  // The caller's owns list, forwarded unchanged to oracleProperty.
  owns: ReadonlyArray<string>
  runs: number
  fixedSeed: number
  examples?: ReadonlyArray<THistory>
  beforeCampaign?: () => void
  afterCampaign?: () => void
  failedCampaign?: () => void
}

// The caller's complete existing helper retains its independent model and
// comparisons at the original checkpoints. This is registration transport;
// it adds no product law or coverage claim.
export function registerBrowserProperty<THistory>(
  arbitrary: fc.Arbitrary<THistory>,
  campaign: BrowserCampaign<THistory>,
  statement: string,
  judge: (history: THistory) => void | Promise<void>,
  timeout?: number,
): void {
  const sources: Array<{
    id: string
    histories: GeneratedHistories<THistory> | ReadonlyArray<THistory>
  }> = [
    {
      id: campaign.id,
      histories: {
        arbitrary,
        runs: campaign.runs,
        fixedSeeds: [campaign.fixedSeed],
      },
    },
  ]
  // Historical examples need not belong to the bounded random arbitrary.
  // Retain them as finite replays through the same independent helper. A
  // fixed history must be one the arbitrary can shrink back, so the examples
  // are an enumerated registration of their own. An oracleProperty id names
  // one law in its file, so that registration's id is the `retained` cell id.
  if (campaign.examples?.length)
    sources.push({
      id: oracleCellId(campaign.id, `retained`),
      histories: campaign.examples,
    })
  describe(statement, () => {
    let failed = false
    beforeEach(() => {
      failed = false
      campaign.beforeCampaign?.()
    })
    afterEach(({ task }) => {
      if (!isGeneratedOracleCampaign(task.name)) return
      if (failed) campaign.failedCampaign?.()
      else campaign.afterCampaign?.()
    })
    for (const { id, histories } of sources)
      oracleProperty({
        id,
        owns: campaign.owns,
        law: {
          statement,
          authority: `The calling owner's existing RFC #1659 and persistence contract citations.`,
          limits: `The calling owner's unchanged histories, paths, checkpoints and stated limits; this registration migration adds no coverage.`,
        },
        histories,
        label: (history) =>
          `retained history ${campaign.examples!.indexOf(history) + 1}`,
        resolve: (history) => ({ history }),
        model: recordedAssertionJudgment,
        driver: async (plan, observe) => {
          try {
            await recordAssertionJudgment(statement, plan, observe, () =>
              judge(plan.history),
            )
          } catch (error) {
            // A documented known-limit rejection remains a fast-check
            // discard. It does not make a successfully completed campaign
            // skip its original aggregate reach requirement.
            if (!(error instanceof fc.PreconditionFailure)) failed = true
            throw error
          }
        },
        check: (plan, trace, judgment) => {
          if (judgment.kind === `violation`) failed = true
          return forwardAssertionJudgment(plan, trace, judgment)
        },
        timeout,
      })
  })
}

// Preserve the former package-specific replay spellings. Validation stays in
// their existing readers. Conflicting canonical coordinates cannot silently
// select another campaign.
export function browserReplayAlias(
  replay: { property: string; seed: number; path: string } | undefined,
): void {
  if (!replay) return
  for (const [key, value] of [
    [`TANSTACK_DB_ORACLE_PROPERTY`, replay.property],
    [`TANSTACK_DB_ORACLE_SEED`, String(replay.seed)],
    [`TANSTACK_DB_ORACLE_PATH`, replay.path],
    // This wrapper registers no constructed histories, so old generated paths
    // keep their indices in the generated unit.
    [`TANSTACK_DB_ORACLE_UNIT`, `random seed: generated`],
  ]) {
    const existing = process.env[key!]
    if (existing !== undefined && existing !== value)
      throw new Error(
        `Conflicting legacy and canonical oracle replay coordinate: ${key}`,
      )
    process.env[key!] = value
  }
  configureDbOracles()
}
