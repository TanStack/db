/**
 * Hook configuration applies indexing settings to the output live-query
 * Collection. It changes no source Collection settings. This is the explicit
 * output-indexing API decision for #2292 (2026-10-30), using CollectionConfig's
 * existing off default and eager-constructor requirement.
 *
 * The bounded grammar exhausts omitted/off/eager modes with omitted/Basic/BTree
 * constructors. A constructor alone permits manual indexing; once a downstream
 * query filters the output, eager mode has created exactly one index, on the
 * field that query filters, of the configured constructor. When the index
 * appears before that query asks is not a promise (maintainer decision, Kyle
 * Mathews, 2026-12-18). These dimensions reject dropped options and accidental
 * eager defaults. Eager without a constructor is the adjacent invalid
 * admission, rather than a silently skipped cell. A bad config is checked
 * early and thrown immediately (maintainer decision, Kyle Mathews,
 * 2026-12-21): the hook's mount throws, and nothing it built (a live query,
 * an Effect or a subscription) still reads the source, because the caller has
 * no handle with which to release it.
 *
 * Presence is a second grammar dimension, crossed with the grid. An unset
 * option is either passed as an explicit `undefined` or left out of the config
 * object entirely, so every hook is reached with both spellings. Both
 * spellings mean the same thing here: CollectionConfig documents the off
 * default for an unset mode. (They differ only for pooling, which another
 * owner judges.)
 *
 * Each real framework driver supplies its hook, constructors, and settled
 * flush cut. This owner judges configuration and index creation there; it does
 * not judge ordering, rendering before flush, or changes to mounted options.
 */
import { expect } from 'vitest'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter'
import { oracleProperty } from '../oracle-property'
import { expectUnorderedRows } from './result-laws'
import { ScenarioLifetime } from './scenario-lifetime'
import type { Collection, CollectionConfig } from '@tanstack/db'
import type { LiveQueryDriver, LiveQueryHandle, Row } from './contract'

export type IndexSettings = Pick<
  CollectionConfig<Row>,
  `autoIndex` | `defaultIndexType`
>

export function indexConfigurations(
  driver: Pick<LiveQueryDriver, `indexTypes`>,
) {
  return ([undefined, `off`, `eager`] as const).flatMap((autoIndex) =>
    [undefined, driver.indexTypes.basic, driver.indexTypes.btree].map(
      (defaultIndexType) => ({ autoIndex, defaultIndexType }),
    ),
  )
}

// The one field that the downstream query filters. The expected automatic
// index is on this field, whatever the hook or the core calls it.
const FILTERED_FIELD = `age`

// Whether an unset option is passed as an explicit `undefined` or left out of
// the config object. A cell with no unset option has one spelling only.
type Presence = `explicit` | `omitted`

function indexConfigPresences(settings: IndexSettings): Array<Presence> {
  return settings.autoIndex === undefined ||
    settings.defaultIndexType === undefined
    ? [`explicit`, `omitted`]
    : [`explicit`]
}

function spellSettings(
  settings: IndexSettings,
  presence: Presence,
): IndexSettings {
  if (presence === `explicit`) return settings
  return {
    ...(settings.autoIndex !== undefined && { autoIndex: settings.autoIndex }),
    ...(settings.defaultIndexType !== undefined && {
      defaultIndexType: settings.defaultIndexType,
    }),
  }
}

export function indexConfigurationLabel(
  settings: IndexSettings,
  driver: Pick<LiveQueryDriver, `indexTypes`>,
): string {
  // Names are build artifacts. The grammar assigns roles by exact reference.
  const constructor = !settings.defaultIndexType
    ? `none`
    : settings.defaultIndexType === driver.indexTypes.basic
      ? `basic`
      : `btree`
  return `${settings.autoIndex ?? `default`}/${constructor}`
}

// Indexing is opt-in. Supplying only a constructor changes how explicit
// indexes are built, but it does not authorize automatic index creation.
export function expectedIndexing(settings: IndexSettings) {
  return {
    mode: settings.autoIndex ?? `off`,
    constructor: settings.defaultIndexType,
    automaticIndexes: settings.autoIndex === `eager` ? 1 : 0,
    rejects: settings.autoIndex === `eager` && !settings.defaultIndexType,
  }
}

/** Initial-binding grammar: the second binding may meet a retained first
 * binding under derived identity, the same explicit key, or a different key.
 * Invalid eager declarations stay in the grammar even beside a valid cache.
 */
export function indexConfigurationPairs(
  configurations: ReadonlyArray<IndexSettings>,
) {
  return configurations.flatMap((first) =>
    configurations.flatMap((second) =>
      ([`derived`, `same-key`, `different-key`] as const).map((identity) => ({
        first,
        second,
        identity,
      })),
    ),
  )
}

// Presence is a separate grammar dimension from effective settings. For each
// field, compare omission with explicit undefined in both caller orders.
export function indexOptionAbsencePairs() {
  return ([`autoIndex`, `defaultIndexType`] as const).flatMap((option) =>
    indexConfigurationPairs([{}, { [option]: undefined }]).filter(
      ({ first, second }) => first !== second,
    ),
  )
}

export function expectIndexingAdmission(
  admission: { rejected: boolean; error?: unknown },
  settings: IndexSettings,
): void {
  const expected = expectedIndexing(settings)
  expect(admission.rejected).toBe(expected.rejects)
  if (expected.rejects) {
    expect(admission.error).toHaveProperty(
      `message`,
      expect.stringContaining(`requires defaultIndexType`),
    )
  }
}

// Config is observable before a downstream reader asks for an index. Checking
// both bindings at that cut also rejects changing a retained peer's config.
export function expectIndexingConfiguration(
  collection: { config: IndexSettings },
  settings: IndexSettings,
): void {
  const expected = expectedIndexing(settings)
  expect(collection.config.autoIndex).toBe(expected.mode)
  expect(collection.config.defaultIndexType).toBe(expected.constructor)
}

// Independent Suspense bindings own distinct outputs (maintainer decision,
// 2026-11-03). Effective indexing equality never authorizes mutable sharing.
export function expectIndependentIndexingOutputs(
  firstOutput: object | undefined,
  secondOutput: object | undefined,
  first: IndexSettings,
  second: IndexSettings,
): void {
  if (!expectedIndexing(first).rejects && !expectedIndexing(second).rejects)
    expect(secondOutput).not.toBe(firstOutput)
}

// Read once a downstream query has filtered the output: the index count, the
// constructor of each index, and the field each one covers.
function expectIndexing(
  collection: Collection<Row>,
  settings: IndexSettings,
): void {
  const expected = expectedIndexing(settings)
  expectIndexingConfiguration(collection, settings)
  expect(collection.indexes.size).toBe(expected.automaticIndexes)
  for (const index of collection.indexes.values()) {
    expect(index).toBeInstanceOf(expected.constructor!)
    expect(index.expression).toMatchObject({
      type: `ref`,
      path: [FILTERED_FIELD],
    })
  }
}

// Each configuration is one enumerated history, named by its grammar label;
// resolution finds the settings again, because a constructor is not history
// data. The existing comparisons judge each history at the settled flush cut;
// `oracleAssertion` marks them, so a mismatch is a violation of this law, and
// a production or cleanup error stays a driver error.
const LAW = `hook output indexing`

export function registerIndexingConfigOracle(
  driver: LiveQueryDriver,
  // The framework hook this driver mounts.
  { owns }: { owns: ReadonlyArray<string> },
): void {
  // The explicit spelling keeps the original name of each cell. The omitted
  // spelling of a cell with an unset option is named `<cell>/omitted`.
  const plansByName = new Map(
    indexConfigurations(driver).flatMap((settings) =>
      indexConfigPresences(settings).map((presence) => {
        const cell = indexConfigurationLabel(settings, driver)
        return [
          presence === `explicit` ? cell : `${cell}/omitted`,
          { settings, presence },
        ] as const
      }),
    ),
  )
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  oracleProperty({
    id: `framework.${id}.indexing-config`,
    owns,
    law: {
      statement: `For every output-indexing configuration a hook config takes (omitted, off or eager mode, with no, Basic or BTree constructor, each unset option passed as an explicit undefined or left out of the config object), the hook's live-query Collection carries the effective mode (off when omitted) and constructor; once a downstream query filters the output, eager mode has created exactly one index, of that constructor, on the filtered field (when it appears before that is not judged), a constructor alone still permits a manual index, eager mode without a constructor is rejected when the hook mounts, with an error that names defaultIndexType, leaving nothing that reads the source, and the source Collection's settings and indexes stay unchanged.`,
      authority: `The explicit output-indexing API decision for #2292 (2026-10-30), with CollectionConfig's existing off default and eager-constructor requirement (docs/guides/live-queries.md, docs/errors.md error 206); maintainer decision, Kyle Mathews, 2026-12-18: the time at which the automatic index appears is not a promise, and exactly one automatic index, on the filtered field, is a law; maintainer decision, Kyle Mathews, 2026-12-21: a bad config is checked early and thrown immediately, so a rejection does no wasted work.`,
      limits: `Two fixed source rows and one downstream equality filter on age, read after the driver's settled flush cut. Ordering, rendering before the flush, and changes to the options of a mounted hook are not judged.`,
    },
    histories: {
      enumerated: [...plansByName.keys()],
      states: [
        `rejected`,
        `output-read`,
        `option-key-omitted`,
        `automatic-index`,
        `manual-index`,
      ],
    },
    label: (name) => `output-indexing-${name}`,
    resolve: (name) => ({ ...plansByName.get(name)!, name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(LAW, plan, observe, async () => {
        for (const state of await runIndexingConfigHistory(
          driver,
          plan.settings,
          plan.presence,
          plan.name,
        ))
          observe(`reach`, state)
      }),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `a hook drops the indexing options`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/btree` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build) => real.mountConfig(build),
        })),
      },
      {
        name: `a hook admits eager mode without a constructor`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build) => real.mountConfig(build, { autoIndex: `off` }),
        })),
      },
      {
        name: `a hook drops only the constructor`,
        law: LAW,
        history: { enumerated: `output-indexing-off/btree` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(build, { ...opts, defaultIndexType: undefined }),
        })),
      },
      {
        name: `a hook drops only the mode`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/btree` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(build, { ...opts, autoIndex: undefined }),
        })),
      },
      {
        name: `a hook swaps the Basic and BTree constructors`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/basic` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(build, {
              ...opts,
              defaultIndexType:
                opts?.defaultIndexType === real.indexTypes.basic
                  ? real.indexTypes.btree
                  : real.indexTypes.basic,
            }),
        })),
      },
      {
        // The output keeps eager mode and the configured constructor, and one
        // index of that class exists, but on `team` instead of `age`. The
        // team filter returns the same rows, so only the field check sees it.
        name: `a hook's automatic index covers another field than the filtered one`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/btree` },
        driver: mutantDriver(driver, (real) => {
          let hookOutput: ReturnType<LiveQueryHandle[`collection`]> | undefined
          return {
            ...real,
            mountConfig: (build, opts) => {
              const mounted = real.mountConfig(build, opts)
              hookOutput = mounted.collection()
              return mounted
            },
            mount: () =>
              real.mount((q) =>
                q
                  .from({ row: hookOutput! })
                  .where(({ row }: { row: Row }) => real.ops.eq(row.team, `b`)),
              ),
          }
        }),
      },
      {
        // The omitted spelling of the mode meets a hook that reads absence
        // as eager once a constructor is present.
        name: `a hook turns an omitted mode into eager when a constructor is present`,
        law: LAW,
        history: { enumerated: `output-indexing-default/btree/omitted` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(
              build,
              opts && !(`autoIndex` in opts) && opts.defaultIndexType
                ? { ...opts, autoIndex: `eager` }
                : opts,
            ),
        })),
      },
      {
        name: `a hook creates an index on the source Collection`,
        law: LAW,
        history: { enumerated: `output-indexing-off/btree` },
        driver: mutantDriver(driver, (real) => {
          let source: Collection<Row> | undefined
          return {
            ...real,
            makeSource: (rows) => {
              const made = real.makeSource(rows)
              source = made.collection as unknown as Collection<Row>
              return made
            },
            mountConfig: (build, opts) => {
              source!.createIndex((row) => row.age, {
                indexType: real.indexTypes.btree,
              })
              return real.mountConfig(build, opts)
            },
          }
        }),
      },
      {
        name: `a hook changes the source Collection's indexing settings`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/btree` },
        driver: mutantDriver(driver, (real) => {
          let source: Collection<Row> | undefined
          return {
            ...real,
            makeSource: (rows) => {
              const made = real.makeSource(rows)
              source = made.collection as unknown as Collection<Row>
              return made
            },
            mountConfig: (build, opts) => {
              source!.config.autoIndex = opts?.autoIndex
              return real.mountConfig(build, opts)
            },
          }
        }),
      },
      {
        // The hook builds a valid live query and releases it again, so nothing
        // stays subscribed, but the real error only reaches the caller at the
        // first flush. Only the stage check sees it.
        name: `a hook rejects a bad config at the first flush instead of at mount`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) => {
            const error = realRejection(real, build, opts)
            const built = real.mountConfig(build, { autoIndex: `off` })
            return {
              ...built,
              flush: () => {
                built.unmount()
                return Promise.reject(error)
              },
            }
          },
        })),
      },
      {
        // The hook builds and starts a valid live query, then throws the real
        // error from the mount. The caller has no handle to release, so the
        // live query stays subscribed to the source.
        name: `a hook leaves a live query subscribed to the source when it rejects a bad config`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none` },
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) => {
            const error = realRejection(real, build, opts)
            real
              .mountConfig(build, {
                autoIndex: `eager`,
                defaultIndexType: real.indexTypes.basic,
              })
              .collection()
              ?.preload()
              .catch(() => {})
            throw error
          },
        })),
      },
    ],
  })
}

// The error the real hook raises for a bad config, for a calibration hook that
// raises it at another moment.
function realRejection(
  real: LiveQueryDriver,
  ...[build, opts]: Parameters<LiveQueryDriver[`mountConfig`]>
): unknown {
  try {
    real.mountConfig(build, opts).unmount()
  } catch (caught) {
    return caught
  }
  throw new Error(`the real hook admitted a bad indexing config`)
}

// A calibration driver runs the same history through the same comparison as
// the real one, with a hook that breaks the law substituted for the real hook.
function mutantDriver(
  driver: LiveQueryDriver,
  mutate: (real: LiveQueryDriver) => LiveQueryDriver,
) {
  return (
    plan: { settings: IndexSettings; presence: Presence; name: string },
    observe: (checkpoint: string, value: unknown) => void,
  ) =>
    recordAssertionJudgment(LAW, plan, observe, async () => {
      await runIndexingConfigHistory(
        mutate(driver),
        plan.settings,
        plan.presence,
        plan.name,
      )
    })
}

// Runs one configuration and returns the checkpoints it reached.
async function runIndexingConfigHistory(
  driver: LiveQueryDriver,
  settings: IndexSettings,
  presence: Presence,
  label: string,
): Promise<Array<string>> {
  const expected = expectedIndexing(settings)
  // Each finite configuration has one required admission checkpoint.
  const requiredState = expected.rejects ? `rejected` : `output-read`
  const observedStates = new Set<string>()
  const reached: Array<string> = []
  if (presence === `omitted`) reached.push(`option-key-omitted`)
  const rows: Array<Row> = [
    { id: `1`, name: `Alice`, age: 30, team: `a` },
    { id: `2`, name: `Bob`, age: 25, team: `b` },
  ]
  const resources = new ScenarioLifetime()
  let handle: LiveQueryHandle | undefined
  let child: LiveQueryHandle | undefined
  let output: Collection<Row> | null = null
  await resources.run(() =>
    oracleAssertion(LAW, async () => {
      const source = driver.makeSource(rows)
      // Handles release first, then the outputs, then the source.
      resources.defer(() => child?.unmount())
      resources.defer(() => handle?.unmount())
      resources.defer(() => output?.cleanup({ dependents: true }))
      // A rejected history judges what still reads the source itself (below),
      // so its cleanup removes any leftover reader, and the law's verdict
      // stands alone. An accepted history keeps the strict cleanup.
      resources.defer(() =>
        source.collection.cleanup(
          expected.rejects ? { dependents: true } : undefined,
        ),
      )
      const sourceConfig = {
        mode: source.collection.config.autoIndex,
        constructor: source.collection.config.defaultIndexType,
        indexes: source.collection.indexes.size,
      }
      const mount = () => {
        handle = driver.mountConfig(
          (q) => q.from({ row: source.collection }),
          spellSettings(settings, presence),
        )
        output = handle.collection()
        return handle
      }
      if (expected.rejects) {
        // A bad config is checked when the hook mounts, before it builds
        // anything (maintainer decision, Kyle Mathews, 2026-12-21). So the
        // error comes from the mount itself, and nothing the hook built still
        // reads the source (`subscribers` lists live queries, Effects and
        // subscriptions): the caller got an error instead of a handle, so it
        // could never release them. A later stage that throws
        // still counts as a rejection here, so the stage check names it.
        const readersBefore = source.collection.subscribers.length
        const admission: { rejected: boolean; error?: unknown } = {
          rejected: false,
        }
        let stage = `mount`
        try {
          handle = mount()
          stage = `flush`
          await handle.flush()
          stage = `read`
          handle.current()
          stage = `none`
        } catch (caught) {
          admission.rejected = true
          admission.error = caught
        }
        expectIndexingAdmission(admission, settings)
        expect(stage, `the stage that rejects a bad config`).toBe(`mount`)
        expect(
          source.collection.subscribers.length,
          `live queries, Effects and subscriptions that read the source after a rejected config`,
        ).toBe(readersBefore)
        observedStates.add(`rejected`)
      } else {
        handle = mount()
        await handle.flush()
        output = handle.collection()
        expect(output).not.toBeNull()
        observedStates.add(`output-read`)
        // The index is read only after this child has filtered the output.
        // Its timing before that is free (maintainer decision, Kyle Mathews,
        // 2026-12-18), so nothing is read at the hook's own flush.
        child = driver.mount((q) =>
          q
            .from({ row: output! })
            .where(({ row }: { row: Row }) =>
              driver.ops.eq(row[FILTERED_FIELD], 25),
            ),
        )
        await child.flush()
        expectUnorderedRows(
          child.current().data,
          rows.filter((row) => row.age === 25),
        )
        expectIndexing(output!, settings)
        if (expected.automaticIndexes) reached.push(`automatic-index`)
        // A constructor permits a manual index in every mode, eager included.
        if (expected.constructor) {
          expect(output!.createIndex((row) => row.age)).toBeInstanceOf(
            expected.constructor,
          )
          reached.push(`manual-index`)
        }
      }
      expect(source.collection.config.autoIndex).toBe(sourceConfig.mode)
      expect(source.collection.config.defaultIndexType).toBe(
        sourceConfig.constructor,
      )
      expect(source.collection.indexes.size).toBe(sourceConfig.indexes)
      expect(
        [...observedStates],
        `${driver.name}/${label} admission checkpoint`,
      ).toEqual([requiredState])
    }),
  )
  return [requiredState, ...reached]
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
