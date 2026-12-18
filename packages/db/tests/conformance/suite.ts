/**
 * Shared live-query conformance suite.
 *
 * Think of each scenario as a short state-machine trace:
 *
 *     create sources -> mount -> publish or reconfigure -> flush -> observe
 *
 * Sources and handles form an ownership graph. `ScenarioSources` and
 * `ScenarioLifetime` release that graph even when an assertion fails, while
 * each framework driver chooses the native scheduling operation that defines
 * `flush`. The suite compares public observations, not framework internals.
 * This keeps the reference smaller than any adapter and makes disagreements
 * between adapters visible without copying their implementations.
 *
 * The lifecycle law distinguishes ownership by input, not by framework. A
 * live-query projection created by an adapter from a callback or config is
 * recomputable, so the adapter gives it a 1 ms retention window. Once unmount,
 * replacement, or disabling removes its last subscriber, that projection must
 * retire. A supplied collection, or a config with an explicit `gcTime`, remains
 * caller-owned and the adapter must preserve its retention policy. That law is
 * the binding retention oracle (binding-retention-oracle.ts). This suite
 * registers no oracle: each framework's conformance oracle file registers the
 * binding retention, result-shape and window-history oracles with its own
 * driver and `owns`.
 *
 * The scenario set came from the union of the five adapters' existing suites
 * plus framework-neutral gap closers. It covers value, order, cardinality,
 * lifecycle, reactivity, failure, and disposal as separate laws so a passing
 * final row assertion cannot hide a wrong intermediate state.
 *
 * Each scenario has a unique stable key. All current scenarios must pass;
 * future known bugs need exact failure signatures, not whole-test waivers.
 *
 * Coverage: indexing configuration, row snapshot isolation and public
 * field destinations, each through its own oracle module. Opt-in pooling
 * belongs to `pooling-oracle.ts`; status, readiness, enablement, failures and
 * the health tree to `status-oracle.ts`; the query input a binding compiles
 * (rows after a recompile, query identity, source-ID claims and compile
 * rejections) to `query-identity-oracle.ts`; the rows a binding shows after
 * each change (live writes, order, joins, groups, includes, findOne and
 * optimistic writes) to `binding-rows-oracle.ts`.
 */
import { describe, it } from 'vitest'
import { ScenarioLifetime } from './scenario-lifetime'
import { ScenarioSources } from './scenario-sources'
import { scenarioRegistry } from './registration'
import { registerIndexingConfigScenarios } from './indexing-config-oracle'
import { runRowSnapshotHistories } from './row-snapshot-oracle'
import { runPublicFieldHistories } from './public-field-oracle'
import type { LiveQueryDriver, LiveQueryHandle } from './contract'

export function runSuite(rawDriver: LiveQueryDriver) {
  const registry = scenarioRegistry(rawDriver.limits)

  // Track every handle mounted during the current scenario so it is always torn
  // down, even when a scenario throws before its own
  // `h.unmount()`. Wrapping the driver's `mount*` methods records handles
  // automatically, so scenario bodies need no `try/finally` of their own.
  let lifetime: ScenarioLifetime | null = null
  let sources: ScenarioSources | null = null
  const track = <H extends LiveQueryHandle>(handle: H): H => {
    const unmount = handle.unmount.bind(handle)
    if (lifetime) handle.unmount = lifetime.defer(unmount)
    return handle
  }
  const driver: LiveQueryDriver = {
    ...rawDriver,
    makeSource: (data, collectionId, options) =>
      sources!.track(rawDriver.makeSource(data, collectionId, options)),
    makeLaggingSource: <T extends { id: string }>() =>
      sources!.track(rawDriver.makeLaggingSource<T>()),
    makePrecreated: (build, options) =>
      sources!.track(rawDriver.makePrecreated(build, options)),
    mount: (build) => track(rawDriver.mount(build)),
    mountControllable: (build, initial, options) =>
      track(rawDriver.mountControllable(build, initial, options)),
    mountCollection: (collection) =>
      track(rawDriver.mountCollection(collection)),
    mountConfig: (build, options) =>
      track(rawDriver.mountConfig(build, options)),
    mountDisabled: () => track(rawDriver.mountDisabled()),
  }

  /** Register one unique law. */
  const scenario = (
    key: string,
    name: string,
    fn: () => Promise<void> | void,
    // A generated grammar runs many histories, each through the driver's cut.
    timeoutMs?: number,
  ) => {
    registry.register(key)
    const label = `[${key}] ${name}`
    const run = async () => {
      const resources = new ScenarioLifetime()
      const ownedSources = new ScenarioSources()
      lifetime = resources
      sources = ownedSources
      try {
        await resources.run(async () => {
          try {
            await fn()
          } finally {
            ownedSources.defer(resources)
          }
        })
      } finally {
        lifetime = null
        sources = null
      }
    }
    it(label, run, timeoutMs)
  }

  describe(`live-query conformance :: ${driver.name}`, () => {
    registerIndexingConfigScenarios(driver, scenario)
    for (const input of [`callback`, `config`, `collection`] as const)
      for (const writes of [`sync`, `optimistic`] as const)
        scenario(
          `row-snapshot-isolation-${input}-${writes}`,
          `materialization preserves borrowed rows and immutable mutation snapshots`,
          () => runRowSnapshotHistories(rawDriver, input, writes),
          30000,
        )
    for (const input of [`callback`, `config`] as const)
      scenario(
        `public-field-destination-${input}`,
        `nested source spreads preserve accepted inherited-name destinations`,
        () => runPublicFieldHistories(rawDriver, input),
        30000,
      )
  })
}
