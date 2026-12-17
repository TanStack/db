/**
 * The receiving witness of `liveUpdatesOracle` for runtimes where
 * `oracleProperty` cannot load: the Capacitor and Tauri WebView apps bundle
 * the persisted-collection conformance contract, and the framework's main
 * entry is Node-only. It runs the oracle's fixed history through the same
 * driver, model, and judgment, as a plain test on a reproducible route. Its
 * name is a name in persisted-conformance-manifest.ts.
 */
import { describe, expect, it } from 'vitest'
// The browser-safe route entry.
import { oracleRoute } from '@tanstack/oracles/route'
import {
  encodeUser,
  observeLiveUpdates,
} from '../../../db/src/collection-oracles/live-updates-driver'
import {
  judgeLiveUpdates,
  liveObservations,
  liveUpdateRegressions,
} from '../../../db/src/collection-oracles/live-updates-model-oracle'
import { sameValue } from '../../../db/src/collection-oracles/pagination-model-oracle'
import type { E2ETestConfig } from '../types'

export function createLiveUpdatesTestSuite(
  getConfig: () => Promise<E2ETestConfig>,
) {
  describe(`Live Updates Suite`, () => {
    for (const group of new Set(liveUpdateRegressions.map((r) => r.group)))
      describe(group, () => {
        for (const { name, history } of liveUpdateRegressions.filter(
          (r) => r.group === group,
        ))
          it(name, { timeout: 60_000 }, async () => {
            oracleRoute(`fixed history`)
            const observed = new Map<string, unknown>()
            await observeLiveUpdates(getConfig, history, (point, value) =>
              observed.set(point, value),
            )
            expect(observed.get(`error`)).toBeUndefined()
            expect(observed.get(`cleanup error`)).toBeUndefined()
            const observations = liveObservations((point) =>
              observed.get(point),
            )
            expect(observations).toBeDefined()
            expect(
              judgeLiveUpdates(history, observations!, encodeUser, sameValue),
            ).toBeUndefined()
          })
      })
  })
}
