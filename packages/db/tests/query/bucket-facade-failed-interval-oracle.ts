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

/**
 * A failed Collection does not end a bucket's published active interval.
 * Only publication of its last route departure does that. Re-resolving the
 * same still-active bucket therefore gives the original crashed Collection;
 * after a published departure a later active interval gives a new one.
 * ARCHITECTURE.md, Nested materialization and Coherent publication, supply
 * both the stable identity law and independent child-only publication rule.
 *
 * The interval model uses only the source route schedule. It deliberately
 * knows nothing about the adapter's queued failure or retirement flags.
 * A retained parent field cannot expose every identity failure: the driver
 * also calls the adapter's public resolve boundary as a new parent would.
 */
export function registerFailedFacadeIntervals() {
  const law = `A failed facade keeps its identity while its active interval continues; a published last-route departure gives a later interval a fresh facade, and independent output can publish.`
  const schedules = [
    `absent activity`,
    `zero activity`,
    `published retirement`,
    `private return`,
  ] as const
  type History = {
    schedule: (typeof schedules)[number]
    value: number
    rootProbe: boolean
  }
  const cut = `failed facade interval publications`
  oracleProperty({
    id: `bucket-facade.failed-active-intervals`,
    law: {
      statement: law,
      authority: `ARCHITECTURE.md, Nested materialization (one stable facade per active bucket and a new facade after published retirement) and Coherent publication (terminal failed writes preserve their cause; independent child-only output can still publish).`,
      limits: `One terminally failed facade, one healthy facade, and two independent publications. The route stays active, makes a zero-net private round trip, retires publicly, or returns before retirement publishes. Identity is observed through the adapter resolve boundary and each returned Collection's public status and rows.`,
    },
    owns: [`src/query/live/bucket-facade-adapter.ts`],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        schedule: fc.constantFrom(...schedules),
        value: fc.integer({ min: 1, max: 12 }),
        rootProbe: fc.boolean(),
      }),
      runs: 24,
      fixedSeeds: [20261130],
      states: schedules,
      constructed: schedules.map((schedule) => ({
        name: schedule,
        enters: [schedule],
        build: (history: History): History => ({
          ...history,
          schedule,
          rootProbe: true,
        }),
      })),
    },
    model: ({ schedule, value, rootProbe }) => {
      const fresh = schedule === `published retirement`
      const interval = {
        identity: fresh ? `fresh` : `retained`,
        status: fresh ? `ready` : `crashed`,
        rows: fresh ? [] : [[1, 0]],
      }
      return {
        firstFailure: true,
        repeatedFailure: true,
        rootFailure: rootProbe ? true : null,
        firstIndependentError: null,
        firstInterval: interval,
        secondIndependentError: null,
        secondInterval: interval,
        healthy: [[1, value + 1]],
      }
    },
    driver: ({ schedule, value, rootProbe }, observe) => {
      const driver = new Driver()
      const failedBucket = BUCKETS[0]
      const healthyBucket = BUCKETS[1]
      const fault = new Error(`failed facade removal`)
      return withCleanup(
        () => {
          driver.send(
            [failedBucket, healthyBucket].flatMap((bucket) => [
              { type: `activate` as const, bucket },
              { type: `insert` as const, bucket, id: 1, v: 0, rank: 0 },
            ]),
          )
          driver.adapter.flush().publish()
          const failed = driver.entry(failedBucket)!.collection
          const healthy = driver.entry(healthyBucket)!.collection
          class RejectRemoval extends BTreeIndex<number> {
            override remove(key: number, _row: Row) {
              if (key === 1) throw fault
            }
          }
          failed.createIndex((row) => row.v, { indexType: RejectRemoval })
          const reject = () => {
            try {
              driver.adapter.flush().publish()
              return false
            } catch (error) {
              return error === fault
            }
          }
          driver.send([{ type: `delete`, bucket: failedBucket, id: 1 }])
          const firstFailure = reject()
          if (
            schedule === `published retirement` ||
            schedule === `private return`
          ) {
            driver.send([{ type: `retire`, bucket: failedBucket }])
          } else {
            if (schedule === `zero activity`)
              driver.send([
                { type: `retire`, bucket: failedBucket },
                { type: `activate`, bucket: failedBucket },
              ])
            driver.send([
              {
                type: `insert`,
                bucket: failedBucket,
                id: 2,
                v: value,
                rank: 0,
              },
            ])
          }
          const { pending } = driver.adapter as unknown as {
            pending: { activity: Map<string, Map<string, number>> }
          }
          const rejectedActivity = pending.activity
            .get(`children`)
            ?.get(failedBucket)
          // A root preparation depends on every required failed predecessor,
          // even before acceptance. Rejecting it cannot consume the failed
          // bucket's pending child-only output on behalf of another caller.
          let rootFailure: boolean | null = null
          if (rootProbe) {
            rootFailure = false
            try {
              driver.adapter.flush(true, `root`)
            } catch (error) {
              rootFailure = error === fault
            }
          }
          const repeatedFailure = reject()
          if (schedule === `private return`)
            driver.send([{ type: `activate`, bucket: failedBucket }])
          observe(`failed interval schedule reached`, {
            schedule,
            firstFailure,
            repeatedFailure,
            rootFailure,
            rejectedActivity,
            crashed: failed.status === `crashed`,
          })
          driver.send([
            { type: `update`, bucket: healthyBucket, id: 1, v: value, rank: 0 },
          ])
          const publish = () => {
            try {
              driver.adapter.flush().publish()
              return null
            } catch (error) {
              return error === fault
                ? `original failure`
                : error instanceof Error
                  ? error.message
                  : String(error)
            }
          }
          const firstIndependentError = publish()
          if (schedule === `published retirement`) {
            driver.send([{ type: `activate`, bucket: failedBucket }])
            const activationError = publish()
            if (activationError !== null) {
              observe(cut, { activationError })
              return
            }
          }
          const interval = () => {
            const current = driver.resolvePrivateFacade(failedBucket)
            return {
              identity: current === failed ? `retained` : `fresh`,
              status: current.status,
              rows: current.toArray.map(({ id, v }) => [id, v]),
            }
          }
          const firstInterval = interval()
          driver.send([
            {
              type: `update`,
              bucket: healthyBucket,
              id: 1,
              v: value + 1,
              rank: 0,
            },
          ])
          const secondIndependentError = publish()
          observe(cut, {
            firstFailure,
            repeatedFailure,
            rootFailure,
            firstIndependentError,
            firstInterval,
            secondIndependentError,
            secondInterval: interval(),
            healthy: healthy.toArray.map(({ id, v }) => [id, v]),
          })
        },
        () => driver.cleanup(),
      )
    },
    reached: ({ schedule }, trace) =>
      trace.some(({ checkpoint, value }) => {
        const actual = value as {
          schedule?: string
          firstFailure?: boolean
          repeatedFailure?: boolean
          rejectedActivity?: number
          crashed?: boolean
        }
        const expectedActivity =
          schedule === `absent activity`
            ? undefined
            : schedule === `zero activity`
              ? 0
              : -1
        return (
          checkpoint === `failed interval schedule reached` &&
          actual.schedule === schedule &&
          actual.firstFailure === true &&
          actual.repeatedFailure === true &&
          actual.crashed === true &&
          actual.rejectedActivity === expectedActivity
        )
      })
        ? [schedule]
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
        name: `a private return silently replaces the crashed facade`,
        law,
        history: { constructed: `private return` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === cut
              ? {
                  ...entry,
                  value: { ...(entry.value as object), firstInterval: null },
                }
              : entry,
          ),
      },
    ],
  })
}
