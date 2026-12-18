/**
 * The receiving witness of `joinsOracle` for runtimes where `oracleProperty`
 * cannot load: the Capacitor and Tauri WebView apps bundle the
 * persisted-collection conformance contract, and the framework's main entry
 * is Node-only. It runs the oracle's fixed histories through the same
 * driver, model, and judgment, each as a plain test on a reproducible route.
 * Their names are the names in persisted-conformance-manifest.ts.
 */
import { describe, expect, it } from 'vitest'
// The browser-safe route entry.
import { oracleRoute } from '@tanstack/oracles/route'
import { observeJoinQuery } from '../../../db/src/collection-oracles/joins-driver'
import {
  expectedJoinedRows,
  joinRegressions,
  joinSources,
  judgeJoinedRows,
} from '../../../db/src/collection-oracles/joins-model-oracle'
import { sameValue } from '../../../db/src/collection-oracles/pagination-model-oracle'
import type {
  JoinSources,
  JoinedRow,
} from '../../../db/src/collection-oracles/joins-model-oracle'
import type { EncodedRow } from '../../../db/src/collection-oracles/predicates-model-oracle'
import type { E2ETestConfig } from '../types'

export function createJoinsTestSuite(getConfig: () => Promise<E2ETestConfig>) {
  describe(`Joins Suite`, () => {
    for (const group of new Set(joinRegressions.map((r) => r.group)))
      describe(group, () => {
        for (const { name, history } of joinRegressions.filter(
          (r) => r.group === group,
        ))
          it(name, { timeout: 60_000 }, async () => {
            oracleRoute(`fixed history`)
            const observed = new Map<string, unknown>()
            await observeJoinQuery(getConfig, history, (point, value) =>
              observed.set(point, value),
            )
            expect(observed.get(`error`)).toBeUndefined()
            expect(observed.get(`cleanup error`)).toBeUndefined()
            const fixture = observed.get(`fixture`) as JoinSources[`fixture`]
            const owned = observed.get(`owned`) as {
              users: Array<EncodedRow>
              posts: Array<EncodedRow>
            }
            const expected = expectedJoinedRows(
              history,
              joinSources(fixture, owned),
            )
            const rows = observed.get(`public rows`) as Array<
              [string, JoinedRow]
            >
            expect(
              judgeJoinedRows(history, expected, rows, sameValue),
            ).toBeUndefined()
          })
      })
  })
}
