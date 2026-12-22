/**
 * The receiving witness of `predicatesOracle` for runtimes where
 * `oracleProperty` cannot load: the Capacitor and Tauri WebView apps bundle
 * the persisted-collection conformance contract, and the framework's main
 * entry is Node-only. It runs the oracle's fixed histories through the same
 * driver, model, and row comparison, each as a plain test on a reproducible
 * route. Their names are the names in persisted-conformance-manifest.ts.
 */
import { describe, expect, it } from 'vitest'
// The browser-safe route entry.
import { oracleRoute } from '@tanstack/oracles/route'
import { observePredicateQuery } from '../../../db/src/collection-oracles/predicates-driver'
import {
  predicateComparison,
  predicateRegressions,
} from '../../../db/src/collection-oracles/predicates-model-oracle'
import type { EncodedRow } from '../../../db/src/collection-oracles/predicates-model-oracle'
import type { E2ETestConfig } from '../types'

export function createPredicatesTestSuite(
  getConfig: () => Promise<E2ETestConfig>,
) {
  describe(`Predicates Suite`, () => {
    for (const group of new Set(predicateRegressions.map((r) => r.group)))
      describe(group, () => {
        for (const { name, history } of predicateRegressions.filter(
          (r) => r.group === group,
        ))
          it(name, async () => {
            oracleRoute(`fixed history`)
            const observed = new Map<string, unknown>()
            await observePredicateQuery(getConfig, history, (point, value) =>
              observed.set(point, value),
            )
            expect(observed.get(`error`)).toBeUndefined()
            expect(observed.get(`cleanup error`)).toBeUndefined()
            const fixture = observed.get(`fixture`) as Array<EncodedRow>
            const rows = observed.get(`public rows`) as Array<
              [string, EncodedRow]
            >
            const { actual, expected } = predicateComparison(
              history,
              fixture,
              rows,
            )
            expect(actual).toStrictEqual(expected)
          })
      })
  })
}
