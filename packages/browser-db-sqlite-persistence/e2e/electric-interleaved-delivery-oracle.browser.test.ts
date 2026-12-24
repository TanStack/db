// @vitest-environment node
/**
 * This oracle owns, for an eager Electric Collection over Chromium OPFS with
 * real PostgreSQL and Electric, the promise that complete source results apply
 * in order, checked on raw publication and durable rows against rows read in
 * PostgreSQL. It owns `src/browser-persistence.ts`,
 * `src/browser-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * a delayed HTTP delivery            // → keeps the established source head
 * a delivery spanning that head      // → still applies its new writes
 * a successor with an invalid update // → publishes none of its batch and changes no durable row
 * recovery of missing peer notices   // → follows source publication order
 * ```
 *
 * An eager Electric Collection follows complete source results in order. A
 * delayed HTTP delivery preserves an established source head. A delivery
 * spanning that head still applies its new writes, and a rejected successor
 * changes neither the raw publication nor the durable rows.
 *
 * This property drives the same real PostgreSQL, Electric, and Chromium OPFS
 * histories as the Playwright receiving witness. The independent publication
 * comparison uses source rows read in PostgreSQL before and after the overlap.
 */
import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll } from 'vitest'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../../db/tests/oracle-assertion-adapter'
import { oracleProperty, violation } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import {
  journalGapSchedule,
  runInterleavedElectricPublication,
} from './electric-interleaved-delivery-driver'
import {
  peerDeletionSchedules,
  runElectricCoveredDeletion,
} from './electric-peer-deletion-driver'
import type { Observation } from '../../db/tests/oracle-property'

const entry = `/packages/browser-db-sqlite-persistence/e2e/electric-source-prefix.opfs.html`
let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `${entry}?receiver`,
    ready: `electricSourcePrefixReceiverReady`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

// The covered insert and update histories have their own receiver, with a
// separate valid/invalid successor dimension and a held peer notification.
const schedules = [
  `split stale`,
  `coalesced stale`,
  `forward overlap`,
  `partial update and delete before forward overlap`,
  `invalid partial update at the established position`,
  `held initial snapshot`,
  `held initial snapshot with forward overlap`,
  journalGapSchedule,
  ...peerDeletionSchedules,
] as const
const arbitrary = fc.record({
  schedule: fc.noShrink(fc.constantFrom(...schedules)),
  tag: fc.nat(999),
})
type History =
  typeof arbitrary extends fc.Arbitrary<infer Value> ? Value : never
type Observe = (checkpoint: string, value: unknown) => void
const receivingCheckpoint = `real receiving schedule`
const reachLaw = `ordered Electric receiving reach`

function comparePlaywright<T>(checkpoint: string, compare: () => T): T {
  try {
    return compare()
  } catch (error) {
    // Playwright's matcher errors have name Error. The callback contains only
    // the authored comparison, after the driver has recorded its inputs.
    if (error instanceof Error && `matcherResult` in error)
      rejectAt(checkpoint, error)
    throw error
  }
}

// Wrong-observation controls for calibrations only. Each changes what the
// real driver sees after the actual provider delivers, never a generated
// history: the lagging adapter omits its ordinary patch, or the lagging
// recovery request starts but its replacement never applies.
type ReceivingFault = {
  omitOrdinaryUpdate?: boolean
  missingLaggingRecovery?: boolean
}

const receive = (
  plan: { history: History },
  observe: Observe,
  fault: ReceivingFault = {},
) =>
  recordAssertionJudgment(
    `ordered eager Electric publication`,
    plan,
    observe,
    async () => {
      if (!browser) throw new Error(`Electric receiving browser did not start`)
      const { schedule, tag } = plan.history
      const { cuts, browserErrors, cleanupErrors } =
        await browser.captureFreshHistory(async (page) => {
          const url = new URL(entry, page.url()).href
          const input = { tag: String(tag) }
          const cuts =
            schedule === peerDeletionSchedules[0] ||
            schedule === peerDeletionSchedules[1]
              ? await runElectricCoveredDeletion(
                  page.context(),
                  url,
                  {
                    ...input,
                    schedule,
                    omitOrdinaryUpdate: fault.omitOrdinaryUpdate,
                  },
                  comparePlaywright,
                )
              : await runInterleavedElectricPublication(
                  page.context(),
                  url,
                  new URL(`/electric/v1/shape`, page.url()).href,
                  {
                    ...input,
                    schedule,
                    missingLaggingRecovery: fault.missingLaggingRecovery,
                  },
                  comparePlaywright,
                )
          return { cuts, cleanupErrors: [] }
        })
      if (browserErrors.length || cleanupErrors.length)
        throw new Error([...browserErrors, ...cleanupErrors].join(`\n`))
      observe(receivingCheckpoint, plan.history.schedule)
      for (const cut of cuts) observe(cut, true)
    },
  )

oracleProperty({
  id: `browser.electric-interleaved-source-publication.opfs`,
  law: {
    statement: `A delayed eager HTTP delivery preserves the established source head. Forward overlap applies its new writes. A successor with an invalid update publishes none of its batch. Recovering missing peer notices follows source publication order.`,
    authority: `November 25 #2209 source publication decision, Electric collection cleanup and resume safety, and October 30 raw Collection publication decision.`,
    limits: `One untagged eager shape over real PostgreSQL, Electric, and Chromium OPFS. The histories vary the delivery and startup cuts. Only the invalid successor injects a source fault.`,
  },
  owns: [
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  histories: {
    arbitrary,
    runs: 3,
    fixedSeeds: [2209],
    states: schedules,
    constructed: schedules.map((schedule) => ({
      name: schedule,
      enters: [schedule],
      build: (history: History) => ({ ...history, schedule }),
    })),
  },
  resolve: (history: History) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) => receive(plan, observe),
  check: (plan, trace, judgment) =>
    judgment.kind !== `pass` ||
    trace.some(
      ({ checkpoint, value }) =>
        checkpoint === receivingCheckpoint && value === plan.history.schedule,
    )
      ? judgment
      : violation(receivingCheckpoint, plan.history.schedule, reachLaw),
  reached: (plan, trace) =>
    trace.some(
      ({ checkpoint, value }) =>
        checkpoint === receivingCheckpoint && value === plan.history.schedule,
    )
      ? [plan.history.schedule]
      : [],
  calibrations: [
    ...schedules.map((schedule) => ({
      name: `missing real receiving evidence for ${schedule}`,
      law: reachLaw,
      history: { constructed: schedule },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== receivingCheckpoint),
    })),
    // The peer write matches the omitted update, so only the lagging
    // adapter's own publication can show that its ordinary patch is lost.
    {
      name: `an ordinary lagging update omitted behind a matching peer write`,
      law: `ordered eager Electric publication`,
      history: { constructed: peerDeletionSchedules[1] },
      driver: (plan: { history: History }, observe: Observe) =>
        receive(plan, observe, { omitOrdinaryUpdate: true }),
    },
    // A healthy survivor cannot stand in for a lagging recovery that starts
    // but never applies its replacement.
    ...([`coalesced stale`, `held initial snapshot`] as const).map(
      (schedule) => ({
        name: `a ${schedule} lagging recovery that never applies despite a healthy survivor`,
        law: `ordered eager Electric publication`,
        history: { constructed: schedule },
        driver: (plan: { history: History }, observe: Observe) =>
          receive(plan, observe, { missingLaggingRecovery: true }),
      }),
    ),
  ],
  timeout: 120_000,
})
