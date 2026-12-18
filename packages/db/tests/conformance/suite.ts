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
 * Coverage: live insert/update/delete, orderBy, join, groupBy/aggregate,
 * nested aggregates, `.includes` subqueries, findOne cardinality,
 * optimistic mutation, and order-only moves. Opt-in pooling belongs to
 * `pooling-oracle.ts`; status, readiness, enablement, failures and the
 * health tree belong to `status-oracle.ts`; the query input a binding
 * compiles (rows after a recompile, query identity, source-ID claims and
 * compile rejections) belongs to `query-identity-oracle.ts`.
 */
import { describe, expect, it } from 'vitest'
import { include } from '@tanstack/db'
import { ScenarioLifetime } from './scenario-lifetime'
import { ScenarioSources } from './scenario-sources'
import { scenarioRegistry } from './registration'
import { registerIndexingConfigScenarios } from './indexing-config-oracle'
import { runRowSnapshotHistories } from './row-snapshot-oracle'
import { runPublicFieldHistories } from './public-field-oracle'
import {
  expectOrderedRows,
  expectUnorderedRows,
  selectedRow,
} from './result-laws'
import type { LiveQueryDriver, LiveQueryHandle, Row } from './contract'

const SEED: Array<Row> = [
  { id: `1`, name: `John Doe`, age: 30, team: `a` },
  { id: `2`, name: `Jane Doe`, age: 25, team: `b` },
  { id: `3`, name: `John Smith`, age: 35, team: `a` },
]

interface Issue {
  id: string
  title: string
  userId: string
}

// Issues reference SEED people: John(1) has 2, Jane(2) has 1, John Smith(3) has 0.
const ISSUES: Array<Issue> = [
  { id: `i1`, title: `Issue 1`, userId: `1` },
  { id: `i2`, title: `Issue 2`, userId: `2` },
  { id: `i3`, title: `Issue 3`, userId: `1` },
]

export function runSuite(rawDriver: LiveQueryDriver) {
  const { ops } = rawDriver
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
    // ---- spine: query + liveness ----------------------------------------

    scenario(`live-insert`, `a sync insert appears in the result`, async () => {
      const source = driver.makeSource(SEED)
      const h = driver.mount((q) =>
        q
          .from({ items: source.collection })
          .select(({ items }: any) => ({ id: items.id })),
      )
      await h.flush()
      expectUnorderedRows(h.current().data, [
        { id: `1` },
        { id: `2` },
        { id: `3` },
      ])

      source.insert({ id: `4`, name: `Dave`, age: 40, team: `b` })
      await h.flush()

      expectUnorderedRows(h.current().data, [
        { id: `1` },
        { id: `2` },
        { id: `3` },
        { id: `4` },
      ])
      h.unmount()
    })

    scenario(
      `live-delete`,
      `a sync delete removes from the result`,
      async () => {
        const source = driver.makeSource(SEED)
        const h = driver.mount((q) =>
          q
            .from({ items: source.collection })
            .select(({ items }: any) => ({ id: items.id })),
        )
        await h.flush()

        source.remove(SEED[0]!)
        await h.flush()

        expectUnorderedRows(h.current().data, [{ id: `2` }, { id: `3` }])
        h.unmount()
      },
    )

    scenario(`orderby`, `orderBy yields rows in sorted order`, async () => {
      const source = driver.makeSource(SEED)
      const h = driver.mount((q) =>
        q
          .from({ items: source.collection })
          .orderBy(({ items }: any) => items.age)
          .select(({ items }: any) => ({ id: items.id })),
      )
      await h.flush()

      expect(h.current().data.map((r: any) => r.id)).toEqual([`2`, `1`, `3`])
      h.unmount()
    })

    // ---- gap-closer: cardinality (matrix: Vue tests this 0 times) --------

    scenario(
      `findone-cardinality`,
      `findOne returns a single row, not an array`,
      async () => {
        const source = driver.makeSource(SEED)
        const h = driver.mount((q) =>
          q
            .from({ items: source.collection })
            .where(({ items }: any) => ops.eq(items.id, `3`))
            .findOne(),
        )
        await h.flush()

        expect(Array.isArray(h.current().data)).toBe(false)
        expect(h.current().data).toMatchObject({ id: `3`, name: `John Smith` })
        h.unmount()
      },
    )

    // ---- spine: relational + aggregate queries ---------------------------

    scenario(`join`, `join across two collections`, async () => {
      const people = driver.makeSource(SEED)
      const issues = driver.makeSource(ISSUES)
      const h = driver.mount((q) =>
        q
          .from({ issues: issues.collection })
          .join({ persons: people.collection }, ({ issues: i, persons }: any) =>
            ops.eq(i.userId, persons.id),
          )
          .select(({ issues: i, persons }: any) => ({
            id: i.id,
            title: i.title,
            name: persons.name,
          })),
      )
      await h.flush()

      expectUnorderedRows(h.current().data, [
        { id: `i1`, title: `Issue 1`, name: `John Doe` },
        { id: `i2`, title: `Issue 2`, name: `Jane Doe` },
        { id: `i3`, title: `Issue 3`, name: `John Doe` },
      ])
      h.unmount()
    })

    scenario(
      `groupby-aggregate`,
      `groupBy + count aggregates per group`,
      async () => {
        const people = driver.makeSource(SEED)
        const h = driver.mount((q) =>
          q
            .from({ items: people.collection })
            .groupBy(({ items }: any) => items.team)
            .select(({ items }: any) => ({
              team: items.team,
              count: ops.count(items.id),
            })),
        )
        await h.flush()

        expectUnorderedRows(
          h.current().data,
          [
            { team: `a`, count: 2 },
            { team: `b`, count: 1 },
          ],
          `team`,
        )
        h.unmount()
      },
    )

    // ---- gap-closers: engine features tested only by React today ---------

    scenario(
      `nested-aggregates`,
      `coalesce(count(...), 0) in a joined subquery`,
      async () => {
        const people = driver.makeSource(SEED)
        const issues = driver.makeSource(ISSUES)
        const h = driver.mount((q) => {
          const issueCounts = q
            .from({ issues: issues.collection })
            .groupBy(({ issues: i }: any) => i.userId)
            .select(({ issues: i }: any) => ({
              userId: i.userId,
              issueCount: ops.coalesce(ops.count(i.id), 0),
            }))
          return q
            .from({ persons: people.collection })
            .leftJoin({ ic: issueCounts }, ({ persons, ic }: any) =>
              ops.eq(persons.id, ic.userId),
            )
            .select(({ persons, ic }: any) => ({
              name: persons.name,
              issueCount: ic.issueCount,
            }))
        })
        await h.flush()

        // Coalesce runs inside the grouped subquery: an absent joined group
        // is still undefined, not an invented zero-count group.
        expectUnorderedRows(
          h.current().data,
          [
            { name: `John Doe`, issueCount: 2 },
            { name: `Jane Doe`, issueCount: 1 },
            { name: `John Smith`, issueCount: undefined },
          ],
          `name`,
        )
        h.unmount()
      },
    )

    scenario(
      `includes-subquery`,
      `select with a nested subquery produces child collections`,
      async () => {
        const people = driver.makeSource(SEED)
        const issues = driver.makeSource(ISSUES)
        const h = driver.mount((q) =>
          q.from({ persons: people.collection }).select(({ persons }: any) => ({
            id: persons.id,
            name: persons.name,
            issues: include(
              q
                .from({ issues: issues.collection })
                .where(({ issues: i }: any) => ops.eq(i.userId, persons.id))
                .select(({ issues: i }: any) => ({ id: i.id, title: i.title })),
            ),
          })),
        )
        await h.flush()

        expect(h.current().data).toHaveLength(SEED.length)
        const john = h.current().data.find((r: any) => r.id === `1`)
        // `john.issues` is a child collection; read its contents through the
        // collection API. John (id 1) has issues i1 and i3.
        expect(john.issues).toBeDefined()
        const johnIssueIds = Array.from(john.issues.values())
          .map((i: any) => i.id)
          .sort()
        expect(johnIssueIds).toEqual([`i1`, `i3`])
        expectUnorderedRows(
          h.current().data.map(
            (person: {
              id: string
              name: string
              issues: {
                values: () => Iterable<{ id: string; title: string }>
              }
            }) => ({
              ...selectedRow(person),
              issues: Array.from(person.issues.values())
                .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
                .map(selectedRow),
            }),
          ),
          [
            {
              id: `1`,
              name: `John Doe`,
              issues: [
                { id: `i1`, title: `Issue 1` },
                { id: `i3`, title: `Issue 3` },
              ],
            },
            {
              id: `2`,
              name: `Jane Doe`,
              issues: [{ id: `i2`, title: `Issue 2` }],
            },
            { id: `3`, name: `John Smith`, issues: [] },
          ],
        )
        h.unmount()
      },
    )

    // ---- free ports (no new capability needed) ---------------------------

    scenario(`live-update`, `a sync update is reflected in place`, async () => {
      const source = driver.makeSource(SEED)
      const h = driver.mount((q) =>
        q
          .from({ items: source.collection })
          .select(({ items }: any) => ({ id: items.id, name: items.name })),
      )
      await h.flush()

      source.update({ id: `1`, name: `Johnny Doe`, age: 30, team: `a` })
      await h.flush()

      expect(h.current().data.find((r: any) => r.id === `1`).name).toBe(
        `Johnny Doe`,
      )
      expectUnorderedRows(h.current().data, [
        { id: `1`, name: `Johnny Doe` },
        { id: `2`, name: `Jane Doe` },
        { id: `3`, name: `John Smith` },
      ])
      h.unmount()
    })

    scenario(
      `findone-reactive`,
      `findOne updates in place and becomes undefined on delete`,
      async () => {
        const source = driver.makeSource(SEED)
        const h = driver.mount((q) =>
          q
            .from({ items: source.collection })
            .where(({ items }: any) => ops.eq(items.id, `3`))
            .findOne(),
        )
        await h.flush()
        expect(h.current().data).toMatchObject({ name: `John Smith` })

        source.update({ id: `3`, name: `Johnny Smith`, age: 35, team: `a` })
        await h.flush()
        expect(h.current().data).toMatchObject({ name: `Johnny Smith` })

        source.remove({ id: `3`, name: `Johnny Smith`, age: 35, team: `a` })
        await h.flush()
        expect(h.current().data ?? undefined).toBeUndefined()
        h.unmount()
      },
    )

    // ---- Tier 2: optimistic mutation -------------------------------------

    scenario(
      `optimistic-insert`,
      `optimistic insert is visible immediately, then reconciles to the server key`,
      async () => {
        const source = driver.makeSource(SEED)
        const h = driver.mount((q) =>
          q
            .from({ items: source.collection })
            .select(({ items }: any) => ({ id: items.id })),
        )
        await h.flush()

        const temp: Row = { id: `temp`, name: `New`, age: 20, team: `c` }
        const perm: Row = { id: `p9`, name: `New`, age: 20, team: `c` }
        // The "server" confirms only when we release it, so the optimistic
        // window is deterministic rather than racing the settle.
        let confirmServer!: () => void
        const serverConfirmed = new Promise<void>((resolve) => {
          confirmServer = resolve
        })
        lifetime!.defer(confirmServer)
        const add = ops.createOptimisticAction({
          onMutate: () => source.collection.insert(temp),
          mutationFn: async () => {
            await serverConfirmed
            source.remove(temp)
            source.insert(perm)
          },
        })

        let tx!: { when: (state: 'settled') => Promise<any> }
        await h.apply(() => {
          tx = add()
          void tx.when(`settled`).catch(() => undefined)
          lifetime!.defer(() => tx.when(`settled`))
        })
        // Optimistic row is visible before the server confirms.
        expect(h.current().data.find((r: any) => r.id === `temp`)).toBeDefined()

        confirmServer()
        await tx.when(`settled`)
        await h.flush()
        // Reconciled: temp replaced by the permanent key.
        expect(
          h.current().data.find((r: any) => r.id === `temp`),
        ).toBeUndefined()
        expect(h.current().data.find((r: any) => r.id === `p9`)).toBeDefined()
        h.unmount()
      },
    )

    // ---- tail: universal expected-fail ---------------------------

    scenario(
      `order-only-move`,
      `an order-only move republishes the ordered result`,
      async () => {
        const source = driver.makeSource(SEED)
        // Project only id+name; sort by age. Changing age reorders the result
        // WITHOUT changing any projected row value.
        const h = driver.mount((q) =>
          q
            .from({ items: source.collection })
            .orderBy(({ items }: any) => items.age)
            .select(({ items }: any) => ({ id: items.id, name: items.name })),
        )
        await h.flush()
        const first = h.current().data.map((r: any) => r.id) // ['2','1','3']
        expectOrderedRows(h.current().data, [
          { id: `2`, name: `Jane Doe` },
          { id: `1`, name: `John Doe` },
          { id: `3`, name: `John Smith` },
        ])

        source.update({ id: `2`, name: `Jane Doe`, age: 99, team: `b` })
        await h.flush()

        expect(h.current().data.map((r: any) => r.id)).not.toEqual(first)
        expectOrderedRows(h.current().data, [
          { id: `1`, name: `John Doe` },
          { id: `3`, name: `John Smith` },
          { id: `2`, name: `Jane Doe` },
        ])
        h.unmount()
      },
    )
  })
}
