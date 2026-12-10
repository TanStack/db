// Checker calibration for ordered-source-loader-state-oracle.test.ts. It runs
// no production: a retirement start observed before the invalidation, or
// after public replacement, must fail the shared retirement-progress
// comparison. The law and the production comparisons are in that oracle file;
// the comparison is in ordered-source-loader-state-model-oracle.ts.
import { describe, expect, it } from 'vitest'
import {
  checkRetirementProgress,
  prefixHasLaterAppliedCoverage,
} from './ordered-source-loader-state-model-oracle.js'

describe(`Ordered source request authority`, () => {
  // Positive checker controls complement the generated oracles' wrong-release
  // rejections. Counts are generated locally; these units run no production
  // and establish no additional native or product-history coverage.
  const coveredPrefixCounts = Array.from({ length: 8 }, (_, index) => index + 1)
  it.each(coveredPrefixCounts)(
    `accepts an applied later larger prefix covering %i rows`,
    (count) => {
      const prefix = {
        index: 0,
        prefixLimit: count,
        fullSource: false,
        applied: true,
        fulfilled: true,
      }
      const covering = {
        index: 1,
        prefixLimit: count + 1,
        fullSource: false,
        applied: true,
        fulfilled: true,
      }
      expect(prefixHasLaterAppliedCoverage(prefix, [covering])).toBe(true)
    },
  )
  it.each(coveredPrefixCounts)(
    `accepts an applied later full source covering %i prefix rows`,
    (count) => {
      const prefix = {
        index: 0,
        prefixLimit: count,
        fullSource: false,
        applied: true,
        fulfilled: true,
      }
      const covering = {
        index: 1,
        prefixLimit: undefined,
        fullSource: true,
        applied: true,
        fulfilled: true,
      }
      expect(prefixHasLaterAppliedCoverage(prefix, [covering])).toBe(true)
    },
  )

  // The same relation judges a start before the invalidation, or at or
  // after the replacement publication, in both receivers and the ledger.
  it.each([
    { position: `before invalidation`, startedAt: 1 },
    { position: `at invalidation`, startedAt: 2 },
    { position: `at publication`, startedAt: 4 },
    { position: `after publication`, startedAt: 5 },
  ])(`rejects a retirement start observed $position`, ({ startedAt }) => {
    expect(() => checkRetirementProgress(2, [startedAt], 4)).toThrow(
      `retirement invalidation`,
    )
  })
})
