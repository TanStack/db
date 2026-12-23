/**
 * This module registers the generated includes campaigns of the includes
 * oracle owners as `oracleProperty` calls. It owns no production code: each
 * call forwards the calling owner's `owns` list, law statement and judge, and
 * the judge keeps that owner's independent recomputation and comparison at its
 * public checkpoints.
 *
 * ```ts
 * registerIncludesProperty(arbitraries, { property, runs, fixedSeed, owns }, statement, judge) // → one oracleProperty with id property, law statement and owns, that fails when judge throws for a generated history
 *                                                                                              // → with examples, a second oracleProperty, the `retained` cell of property, that replays them through the same judge
 * ```
 *
 * The campaign runs the arbitraries' tuple for `runs` histories under its fixed
 * seed and a fresh one. `beforeCampaign` runs before each generated campaign,
 * and `afterCampaign` after it only when no history failed. Calibrations apply
 * to the generated campaign only. This registration adds no semantic coverage;
 * the laws, authorities and limits are the calling owner's.
 */
import fc from 'fast-check'
import { afterEach, beforeEach, describe } from 'vitest'
import {
  isGeneratedOracleCampaign,
  oracleCellId,
  oracleProperty,
} from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import type { Calibration, GeneratedHistories } from '../oracle-config.js'

export type IncludesCampaign<THistory extends ReadonlyArray<unknown>> = {
  property: string
  runs: number
  fixedSeed: number
  examples?: ReadonlyArray<THistory>
  /** The calling owner's production code, forwarded unchanged to oracleProperty. */
  owns: ReadonlyArray<string>
  /**
   * Wrong answers for the generated campaign, forwarded unchanged to its
   * oracleProperty. A mutant driver receives the same `{ history }` plan, and
   * its law is the registration's statement.
   */
  calibrations?: ReadonlyArray<Calibration<THistory, { history: THistory }>>
  beforeCampaign?: () => void
  afterCampaign?: () => void
}

// Each existing named helper retains its independent recomputations and
// comparisons at their original public checkpoints. This wrapper only adapts
// registration; the helper remains the semantic model and refinement check.
export function registerIncludesProperty<THistory extends Array<unknown>>(
  arbitraries: { [K in keyof THistory]: fc.Arbitrary<THistory[K]> },
  campaign: IncludesCampaign<THistory>,
  statement: string,
  judge: (...history: THistory) => unknown,
  timeout?: number,
): void {
  let campaignFailed = false
  const generated: GeneratedHistories<THistory> = {
    arbitrary: fc.tuple<THistory>(...arbitraries),
    runs: campaign.runs,
    fixedSeeds: [campaign.fixedSeed],
  }
  // Earlier campaigns supplied examples outside their bounded arbitrary.
  // Retain those exact inputs as finite replays of the same helper. The
  // generated source and its full run budget remain unchanged. A fixed
  // history must be one the arbitrary can shrink back, so the examples are an
  // enumerated registration of their own. An oracleProperty id names one law
  // in its file, so that registration's id is the `retained` cell id.
  const sources: Array<{
    id: string
    histories: GeneratedHistories<THistory> | ReadonlyArray<THistory>
  }> = [{ id: campaign.property, histories: generated }]
  if (campaign.examples?.length)
    sources.push({
      id: oracleCellId(campaign.property, `retained`),
      histories: campaign.examples,
    })
  describe(statement, () => {
    beforeEach(({ task }) => {
      if (!isGeneratedOracleCampaign(task.name)) return
      campaignFailed = false
      campaign.beforeCampaign?.()
    })
    afterEach(({ task }) => {
      if (isGeneratedOracleCampaign(task.name) && !campaignFailed)
        campaign.afterCampaign?.()
    })
    for (const { id, histories } of sources)
      oracleProperty({
        id,
        law: {
          statement,
          authority: `The existing independent includes judgments and the live-query materialization architecture cited by the calling owner.`,
          limits: `The calling owner's unchanged histories, production paths, comparison checkpoints, and stated limits. This registration migration adds no semantic coverage.`,
        },
        owns: campaign.owns,
        histories,
        calibrations:
          histories === generated ? campaign.calibrations : undefined,
        label: (history) =>
          `retained history ${campaign.examples!.indexOf(history) + 1}`,
        resolve: (history) => ({ history }),
        model: recordedAssertionJudgment,
        driver: async (plan, observe) => {
          try {
            await recordAssertionJudgment(
              statement,
              plan,
              observe,
              async () => {
                await judge(...plan.history)
              },
            )
          } catch (error) {
            campaignFailed = true
            throw error
          }
        },
        check: (plan, trace, judgment) => {
          if (judgment.kind === `violation`) campaignFailed = true
          return forwardAssertionJudgment(plan, trace, judgment)
        },
        timeout,
      })
  })
}
