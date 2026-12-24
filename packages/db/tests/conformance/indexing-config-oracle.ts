/**
 * This oracle owns a binding's promise about output indexing: the
 * `autoIndex` and `defaultIndexType` of a hook config set the hook's own
 * live-query Collection and leave the source untouched, read after each
 * framework driver's settled flush cut. Each framework's conformance oracle
 * file registers it and owns the hook that driver mounts.
 *
 * ```ts
 * useLiveQuery({ query }).collection.config                 // → autoIndex 'off', no defaultIndexType, when both are unset or omitted
 * useLiveQuery({ query, autoIndex: 'eager', defaultIndexType: BTreeIndex })
 *                                                           // → exactly one BTreeIndex, on age, once a downstream query filters age
 * useLiveQuery({ query, defaultIndexType: BasicIndex })     // → no automatic index; a manual index is still permitted
 * useLiveQuery({ query, autoIndex: 'eager' })               // → mount throws naming defaultIndexType; nothing reads the source
 * source.config, source.indexes                             // → unchanged by any hook config
 * ```
 *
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
 * Presence is a second grammar dimension, crossed with the grid. Each unset
 * option is either passed as an explicit `undefined` or left out of the config
 * object entirely, and the two options choose independently. A cell with no
 * unset option has one spelling, a cell with one unset option has two, and the
 * cell with both options unset has four: both explicit, both omitted, and the
 * two mixed spellings `{ autoIndex: undefined }` and
 * `{ defaultIndexType: undefined }`. A hook that reads the presence of a key
 * as intent therefore meets every combination. All spellings mean the same
 * thing here: CollectionConfig documents the off default for an unset mode.
 * (They differ only for pooling, which another owner judges.)
 *
 * The check separates the hook's promise from its premises. Only a comparison
 * of this law is marked as a violation of it: the hook output's mode and
 * constructor, the automatic and manual indexes, the admission of the config,
 * the stage that rejects a bad config, the readers left on the source, and
 * the source's own settings. A premise stays a driver error when it fails:
 * the downstream query's rows (another owner judges row results; here they
 * only show that the filter ran, so the index can be read), the result
 * surface that a driver's `current()` checks, and the history's own record of
 * the checkpoint it entered. A premise failure means that the test setup, not
 * the hook, is wrong.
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
// the config object. A set option is always passed.
type Presence = `explicit` | `omitted`
type Spelling = Record<keyof IndexSettings, Presence>

const OPTIONS = [`autoIndex`, `defaultIndexType`] as const

// The unset options of a cell choose their presence independently, so a cell
// with k unset options has 2^k spellings. A cell with none has one.
function indexConfigSpellings(settings: IndexSettings): Array<Spelling> {
  const presences = (option: keyof IndexSettings): Array<Presence> =>
    settings[option] === undefined ? [`explicit`, `omitted`] : [`explicit`]
  return presences(`autoIndex`).flatMap((autoIndex) =>
    presences(`defaultIndexType`).map((defaultIndexType) => ({
      autoIndex,
      defaultIndexType,
    })),
  )
}

function spellSettings(
  settings: IndexSettings,
  spelling: Spelling,
): IndexSettings {
  return Object.fromEntries(
    OPTIONS.filter((option) => spelling[option] === `explicit`).map(
      (option) => [option, settings[option]],
    ),
  )
}

// The options whose key the spelling leaves out of the config object.
function omittedOptions(spelling: Spelling) {
  return OPTIONS.filter((option) => spelling[option] === `omitted`)
}

// A spelling that omits some unset options but leaves another one as an
// explicit `undefined`.
function isMixedSpelling(settings: IndexSettings, spelling: Spelling) {
  const omitted = omittedOptions(spelling).length
  return (
    omitted > 0 &&
    omitted < OPTIONS.filter((option) => settings[option] === undefined).length
  )
}

// The name of a history. The all-explicit spelling keeps the grammar label of
// its cell, the spelling that omits every unset option is `<cell>/omitted`,
// and a mixed spelling names the option whose key it omits.
function spellingName(
  settings: IndexSettings,
  spelling: Spelling,
  cell: string,
): string {
  const omitted = omittedOptions(spelling)
  if (omitted.length === 0) return cell
  return isMixedSpelling(settings, spelling)
    ? `${cell}/omitted-${omitted[0]}`
    : `${cell}/omitted`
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
  expect(admission.rejected, `whether the hook rejects the config`).toBe(
    expected.rejects,
  )
  if (expected.rejects) {
    expect(
      admission.error,
      `the error of a rejected config names defaultIndexType`,
    ).toHaveProperty(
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
  expect(collection.config.autoIndex, `the mode of the hook output`).toBe(
    expected.mode,
  )
  expect(
    collection.config.defaultIndexType,
    `the constructor of the hook output`,
  ).toBe(expected.constructor)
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
  expect(collection.indexes.size, `the number of automatic indexes`).toBe(
    expected.automaticIndexes,
  )
  for (const index of collection.indexes.values()) {
    expect(index, `the constructor of an automatic index`).toBeInstanceOf(
      expected.constructor!,
    )
    expect(index.expression, `the field of an automatic index`).toMatchObject({
      type: `ref`,
      path: [FILTERED_FIELD],
    })
  }
}

// Each configuration is one enumerated history, named by its grammar label;
// resolution finds the settings again, because a constructor is not history
// data. The existing comparisons judge each history at the settled flush cut;
// `law` marks each comparison of this law with `oracleAssertion`, so a
// mismatch is a violation of this law, and a premise, a production error or a
// cleanup error stays a driver error. The comparison names in the messages
// above and below are what each calibration's `difference` points at.
const LAW = `hook output indexing`
const law = <T>(compare: () => T): T => oracleAssertion(LAW, compare)

export function registerIndexingConfigOracle(
  driver: LiveQueryDriver,
  // The framework hook this driver mounts.
  { owns }: { owns: ReadonlyArray<string> },
): void {
  // The all-explicit spelling keeps the original name of each cell; the other
  // spellings of a cell are named by `spellingName`.
  const plansByName = new Map(
    indexConfigurations(driver).flatMap((settings) =>
      indexConfigSpellings(settings).map((spelling) => {
        const cell = indexConfigurationLabel(settings, driver)
        return [
          spellingName(settings, spelling, cell),
          { settings, spelling },
        ] as const
      }),
    ),
  )
  const id = driver.name.replace(/\W+/g, `-`).replace(/-$/, ``)
  oracleProperty({
    id: `framework.${id}.indexing-config`,
    owns,
    law: {
      statement: `For every output-indexing configuration a hook config takes (omitted, off or eager mode, with no, Basic or BTree constructor, each unset option independently passed as an explicit undefined or left out of the config object), the hook's live-query Collection carries the effective mode (off when omitted) and constructor; once a downstream query filters the output, eager mode has created exactly one index, of that constructor, on the filtered field (when it appears before that is not judged), a constructor alone still permits a manual index, eager mode without a constructor is rejected when the hook mounts, with an error that names defaultIndexType, leaving nothing that reads the source, and the source Collection's settings and indexes stay unchanged.`,
      authority: `The explicit output-indexing API decision for #2292 (2026-10-30), with CollectionConfig's existing off default and eager-constructor requirement (docs/guides/live-queries.md, docs/errors.md error 206); maintainer decision, Kyle Mathews, 2026-12-18: the time at which the automatic index appears is not a promise, and exactly one automatic index, on the filtered field, is a law; maintainer decision, Kyle Mathews, 2026-12-21: a bad config is checked early and thrown immediately, so a rejection does no wasted work.`,
      limits: `Two fixed source rows and one downstream equality filter on age, read after the driver's settled flush cut. Ordering, rendering before the flush, and changes to the options of a mounted hook are not judged. The rows of the downstream query are a premise that shows the filter ran, not a promise of this law. After a rejected config the readers of the source are read once the driver's own scheduler has flushed and one task turn has passed, so a reader that a hook adds later than that wait, such as one behind a longer timer, is not observed.`,
    },
    histories: {
      enumerated: [...plansByName.keys()],
      states: [
        `rejected`,
        `output-read`,
        `option-key-omitted`,
        `mixed-option-spelling`,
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
          plan.spelling,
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
        difference: `the mode of the hook output`,
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build) => real.mountConfig(build),
        })),
      },
      {
        name: `a hook admits eager mode without a constructor`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none` },
        difference: `whether the hook rejects the config`,
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build) => real.mountConfig(build, { autoIndex: `off` }),
        })),
      },
      {
        name: `a hook drops only the constructor`,
        law: LAW,
        history: { enumerated: `output-indexing-off/btree` },
        difference: `the constructor of the hook output`,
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
        difference: `the mode of the hook output`,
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
        difference: `the constructor of the hook output`,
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
        difference: `the field of an automatic index`,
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
        difference: `the mode of the hook output`,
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
        difference: `the source Collection's index count`,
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
        difference: `the source Collection's mode`,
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
        difference: `the stage that rejects a bad config`,
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) => {
            const error = realRejection(real, build, opts)
            const built = real.mountConfig(build, { autoIndex: `off` })
            // Released once, at the first flush; later flushes and the
            // unmount find nothing left to release.
            let released = false
            const release = () => {
              if (released) return
              released = true
              built.unmount()
            }
            return {
              ...built,
              flush: () => {
                release()
                return Promise.reject(error)
              },
              unmount: release,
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
        difference: `read the source after a rejected config`,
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
      {
        // The hook builds a valid live query on the source in a microtask,
        // then throws the real error. Nothing reads the source at the instant
        // the mount throws, so only a read after the microtask sees it.
        name: `a hook defers a live query on the source to a microtask when it rejects a bad config`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none` },
        difference: `read the source after a rejected config`,
        driver: mutantDriver(driver, (real) =>
          deferringReaderHook(real, queueMicrotask),
        ),
      },
      {
        // The same hook, with a timer of 0 ms instead of a microtask.
        name: `a hook defers a live query on the source to a timer when it rejects a bad config`,
        law: LAW,
        history: { enumerated: `output-indexing-eager/none/omitted` },
        difference: `read the source after a rejected config`,
        driver: mutantDriver(driver, (real) =>
          deferringReaderHook(real, (run) => void setTimeout(run, 0)),
        ),
      },
      {
        // A hook that reads a lone `autoIndex: undefined` key as a request for
        // eager indexing (with a default constructor, so it admits the config).
        // Only the mixed spelling of the both-unset cell has exactly that one
        // key, so only that history reaches it.
        name: `a hook reads a config whose only key is an undefined autoIndex as eager`,
        law: LAW,
        history: {
          enumerated: `output-indexing-default/none/omitted-defaultIndexType`,
        },
        difference: `the mode of the hook output`,
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(
              build,
              hasOnlyKey(opts, `autoIndex`)
                ? {
                    autoIndex: `eager`,
                    defaultIndexType: real.indexTypes.btree,
                  }
                : opts,
            ),
        })),
      },
      {
        // The same misreading for a lone `defaultIndexType: undefined` key,
        // which the hook takes for a request of BTree indexing by a constructor.
        name: `a hook reads a config whose only key is an undefined defaultIndexType as a BTree constructor`,
        law: LAW,
        history: {
          enumerated: `output-indexing-default/none/omitted-autoIndex`,
        },
        difference: `the constructor of the hook output`,
        driver: mutantDriver(driver, (real) => ({
          ...real,
          mountConfig: (build, opts) =>
            real.mountConfig(
              build,
              hasOnlyKey(opts, `defaultIndexType`)
                ? { defaultIndexType: real.indexTypes.btree }
                : opts,
            ),
        })),
      },
    ],
  })
}

// Whether a config object has the one named key, with an undefined value, and
// no other key. The wrong hook of a calibration reads such a config by its key.
function hasOnlyKey(
  opts: Parameters<LiveQueryDriver[`mountConfig`]>[1],
  key: keyof IndexSettings,
): boolean {
  if (opts === undefined) return false
  const keys = Object.keys(opts)
  return keys.length === 1 && keys[0] === key && opts[key] === undefined
}

// A hook that throws the real error for a bad config, after it has scheduled
// a live query on the source with `defer`. Its reader appears only later.
function deferringReaderHook(
  real: LiveQueryDriver,
  defer: (run: () => void) => void,
): LiveQueryDriver {
  return {
    ...real,
    mountConfig: (build, opts) => {
      const error = realRejection(real, build, opts)
      defer(() => {
        real
          .makePrecreated(build)
          .collection.preload()
          .catch(() => {})
      })
      throw error
    },
  }
}

// The error the real hook raises for a bad config, for a calibration hook that
// raises it at another moment. Like the history's mount, this reads the
// Collection: a hook with lazy signals (Angular) raises it at that first read.
// The handle is released before the framework's next tick, so no effect of it
// runs or reports the error again.
function realRejection(
  real: LiveQueryDriver,
  ...[build, opts]: Parameters<LiveQueryDriver[`mountConfig`]>
): unknown {
  let handle: LiveQueryHandle | undefined
  try {
    handle = real.mountConfig(build, opts)
    handle.collection()
  } catch (caught) {
    return caught
  } finally {
    handle?.unmount()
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
    plan: { settings: IndexSettings; spelling: Spelling; name: string },
    observe: (checkpoint: string, value: unknown) => void,
  ) =>
    recordAssertionJudgment(LAW, plan, observe, async () => {
      await runIndexingConfigHistory(
        mutate(driver),
        plan.settings,
        plan.spelling,
        plan.name,
      )
    })
}

// A bad config's rejection leaves a window in which a hook that scheduled work
// before it threw can still add a reader of the source. The driver's own
// scheduler is flushed, and one task turn passes after it, which lets a
// microtask, a framework effect or a timer of 0 ms run. This is a premise of
// the reader comparison: it only gives deferred work time to appear.
//
// When the hook's mount threw, there is no handle, so the flush goes through a
// handle that reads no source (a disabled query). A hook whose mount returned
// a handle and threw at the first read of its Collection (Angular's
// `injectLiveQuery` returns lazy signals) is flushed through that handle. Its
// framework may report the same rejection again on that flush (Angular hands
// the effect's cached error to its ErrorHandler); that one error object is
// the rejection already judged, and any other error stays a driver error.
async function letDeferredWorkRun(
  driver: LiveQueryDriver,
  handle: LiveQueryHandle | undefined,
  rejection: unknown,
): Promise<void> {
  if (handle) {
    await handle.flush().catch((error: unknown) => {
      if (error !== rejection) throw error
    })
  } else {
    const idle = driver.mountDisabled()
    try {
      await idle.flush()
    } finally {
      idle.unmount()
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// Runs one configuration and returns the checkpoints it reached.
async function runIndexingConfigHistory(
  driver: LiveQueryDriver,
  settings: IndexSettings,
  spelling: Spelling,
  label: string,
): Promise<Array<string>> {
  const expected = expectedIndexing(settings)
  // Each finite configuration has one required admission checkpoint.
  const requiredState = expected.rejects ? `rejected` : `output-read`
  const observedStates = new Set<string>()
  const reached: Array<string> = []
  // A spelling reaches `option-key-omitted` when it leaves out any key, and
  // `mixed-option-spelling` when it also keeps another unset option as an
  // explicit `undefined`.
  if (omittedOptions(spelling).length > 0) reached.push(`option-key-omitted`)
  if (isMixedSpelling(settings, spelling)) reached.push(`mixed-option-spelling`)
  const rows: Array<Row> = [
    { id: `1`, name: `Alice`, age: 30, team: `a` },
    { id: `2`, name: `Bob`, age: 25, team: `b` },
  ]
  const resources = new ScenarioLifetime()
  let handle: LiveQueryHandle | undefined
  let child: LiveQueryHandle | undefined
  let output: Collection<Row> | null = null
  await resources.run(async () => {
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
        spellSettings(settings, spelling),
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
      // could never release them. A later stage that throws still counts as a
      // rejection here, so the stage check names it. The read stage uses the
      // unchecked `rows()`, so a surface assertion is never taken for a
      // rejection.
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
        const read = handle.rows()
        if (read.dataError !== undefined) throw read.dataError
        stage = `none`
      } catch (caught) {
        admission.rejected = true
        admission.error = caught
      }
      await letDeferredWorkRun(driver, handle, admission.error)
      law(() => expectIndexingAdmission(admission, settings))
      law(() =>
        expect(stage, `the stage that rejects a bad config`).toBe(`mount`),
      )
      law(() =>
        expect(
          source.collection.subscribers.length,
          `live queries, Effects and subscriptions that read the source after a rejected config`,
        ).toBe(readersBefore),
      )
      observedStates.add(`rejected`)
    } else {
      handle = mount()
      await handle.flush()
      output = handle.collection()
      law(() =>
        expect(output, `the hook's live-query Collection`).not.toBeNull(),
      )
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
      // A premise, not the hook's promise: the filter ran, so the index of
      // the output can be read. A failure here is a driver error.
      expectUnorderedRows(
        child.current().data,
        rows.filter((row) => row.age === 25),
      )
      law(() => expectIndexing(output!, settings))
      if (expected.automaticIndexes) reached.push(`automatic-index`)
      // A constructor permits a manual index in every mode, eager included.
      if (expected.constructor) {
        const manual = output!.createIndex((row) => row.age)
        law(() =>
          expect(manual, `the constructor of a manual index`).toBeInstanceOf(
            expected.constructor,
          ),
        )
        reached.push(`manual-index`)
      }
    }
    law(() => {
      expect(
        source.collection.config.autoIndex,
        `the source Collection's mode`,
      ).toBe(sourceConfig.mode)
      expect(
        source.collection.config.defaultIndexType,
        `the source Collection's constructor`,
      ).toBe(sourceConfig.constructor)
      expect(
        source.collection.indexes.size,
        `the source Collection's index count`,
      ).toBe(sourceConfig.indexes)
    })
    // The history's own record that it entered the checkpoint its premise
    // declares (a premise of the grammar, not a promise of the hook).
    expect(
      [...observedStates],
      `${driver.name}/${label} admission checkpoint`,
    ).toEqual([requiredState])
  })
  return [requiredState, ...reached]
}

// Owns no production entry in packages/db: this module checks the public
// observations that each framework driver passes it, so each framework's
// conformance oracle file passes the hook it judges as `owns`.
