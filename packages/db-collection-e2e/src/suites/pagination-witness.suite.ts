/**
 * The receiving witness of `paginationOracle` for runtimes where
 * `oracleProperty` cannot load: the Capacitor and Tauri WebView apps bundle
 * the persisted-collection conformance contract, and the framework's main
 * entry is Node-only. It runs the oracle's fixed histories through the same
 * driver, model, and window judgment, each as a plain test on a reproducible
 * route. Their names are the names in persisted-conformance-manifest.ts.
 */
import { describe, expect, it } from 'vitest'
// The browser-safe route entry.
import { oracleRoute } from '@tanstack/oracles/route'
import { observePaginationQueries } from '../../../db/src/collection-oracles/pagination-driver'
import {
  judgeWindows,
  paginationRegressions,
  windowCheckpoint,
} from '../../../db/src/collection-oracles/pagination-model-oracle'
import type { EncodedRow } from '../../../db/src/collection-oracles/predicates-model-oracle'
import type { E2ETestConfig } from '../types'

export function createPaginationTestSuite(
  getConfig: () => Promise<E2ETestConfig>,
) {
  describe(`Pagination Suite`, () => {
    for (const group of new Set(paginationRegressions.map((r) => r.group)))
      describe(group, () => {
        for (const { name, history } of paginationRegressions.filter(
          (r) => r.group === group,
        ))
          it(name, async () => {
            oracleRoute(`fixed history`)
            const observed = new Map<string, unknown>()
            await observePaginationQueries(getConfig, history, (point, value) =>
              observed.set(point, value),
            )
            expect(observed.get(`error`)).toBeUndefined()
            expect(observed.get(`cleanup error`)).toBeUndefined()
            const fixture = observed.get(`fixture`) as Array<EncodedRow>
            expect(
              judgeWindows(
                history,
                fixture,
                (step) =>
                  observed.get(windowCheckpoint(step)) as
                    Array<Array<[string, EncodedRow]>> | undefined,
              ),
            ).toBeUndefined()
          })
      })
  })
}
