import fc from 'fast-check'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { oracleProperty } from '../oracle-config.js'
import { differs, pass } from '../oracle-property.js'
import {
  BUCKETS,
  Driver,
  withCleanup,
} from './bucket-facade-rollback-support.js'
import type { Row } from './bucket-facade-rollback-support.js'
import type { Collection } from '../../src/collection/index.js'

/**
 * Index registration during preparation can invalidate a participant already
 * visited in that pass. Coherent publication requires reconciling every newly
 * registered index before installing any participant. Retained index handles
 * and public rows keep the prior snapshot until installation, then every
 * subscriber reads the complete new snapshot.
 *
 * The model is the authored one-row relation, independent of the refresh loop.
 * Histories add a chain of late registrations from later to earlier facades.
 * Each link registers at most once. Two to four participants and one to three
 * links distinguish one-pass preparation from convergence without depending on
 * a specific count of production refresh calls.
 */
export function registerFacadePreparation() {
  type History = { participants: number; links: number; value: number }
  const law = `An atomic facade publication reconciles every newly registered index before installation, retaining the old public snapshot until all rows and indexes can publish together.`
  const cut = `atomic index registration snapshots`
  const state = (links: number) =>
    `a late index starts ${links} registration links`
  oracleProperty({
    id: `bucket-facade.atomic-index-registration`,
    law: {
      statement: law,
      authority: `ARCHITECTURE.md, Coherent publication, steps 4–6 and index preparation: recheck eligibility, reconcile newly registered indexes, install every participant, then deliver callbacks over the complete state.`,
      limits: `Two to four ordered facades with one row and retained BTree handles. After initial preparation, a new index on the last participant registers earlier indexes in a bounded chain. The same publication handle refreshes, installs and publishes; callbacks read all facade bases and retained equality lookups.`,
    },
    owns: [`src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        participants: fc.integer({ min: 2, max: 4 }),
        links: fc.integer({ min: 1, max: 3 }),
        value: fc.integer({ min: 1, max: 12 }),
      }),
      runs: 24,
      fixedSeeds: [20261130],
      states: [1, 2, 3].map(state),
      constructed: [1, 2, 3].map((links) => ({
        name: state(links),
        enters: [state(links)],
        build: (history: History): History => ({
          ...history,
          participants: 4,
          links,
        }),
      })),
    },
    model: ({ participants, links, value }) => {
      const count = Math.min(links, participants - 1) + 1
      const snapshot = (published: boolean) => ({
        values: Array.from({ length: participants }, () =>
          published ? value : 0,
        ),
        retained: Array.from({ length: participants }, () => ({
          prior: published ? [] : [1],
          proposed: published ? [1] : [],
        })),
        late: Array.from({ length: count }, () => ({
          prior: published ? [] : [1],
          proposed: published ? [1] : [],
        })),
      })
      return {
        error: null,
        refreshed: true,
        prepared: snapshot(false),
        published: snapshot(true),
        callbacks: Array.from({ length: participants }, () => snapshot(true)),
      }
    },
    driver: ({ participants, links, value }, observe) => {
      const driver = new Driver()
      const stops: Array<() => void> = []
      return withCleanup(
        () => {
          const buckets = BUCKETS.slice(0, participants)
          driver.send(
            buckets.flatMap((bucket) => [
              { type: `activate` as const, bucket },
              { type: `insert` as const, bucket, id: 1, v: 0, rank: 0 },
            ]),
          )
          driver.adapter.flush().publish()
          const facades = buckets.map(
            (bucket) => driver.entry(bucket)!.collection,
          )
          const retained = facades.map((facade) =>
            facade.createIndex((row) => row.v, { indexType: BTreeIndex }),
          )
          const late: Array<
            ReturnType<Collection<Row, number>[`createIndex`]>
          > = []
          const snapshot = () => ({
            values: facades.map((facade) => facade.base.get(1)?.v),
            retained: retained.map((index) => ({
              prior: [...index.equalityLookup(0)],
              proposed: [...index.equalityLookup(value)],
            })),
            late: late.map((index) => ({
              prior: [...index.equalityLookup(0)],
              proposed: [...index.equalityLookup(value)],
            })),
          })
          const callbacks: Array<ReturnType<typeof snapshot>> = []
          for (const facade of facades) {
            const subscription = facade.subscribeChanges(
              () => {
                callbacks.push(snapshot())
              },
              { includeInitialState: false },
            )
            stops.push(() => subscription.unsubscribe())
          }
          const linkCount = Math.min(links, participants - 1)
          const registrations: Array<number> = []
          const register = (position: number, remaining: number) => {
            let added = false
            class RegisterEarlier extends BTreeIndex<number> {
              override update(key: number, previous: Row, next: Row) {
                super.update(key, previous, next)
                if (added || next.v !== value || remaining === 0) return
                added = true
                registrations.push(position - 1)
                register(position - 1, remaining - 1)
              }
            }
            late.push(
              facades[position]!.createIndex((row) => row.v, {
                indexType: RegisterEarlier,
              }),
            )
          }
          driver.send(
            buckets.map((bucket) => ({
              type: `update` as const,
              bucket,
              id: 1,
              v: value,
              rank: 0,
            })),
          )
          let error: string | null = null
          let refreshed: boolean | undefined
          let prepared: ReturnType<typeof snapshot> | undefined
          try {
            const publication = driver.adapter.flush(true, `root`)
            if (!publication) {
              observe(cut, { error: `no prepared publication` })
              return
            }
            register(participants - 1, linkCount)
            refreshed = publication.refresh()
            prepared = snapshot()
            observe(`late registrations reached`, {
              links: registrations.length,
              positions: registrations,
            })
            publication.install()
            publication.ready()
            publication.publish()
          } catch (thrown) {
            error = thrown instanceof Error ? thrown.message : String(thrown)
          }
          observe(cut, {
            error,
            refreshed,
            prepared,
            published: snapshot(),
            callbacks,
          })
        },
        async () => {
          for (const stop of stops) stop()
          await driver.cleanup()
        },
      )
    },
    reached: ({ participants, links }, trace) =>
      trace.some(({ checkpoint, value }) => {
        const actual = value as { links?: number; positions?: Array<number> }
        return (
          checkpoint === `late registrations reached` &&
          actual.links === Math.min(links, participants - 1) &&
          actual.positions?.[0] === participants - 2
        )
      })
        ? [state(Math.min(links, participants - 1))]
        : [],
    check: (_history, trace, expected) =>
      differs(
        cut,
        law,
        trace.find(({ checkpoint }) => checkpoint === cut)?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `a newly registered earlier index still reads the prior row`,
        law,
        history: { constructed: state(3) },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === cut
              ? {
                  ...entry,
                  value: { ...(entry.value as object), published: null },
                }
              : entry,
          ),
      },
    ],
  })

  /**
   * Persistence can already hold a required facade, or an earlier participant's
   * index can start that hold during preparation. Both schedules owe the same
   * public snapshot: no graph row or index installs until every queue is ready.
   * A blocked attempt releases its private preparations, so settling the hold
   * alone cannot leak a prefix. The retry then publishes both graph rows once.
   * The user's own held row has a separate lifetime; reads here select graph
   * key 1 and change callbacks record only that key.
   */
  const blockedLaw = `A persisting required facade blocks the whole atomic facade publication, discards private work from the blocked attempt, and allows one complete publication after settlement.`
  const holdCuts = [
    `before preparation`,
    `during preparation`,
    `after preparation`,
  ] as const
  type BlockedHistory = {
    hold: (typeof holdCuts)[number]
    value: number
    creates: boolean
  }
  const blockedCut = `blocked facade preparation snapshots`
  const createdState = `a blocked attempt created a new facade`
  oracleProperty({
    id: `bucket-facade.blocked-preparation`,
    law: {
      statement: blockedLaw,
      authority: `ARCHITECTURE.md, Coherent publication: application waits for all required Collection queues; an index can start persistence during preparation; recheck eligibility before installation; deliver readiness to every newly activated facade the graph still owns.`,
      limits: `Two established ordered facades, optionally one newly activated facade, and one authored persisting transaction. Persistence starts before, during, or after preparation. Public rows and index reads select the established graph-owned row; the independent transaction's own row and events retain their own lifetime. The newly published facade's readiness and row are checked after retry.`,
    },
    owns: [`src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        hold: fc.constantFrom(...holdCuts),
        value: fc.integer({ min: 1, max: 12 }),
        creates: fc.boolean(),
      }),
      runs: 24,
      fixedSeeds: [20261130],
      states: [...holdCuts, createdState],
      constructed: holdCuts.map((hold) => ({
        name: hold,
        enters: [hold, createdState],
        build: (history: BlockedHistory): BlockedHistory => ({
          ...history,
          hold,
          creates: true,
        }),
      })),
    },
    model: ({ value, creates }) => {
      const snapshot = (published: boolean) => ({
        values: [published ? value : 0, published ? value : 0],
        indexes: [0, 1].map(() => ({
          prior: published ? [] : [1],
          proposed: published ? [1] : [],
        })),
      })
      return {
        error: null,
        blocked: true,
        whileHeld: snapshot(false),
        afterSettlement: snapshot(false),
        published: snapshot(true),
        callbacks: [snapshot(true), snapshot(true)],
        newFacade: creates ? { status: `ready`, value } : null,
      }
    },
    driver: async ({ hold, value, creates }, observe) => {
      const driver = new Driver()
      const stops: Array<() => void> = []
      let settle: (() => Promise<void>) | undefined
      let started = false
      await withCleanup(
        async () => {
          driver.send(
            BUCKETS.slice(0, 2).flatMap((bucket) => [
              { type: `activate` as const, bucket },
              { type: `insert` as const, bucket, id: 1, v: 0, rank: 0 },
            ]),
          )
          driver.adapter.flush().publish()
          const facades = BUCKETS.slice(0, 2).map(
            (bucket) => driver.entry(bucket)!.collection,
          )
          const start = () => {
            started = true
            settle = driver.hold(
              hold === `before preparation` ? BUCKETS[0] : BUCKETS[1],
            )
            const blocked =
              facades[
                hold === `before preparation` ? 0 : 1
              ]!._state.willDeferSyncApplication()
            observe(`required facade persists`, { hold, blocked })
          }
          class HoldLater extends BTreeIndex<number> {
            override update(key: number, previous: Row, next: Row) {
              super.update(key, previous, next)
              if (hold === `during preparation` && !started && next.v === value)
                start()
            }
          }
          const indexes = facades.map((facade, index) =>
            facade.createIndex((row) => row.v, {
              indexType: index === 0 ? HoldLater : BTreeIndex,
            }),
          )
          const snapshot = () => ({
            values: facades.map((facade) => facade.get(1)?.v),
            indexes: indexes.map((index) => ({
              prior: [...index.equalityLookup(0)].filter((key) => key === 1),
              proposed: [...index.equalityLookup(value)].filter(
                (key) => key === 1,
              ),
            })),
          })
          const callbacks: Array<ReturnType<typeof snapshot>> = []
          for (const facade of facades) {
            const subscription = facade.subscribeChanges(
              (messages) => {
                if (messages.some(({ key }) => key === 1))
                  callbacks.push(snapshot())
              },
              { includeInitialState: false },
            )
            stops.push(() => subscription.unsubscribe())
          }
          if (hold === `before preparation`) start()
          driver.send(
            BUCKETS.slice(0, 2).map((bucket) => ({
              type: `update` as const,
              bucket,
              id: 1,
              v: value,
              rank: 0,
            })),
          )
          let error: string | null = null
          let blocked = false
          let whileHeld: ReturnType<typeof snapshot> | undefined
          let afterSettlement: ReturnType<typeof snapshot> | undefined
          if (creates)
            driver.send([
              { type: `activate`, bucket: BUCKETS[2] },
              { type: `insert`, bucket: BUCKETS[2], id: 1, v: value, rank: 0 },
            ])
          try {
            const created = driver.recordCreated()
            const attempt = driver.adapter.flush(true, `root`)
            if (hold === `after preparation`) {
              start()
              blocked = attempt?.refresh() === false
            } else blocked = attempt === undefined
            if (attempt) attempt.rollback()
            driver.restoreGetEntry()
            observe(createdState, { count: created.length, blocked })
            whileHeld = snapshot()
            await settle?.()
            settle = undefined
            afterSettlement = snapshot()
            const publication = driver.adapter.flush(true, `root`)
            if (!publication) {
              observe(blockedCut, { error: `retry remains blocked` })
              return
            }
            publication.install()
            publication.ready()
            publication.publish()
          } catch (thrown) {
            error = thrown instanceof Error ? thrown.message : String(thrown)
          }
          observe(blockedCut, {
            error,
            blocked,
            whileHeld,
            afterSettlement,
            published: snapshot(),
            callbacks,
            newFacade: creates
              ? {
                  status: driver.entry(BUCKETS[2])?.collection.status,
                  value: driver.entry(BUCKETS[2])?.collection.get(1)?.v,
                }
              : null,
          })
        },
        async () => {
          driver.restoreGetEntry()
          for (const stop of stops) stop()
          await settle?.()
          await driver.cleanup()
        },
      )
    },
    reached: ({ hold }, trace) => {
      const states: Array<string> = []
      if (
        trace.some(({ checkpoint, value }) => {
          const actual = value as { hold?: string; blocked?: boolean }
          return (
            checkpoint === `required facade persists` &&
            actual.hold === hold &&
            actual.blocked === true
          )
        })
      )
        states.push(hold)
      if (
        trace.some(({ checkpoint, value }) => {
          const actual = value as { count?: number; blocked?: boolean }
          return (
            checkpoint === createdState &&
            (actual.count ?? 0) > 0 &&
            actual.blocked === true
          )
        })
      )
        states.push(createdState)
      return states
    },
    check: (_history, trace, expected) =>
      differs(
        blockedCut,
        blockedLaw,
        trace.find(({ checkpoint }) => checkpoint === blockedCut)?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `settling a hold exposes an uncommitted graph prefix`,
        law: blockedLaw,
        history: { constructed: `during preparation` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === blockedCut
              ? {
                  ...entry,
                  value: { ...(entry.value as object), afterSettlement: null },
                }
              : entry,
          ),
      },
    ],
  })

  /**
   * prepareChanges has a real nested unwind: a declined application rolls its
   * publication back, and its catch rolls back again if that first undo threw.
   * New graph output between flush and rollback is the architecture's explicit
   * contradictory-signal case. Supplying it from canApply makes the first undo
   * throw code 235. The failed offer still owes its prior public snapshot and
   * original invariant error, with no successful publication. The work bound
   * judges repeated undo in this actual catch path; it adds no general rule for
   * arbitrary calls on a terminal handle. This offer is not resumed.
   */
  const unwindLaw = `A contradictory graph delivery during offer rejection preserves the prior public snapshot and original invariant failure while the caller unwinds.`
  type UnwindHistory = {
    participants: number
    value: number
    mode: `development` | `production`
  }
  const modes = [`development`, `production`] as const
  const unwindCut = `rejected offer unwind`
  oracleProperty({
    id: `bucket-facade.rejected-offer-unwind`,
    law: {
      statement: unwindLaw,
      authority: `ARCHITECTURE.md, Coherent publication's graph-output-between-flush-and-rollback invariant and pre-acceptance rejection; BucketFacadeAdapter.prepareChanges's declined-application and catch cleanup paths.`,
      limits: `Two to four established facades. A canApply collaborator supplies the explicitly forbidden new graph output, then declines application. Public rows, retained index membership, event silence and invariant code 235 are observed when the rejected offer throws. The invalid offer is not retried; standalone newer-output preservation remains covered by publication-lifecycle.`,
    },
    owns: [
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.offerPendingChanges`,
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.prepareChanges`,
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        participants: fc.integer({ min: 2, max: 4 }),
        value: fc.integer({ min: 1, max: 12 }),
        mode: fc.constantFrom(...modes),
      }),
      runs: 24,
      fixedSeeds: [20261130],
      states: modes,
      constructed: modes.map((mode) => ({
        name: mode,
        enters: [mode],
        build: (history: UnwindHistory): UnwindHistory => ({
          ...history,
          mode,
        }),
      })),
    },
    model: ({ participants, mode }) => ({
      error:
        mode === `production`
          ? `TanStack DB error 235: https://tanstack.com/db/latest/docs/errors#error-235`
          : `Bucket facade received graph output between a flush and its rollback`,
      values: Array.from({ length: participants }, () => 0),
      indexes: Array.from({ length: participants }, () => [1]),
      events: 0,
    }),
    driver: ({ participants, value, mode }, observe) => {
      const driver = new Driver()
      const stops: Array<() => void> = []
      return withCleanup(
        () => {
          const buckets = BUCKETS.slice(0, participants)
          driver.send(
            buckets.flatMap((bucket) => [
              { type: `activate` as const, bucket },
              { type: `insert` as const, bucket, id: 1, v: 0, rank: 0 },
            ]),
          )
          driver.adapter.flush().publish()
          const facades = buckets.map(
            (bucket) => driver.entry(bucket)!.collection,
          )
          const indexes = facades.map((facade) =>
            facade.createIndex((row) => row.v, { indexType: BTreeIndex }),
          )
          let events = 0
          for (const facade of facades) {
            const subscription = facade.subscribeChanges(
              (changes) => {
                events += changes.length
              },
              { includeInitialState: false },
            )
            stops.push(() => subscription.unsubscribe())
          }
          driver.send([
            { type: `update`, bucket: buckets[0]!, id: 1, v: value, rank: 0 },
          ])
          const offered = driver.adapter.offerPendingChanges()
          const previousMode = process.env.NODE_ENV
          let error: string | null = null
          try {
            process.env.NODE_ENV = mode
            offered.stage(
              false,
              () => {},
              () => {
                driver.send([
                  {
                    type: `update`,
                    bucket: buckets.at(-1)!,
                    id: 1,
                    v: value + 1,
                    rank: 0,
                  },
                ])
                observe(`declined after graph output`, {
                  mode,
                  pending: driver.adapter.hasPendingChanges(),
                  prior: facades.every((facade) => facade.base.get(1)?.v === 0),
                })
                return false
              },
            )
          } catch (thrown) {
            error = thrown instanceof Error ? thrown.message : String(thrown)
          } finally {
            if (previousMode === undefined) delete process.env.NODE_ENV
            else process.env.NODE_ENV = previousMode
          }
          observe(unwindCut, {
            error,
            values: facades.map((facade) => facade.base.get(1)?.v),
            indexes: indexes.map((index) => [...index.equalityLookup(0)]),
            events,
          })
        },
        async () => {
          for (const stop of stops) stop()
          await driver.cleanup()
        },
      )
    },
    reached: ({ mode }, trace) =>
      trace.some(({ checkpoint, value }) => {
        const actual = value as {
          mode?: string
          pending?: boolean
          prior?: boolean
        }
        return (
          checkpoint === `declined after graph output` &&
          actual.mode === mode &&
          actual.pending === true &&
          actual.prior === true
        )
      })
        ? [mode]
        : [],
    check: (_history, trace, expected) =>
      differs(
        unwindCut,
        unwindLaw,
        trace.find(({ checkpoint }) => checkpoint === unwindCut)?.value,
        expected,
      ) ?? pass,
    calibrations: [
      {
        name: `offer rejection exposes a prepared row`,
        law: unwindLaw,
        history: { constructed: `development` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === unwindCut
              ? { ...entry, value: { ...(entry.value as object), values: [] } }
              : entry,
          ),
      },
    ],
  })
}
