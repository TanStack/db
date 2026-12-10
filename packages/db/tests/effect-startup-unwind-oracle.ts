/**
 * # A failed Effect start releases ownership without a new source failure
 *
 * Failed construction preserves its original thrown error and releases every
 * source it acquired. An unload callback may synchronously clean a later source
 * whose admission failed, or reload an earlier admitted source that then
 * crashes. Those operations belong to resource teardown: neither can
 * deliver a new onSourceError callback to the already-retired Effect runner.
 * This is the existing cleanup owner's resource-retirement law, not a new
 * policy about when a healthy Effect first becomes ready.
 *
 * The receiver uses public createEffect, source sync callbacks, unloadSubset
 * and Collection.cleanup. It observes the creation outcome, source-error
 * callbacks after retirement, remaining ownership and cleanup settlement.
 * Initiating error delivery during admission is recorded but judged by the
 * source-health owner. No private runner
 * state or manually invoked source callback supplies the expected answer.
 * Provider protocols, asynchronous adapter cleanup and framework rendering
 * remain outside this controlled core receiver.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../src/collection/index.js'
import { createEffect } from '../src/query/effect.js'
import { eq } from '../src/query/builder/functions.js'
import { pass, violation } from './oracle-property.js'
import { withHistoryCleanup } from './optimistic-history-oracle.js'
import { captureHostRejections } from './source-health-host-support.js'
import { flushPromises } from './utils.js'
import type { Effect } from '../src/query/effect.js'
import type { Observation } from './oracle-property.js'

type Mode =
  | `failed startup with release cleanup`
  | `failed startup without release cleanup`
  | `healthy construction and disposal`
  | `failed last startup with middle reload`
  | `failed last startup without middle reload`
type Row = { id: number; tag: string }
type History = {
  mode: Mode
  firstId: number
  rowCount: number
  tag: string
  message: string
  middleMessage: string
}
type Plan = History & { requiredState: string }
type Creation =
  | { outcome: `returned`; disposed: boolean }
  | { outcome: `threw`; sameCause: boolean; message: string }
type CleanupOutcome = `not requested` | `pending` | `fulfilled` | `rejected`
type ReloadOutcome =
  | `not requested`
  | `pending`
  | `fulfilled`
  | { rejected: string; sameCause: boolean }
type UnwindCut = {
  creation: Creation
  retiredSourceErrors: Array<{ name: string; message: string }>
  rootOwners: number
  laterOwners: number
  acquisitionsReleased: boolean
  laterStatus: string
  releaseCleanup: CleanupOutcome
  hostErrors: number
  middle?: { owners: number; status: string; reload: ReloadOutcome }
}
const modes: ReadonlyArray<Mode> = [
  `failed startup with release cleanup`,
  `failed startup without release cleanup`,
  `healthy construction and disposal`,
  `failed last startup with middle reload`,
  `failed last startup without middle reload`,
]
const statement = `Failed Effect construction preserves its original error, releases its acquired source ownership, and delivers no new source-error callback when an unload cleans an unadmitted source or reloads an admitted source that crashes; healthy construction still disposes normally.`
const reachLaw = `Each startup-unwind construction reaches its real source admission and release schedule, including an acquired literal-true root lease, the configured last sync outcome, and any release-triggered public cleanup or middle-source reload before creation returns.`
const state = ({ mode }: Pick<History, `mode`>) => `Effect start: ${mode}`
const required = new WeakMap<History, string>()
const constructions = modes.flatMap((mode) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${state({ mode })}/${index}`,
    enters: [state({ mode })],
    build(sample: History): History {
      const history = { ...sample, mode }
      required.set(history, state({ mode }))
      return history
    },
  })),
)

/**
 * Root A always accepts a literal-true acquisition. Source B either starts
 * normally or throws the authored startup error before acquiring an Effect
 * owner. The target mode cleans B from A's unload callback. Removing that
 * overlap leaves the failed-start control; removing B's failure leaves the
 * healthy construction/disposal control. IDs, tags, error messages and zero
 * through two root rows vary independently. A rejected subset load is a
 * different schedule: this grammar throws from sync startup, before B has a
 * subscription. Public cleanup while B still has an active dependent is not
 * generated, because admission would reject it.
 *
 * The middle-source modes first admit an eager source between A and the last
 * throwing source. A's release optionally reloads that still-owned middle
 * source, whose second sync throws a distinct authored error. The original
 * last-source creation error stays primary; the explicit reload receives its
 * own rejection, but no retired Effect callback may report it. Omitting the
 * middle reload is the adjacent three-source control.
 */
export const effectStartupUnwind = {
  law: {
    statement,
    authority: `The existing cleanup owner's startup resource-retirement law; Effect.dispose's resource teardown and onSourceError lifetime; ARCHITECTURE.md normative laws 14 and 16; the failed-construction error-preservation contract exercised by effect.test.ts's startup-error teardown witness.`,
    limits: `One on-demand root with a literal-true acquisition, an eager last joined source, and optionally one eager admitted middle source. The last source either succeeds or throws during admission. Root release may clean the unowned last source, or reload the middle source whose second sync throws. Zero through two root rows, generated IDs/tags and separate startup/reload error messages. Checks primary creation-error identity, no source-error callback after retirement, ownership release, public operation settlement and passive Node rejection reports. Whether an initiating error is reported before release belongs to source-health. No asynchronous adapter cleanup, replay acquisition, ordered loader, provider or framework claim.`,
  },
  histories: {
    arbitrary: fc.record({
      mode: fc.constantFrom(...modes),
      firstId: fc.integer({ min: 1, max: 100 }),
      rowCount: fc.integer({ min: 0, max: 2 }),
      tag: fc.string({ maxLength: 16 }),
      message: fc.string({ maxLength: 24 }),
      middleMessage: fc.string({ maxLength: 24 }),
    }),
    runs: 30,
    fixedSeeds: [2326],
    states: modes.map((mode) => state({ mode })),
    constructed: constructions,
  },
  resolve(history: History): Plan {
    return {
      ...history,
      requiredState: required.get(history) ?? state(history),
    }
  },
  model(plan: Plan): UnwindCut {
    // A failed construction owns nothing afterward and keeps its initiating
    // error. Cleanup during its resource release cannot reopen that lifetime.
    // The healthy control obtains a handle, then public disposal releases it.
    const healthy = plan.mode === `healthy construction and disposal`
    const cleansLater = plan.mode === `failed startup with release cleanup`
    const hasMiddle =
      plan.mode === `failed last startup with middle reload` ||
      plan.mode === `failed last startup without middle reload`
    const reloadsMiddle = plan.mode === `failed last startup with middle reload`
    return {
      creation: healthy
        ? { outcome: `returned`, disposed: false }
        : { outcome: `threw`, sameCause: true, message: plan.message },
      retiredSourceErrors: [],
      rootOwners: 0,
      laterOwners: 0,
      acquisitionsReleased: true,
      laterStatus: healthy ? `ready` : cleansLater ? `cleaned-up` : `crashed`,
      releaseCleanup: cleansLater ? `fulfilled` : `not requested`,
      hostErrors: 0,
      ...(hasMiddle
        ? {
            middle: {
              owners: 0,
              status: reloadsMiddle ? `crashed` : `ready`,
              reload: reloadsMiddle
                ? { rejected: plan.middleMessage, sameCause: true }
                : (`not requested` as const),
            },
          }
        : {}),
    }
  },
  async driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const healthy = plan.mode === `healthy construction and disposal`
    const cleansLater = plan.mode === `failed startup with release cleanup`
    const hasMiddle =
      plan.mode === `failed last startup with middle reload` ||
      plan.mode === `failed last startup without middle reload`
    const reloadsMiddle = plan.mode === `failed last startup with middle reload`
    const failure = new Error(plan.message)
    const middleFailure = new Error(plan.middleMessage)
    const receipt = {
      rootLoads: 0,
      rootUnloads: 0,
      laterStarts: 0,
      laterThrew: false,
      creating: false,
      retiring: false,
      releaseDuringCreation: false,
      unownedAtCleanup: false,
      releaseCleanup: `not requested` as CleanupOutcome,
      healthyOwned: false,
      middleStarts: 0,
      middleThrew: false,
      middleOwnedDuringRelease: false,
      middleReload: `not requested` as ReloadOutcome,
    }
    const releaseCleanups: Array<Promise<void>> = []
    const sourceErrors: Array<{
      phase: `admission` | `retirement`
      name: string
      message: string
    }> = []
    let effect: Effect | undefined
    const later = createCollection<Row, number>({
      id: `effect-unwind-later-${plan.firstId}`,
      getKey: (row) => row.id,
      gcTime: 0,
      sync: {
        sync(params) {
          receipt.laterStarts++
          if (!healthy) {
            receipt.laterThrew = true
            throw failure
          }
          params.markReady()
        },
      },
    })
    const middle = hasMiddle
      ? createCollection<Row, number>({
          id: `effect-unwind-middle-${plan.firstId}`,
          getKey: (row) => row.id,
          gcTime: 0,
          sync: {
            sync(params) {
              receipt.middleStarts++
              if (receipt.middleStarts > 1) {
                receipt.middleThrew = true
                throw middleFailure
              }
              params.markReady()
            },
          },
        })
      : undefined
    const root = createCollection<Row, number>({
      id: `effect-unwind-root-${plan.firstId}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: 0,
      sync: {
        sync(params) {
          params.begin()
          for (let offset = 0; offset < plan.rowCount; offset++)
            params.write({
              type: `insert`,
              value: { id: plan.firstId + offset, tag: plan.tag },
            })
          params.commit()
          params.markReady()
          return {
            loadSubset() {
              receipt.rootLoads++
              return true
            },
            unloadSubset() {
              receipt.rootUnloads++
              if (receipt.creating && receipt.laterThrew) {
                receipt.releaseDuringCreation = true
                receipt.retiring = true
              }
              if (middle)
                receipt.middleOwnedDuringRelease = middle.subscribers.some(
                  ({ kind }) => kind === `effect`,
                )
              if (reloadsMiddle && middle) {
                receipt.middleReload = `pending`
                releaseCleanups.push(
                  middle.reload().then(
                    () => {
                      receipt.middleReload = `fulfilled`
                    },
                    (error: unknown) => {
                      receipt.middleReload = {
                        rejected:
                          error instanceof Error ? error.message : typeof error,
                        sameCause: error === middleFailure,
                      }
                    },
                  ),
                )
              }
              if (!cleansLater) return
              receipt.unownedAtCleanup =
                later.subscriberCount === 0 && later.subscribers.length === 0
              receipt.releaseCleanup = `pending`
              // Cleanup starts synchronously; its public Promise observes
              // final settlement without throwing from the unload callback.
              const cleanup = later.cleanup().then(
                () => {
                  receipt.releaseCleanup = `fulfilled`
                },
                () => {
                  receipt.releaseCleanup = `rejected`
                },
              )
              releaseCleanups.push(cleanup)
            },
          }
        },
      },
    })
    const host = captureHostRejections()
    let creation: Creation = {
      outcome: `threw`,
      sameCause: false,
      message: `creation did not run`,
    }
    await withHistoryCleanup(
      async () => {
        receipt.creating = true
        // Capture only the promised creation result. Source construction,
        // premise evaluation and fixture cleanup retain their own failures.
        try {
          effect = createEffect({
            query: (q) => {
              const query = q.from({ root })
              if (middle)
                return query
                  .leftJoin({ middle }, ({ root: row, middle: joined }) =>
                    eq(row.id, joined.id),
                  )
                  .leftJoin({ later }, ({ root: row, later: joined }) =>
                    eq(row.id, joined.id),
                  )
              return query.leftJoin({ later }, ({ root: row, later: joined }) =>
                eq(row.id, joined.id),
              )
            },
            onBatch() {},
            onSourceError(error) {
              sourceErrors.push({
                phase: receipt.retiring ? `retirement` : `admission`,
                name: error.name,
                message: error.message,
              })
            },
          })
          creation = { outcome: `returned`, disposed: effect.disposed }
          receipt.healthyOwned =
            root.subscribers.some(({ kind }) => kind === `effect`) &&
            later.subscribers.some(({ kind }) => kind === `effect`)
        } catch (error) {
          creation = {
            outcome: `threw`,
            sameCause: error === failure,
            message: error instanceof Error ? error.message : typeof error,
          }
        } finally {
          receipt.creating = false
        }
        receipt.retiring = true
        if (healthy) await effect?.dispose()
        await Promise.all(releaseCleanups)
        await flushPromises()
        const acquiredAndReleased =
          receipt.rootLoads > 0 && receipt.rootUnloads === receipt.rootLoads
        const reached =
          acquiredAndReleased &&
          receipt.laterStarts > 0 &&
          (!hasMiddle ||
            (receipt.middleStarts > 0 &&
              receipt.middleOwnedDuringRelease &&
              (reloadsMiddle
                ? receipt.middleThrew &&
                  typeof receipt.middleReload === `object` &&
                  receipt.middleReload.sameCause
                : !receipt.middleThrew &&
                  receipt.middleReload === `not requested`))) &&
          (healthy
            ? receipt.healthyOwned && !receipt.laterThrew
            : receipt.laterThrew &&
              receipt.releaseDuringCreation &&
              (!cleansLater ||
                (receipt.unownedAtCleanup &&
                  receipt.releaseCleanup === `fulfilled`)))
        if (reached) observe(`reach`, state(plan))
        observe(
          `source error deliveries`,
          sourceErrors.map((error) => ({ ...error })),
        )
        observe(`startup unwind settled`, {
          creation,
          retiredSourceErrors: sourceErrors
            .filter(({ phase: at }) => at === `retirement`)
            .map(({ name, message }) => ({ name, message })),
          rootOwners: root.subscriberCount,
          laterOwners: later.subscriberCount,
          acquisitionsReleased: acquiredAndReleased,
          laterStatus: later.status,
          releaseCleanup: receipt.releaseCleanup,
          hostErrors: host.errors.length,
          ...(middle
            ? {
                middle: {
                  owners: middle.subscriberCount,
                  status: middle.status,
                  reload: receipt.middleReload,
                },
              }
            : {}),
        } satisfies UnwindCut)
      },
      () => [
        () => host.restore(),
        () => effect?.dispose(),
        () => root.cleanup({ dependents: true }),
        () => middle?.cleanup({ dependents: true }),
        () => later.cleanup({ dependents: true }),
      ],
    )
  },
  check(plan: Plan, trace: ReadonlyArray<Observation>, expected: UnwindCut) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `startup unwind settled`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `startup unwind settled`,
        `Effect creation, teardown ownership or source-error delivery disagrees with the failed-construction lifetime.`,
        statement,
        { actual, expected },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === plan.requiredState,
      )
    )
      return violation(
        `startup unwind reach`,
        `The configured source admission, acquired lease and resource-release cleanup schedule were not reached.`,
        reachLaw,
      )
    return pass
  },
  calibrations: [
    ...constructions.map(({ name }) => ({
      name: `${name}: missing actual unwind reach`,
      law: reachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...modes.map((mode) => ({
      name: `${state({ mode })}: new source error after retirement`,
      law: statement,
      history: { constructed: `${state({ mode })}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `startup unwind settled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as UnwindCut),
                  retiredSourceErrors: [
                    { name: `Error`, message: `retired source` },
                  ],
                },
              }
            : entry,
        ),
    })),
    ...modes
      .filter((mode) => mode !== `healthy construction and disposal`)
      .map((mode) => ({
        name: `${state({ mode })}: replaced creation error`,
        law: statement,
        history: { constructed: `${state({ mode })}/0` },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `startup unwind settled`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UnwindCut),
                    creation: {
                      ...(entry.value as UnwindCut).creation,
                      sameCause: false,
                    },
                  },
                }
              : entry,
          ),
      })),
  ],
}
