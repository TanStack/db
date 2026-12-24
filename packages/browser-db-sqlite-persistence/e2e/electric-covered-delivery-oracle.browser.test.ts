// @vitest-environment node
/**
 * This oracle owns, for two eager Electric tabs over Chromium OPFS with real
 * PostgreSQL and Electric, the promise that an exact covered HTTP delivery
 * keeps the certified result and the base its next partial update needs,
 * checked on both tabs' rows, SQLite and pending waits. It owns
 * `src/browser-persistence.ts`, `src/browser-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * a covered HTTP delivery, then the next valid partial update // → applies on the peer's rows with the retained fields, also while the peer's notice is held
 * an invalid successor at the established position            // → publishes none of its batch and fails its pending and later waits
 * an obsolete notice, then a cold reopen                      // → the valid result survives
 * ```
 *
 * An exact covered Electric delivery does not retire the current source or
 * lose the base required by its next partial update. The later update applies
 * on the peer's rows even while that peer's notification is held. An invalid
 * successor at the established position instead rejects the whole batch.
 * This receiver exercises untagged eager HTTP on Chromium OPFS with real
 * PostgreSQL, Electric, and two Browser coordinators.
 */
import { fc } from '@fast-check/vitest'
import { afterAll, beforeAll } from 'vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import {
  sourceHeadViolation,
  sourcePublicationViolation,
  sourceSubscriberViolation,
} from '../tests/electric-convergence-oracle'
import { recordCoveredDelivery } from './electric-covered-delivery-driver'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/electric-source-prefix.opfs.html?receiver`,
    ready: `electricSourcePrefixReceiverReady`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

const operation = [`insert`, `update`] as const
const successor = [`valid`, `invalid`] as const
const states = operation.flatMap((change) =>
  successor.map((next) => ({
    name: `covered ${change} with a held peer notice before ${next === `valid` ? `a valid` : `an invalid`} successor`,
    change,
    next,
  })),
)
const input = fc.record({
  operation: fc.noShrink(fc.constantFrom(...operation)),
  successor: fc.noShrink(fc.constantFrom(...successor)),
  label: fc.string({ minLength: 1, maxLength: 5 }),
  retained: fc.string({ minLength: 1, maxLength: 5 }),
})
type History = typeof input extends fc.Arbitrary<infer Value> ? Value : never
type Observation = Awaited<ReturnType<typeof recordCoveredDelivery>>

oracleProperty({
  id: `browser.electric-covered-delivery.postgres-opfs`,
  law: {
    statement: `A covered HTTP delivery across two eager tabs preserves the certified result and the next valid partial update applies with the retained fields. An invalid batch at the established position publishes none of its writes and fails its pending and later waits. The valid result survives an obsolete notice and a cold reopen.`,
    authority: `November 25 #2209 source publication decision and Electric collection cleanup and resume safety.`,
    limits: `One untagged eager HTTP shape, one durable Collection, real Chromium OPFS and Electric over PostgreSQL. Each held write arrives in its completing response. The interleaved receiver exercises split responses. Only the invalid successor injects a provider fault.`,
  },
  owns: [
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  histories: {
    arbitrary: input,
    runs: 3,
    fixedSeeds: [2209],
    states: states.map(({ name }) => name),
    constructed: states.map(({ name, change, next }) => ({
      name,
      enters: [name],
      build: (history: History) => ({
        ...history,
        operation: change,
        successor: next,
      }),
    })),
  },
  // Fold the authored SQL operations. In the invalid history the SQL row is
  // offered alongside an unknown partial update, so none of that batch applies.
  model: ({ operation: change, successor: next, label, retained }) => {
    const anchor = { id: `anchor`, label: `anchor`, extra: `anchor` }
    const initial = { id: `target`, label: `initial`, extra: `initial` }
    const target = { id: `target`, label: `peer:${label}`, extra: retained }
    const updated = {
      ...target,
      label: next === `valid` ? `successor:${label}` : `must not publish`,
    }
    return {
      established: change === `insert` ? [anchor] : [anchor, initial],
      peer: [anchor, target],
      advanced: [anchor, updated],
      afterNotice: [{ ...anchor, label: `after notice` }, updated],
      coveredWrite: { operation: change, values: target },
      successorWrite: {
        operation: `update`,
        values: { id: updated.id, label: updated.label },
      },
    }
  },
  driver: async (history, observe) => {
    if (!browser) throw new Error(`Electric receiving browser did not start`)
    const { browserErrors, ...result } = await browser.captureFreshHistory(
      (page) => recordCoveredDelivery(page, history),
    )
    observe(`delivery`, {
      ...result,
      cleanupErrors: [...result.cleanupErrors, ...browserErrors],
    })
  },
  reached: (history, trace) => {
    const result = trace[0]?.value as Observation | undefined
    const state = states.find(
      ({ change, next }) =>
        change === history.operation && next === history.successor,
    )
    return state &&
      result?.resumed &&
      result.covered.held &&
      result.covered.before.continuedAtExpected &&
      result.covered.writes.some(
        ({ operation }) => operation === history.operation,
      ) &&
      (result.successor?.writes.length ?? 0) > 0 &&
      (history.successor === `valid` ||
        result.successor?.invalidWaits !== undefined)
      ? [state.name]
      : []
  },
  check: (history, trace, expected) => {
    const result = trace[0]?.value as Observation | undefined
    const fail = (checkpoint: string, difference: string) =>
      violation(checkpoint, difference, `covered Electric delivery`)
    if (!result) return fail(`setup`, `missing real-provider observation`)
    const { covered, successor: next } = result
    const sameWrite = (
      writes: typeof covered.writes,
      write: typeof expected.coveredWrite | typeof expected.successorWrite,
    ) => {
      if (writes.length !== 1 || writes[0]?.operation !== write.operation)
        return false
      const actual = writes[0].values
      return (
        Object.keys(actual).length === Object.keys(write.values).length &&
        Object.entries(write.values).every(
          ([key, value]) => actual[key] === value,
        )
      )
    }
    const established = sourcePublicationViolation(
      [expected.established],
      [
        result.established.rows,
        result.established.durableRows,
        covered.before.rows,
      ],
    )
    const peer = sourcePublicationViolation(
      [expected.peer],
      [covered.before.durableRows],
    )
    if (
      established ||
      peer ||
      !result.resumed ||
      !covered.held ||
      !covered.before.compatible ||
      !covered.before.continuedAtExpected ||
      !sameWrite(covered.writes, expected.coveredWrite)
    )
      return fail(
        `covered response held`,
        established ??
          peer ??
          `the exact provider callback did not match the durable position with its notice held`,
      )
    const coveredPublication =
      sourcePublicationViolation(
        [expected.established, expected.peer],
        [covered.after.rows],
      ) ??
      sourcePublicationViolation(
        [covered.after.rows],
        [covered.after.subscriberRows ?? []],
      ) ??
      sourcePublicationViolation([expected.peer], [covered.after.durableRows])
    if (
      covered.error ||
      coveredPublication ||
      !covered.after.compatible ||
      !covered.after.continuedAtExpected ||
      covered.after.error ||
      covered.after.sourceErrors.length ||
      result.fullSnapshotBeforeSuccessor
    )
      return fail(
        `covered response applied`,
        covered.error ??
          covered.after.error ??
          coveredPublication ??
          covered.after.sourceErrors[0] ??
          `the covered response changed or abandoned the established continuation`,
      )
    if (
      !next ||
      !sameWrite(next.writes, expected.successorWrite) ||
      !next.startsAtCovered
    )
      return fail(
        `successor delivered`,
        result.progressError ??
          `the successor did not extend the certified position`,
      )
    const settled = next.after
    const allowed = [expected.established, expected.peer]
    if (history.successor === `invalid`) {
      const difference =
        sourcePublicationViolation([expected.peer], [settled.durableRows]) ??
        sourcePublicationViolation(allowed, [
          covered.after.rows,
          settled.rows,
        ]) ??
        sourcePublicationViolation(
          [settled.rows],
          [settled.subscriberRows ?? []],
        ) ??
        sourceSubscriberViolation(allowed, settled.publications)
      if (
        difference ||
        settled.status !== `ready` ||
        !settled.reset ||
        !settled.error?.includes(`unseen row`) ||
        next.invalidWaits?.length !== 4 ||
        next.invalidWaits.some((error) => error !== settled.error)
      )
        return fail(`invalid successor`, difference ?? JSON.stringify(next))
    } else {
      allowed.push(expected.advanced, expected.afterNotice)
      const compare = (
        state: NonNullable<Observation[`afterRelease`]>,
        rows: typeof expected.peer,
        hasSubscriber: boolean,
      ) =>
        state.sourceErrors[0] ??
        sourceHeadViolation(rows, {
          durableRows: state.durableRows,
          tabs: [state],
        }) ??
        (hasSubscriber
          ? sourcePublicationViolation([rows], [state.subscriberRows ?? []])
          : undefined) ??
        sourceSubscriberViolation(allowed, state.publications) ??
        (!state.compatible || !state.continuedAtExpected
          ? `missing certified source position`
          : undefined)
      const difference = next.error ?? compare(settled, expected.advanced, true)
      if (difference) return fail(`successor applied`, difference)
      const released = result.afterRelease
      if (!result.released || !released)
        return fail(
          `obsolete notice`,
          result.progressError ?? `the obsolete notice was never released`,
        )
      const afterNotice = compare(released, expected.afterNotice, true)
      if (afterNotice) return fail(`obsolete notice`, afterNotice)
      const reopened = result.reopened
      if (!reopened || !result.reopenedAtHead || !result.reopenedFromCache)
        return fail(
          `cold reopen`,
          result.progressError ??
            `a fresh tab did not use the certified cache and an empty response from its position`,
        )
      const cold = compare(reopened, expected.afterNotice, false)
      if (cold) return fail(`cold reopen`, cold)
    }
    if (result.cleanupErrors.length)
      return fail(`cleanup`, result.cleanupErrors.join(`\n`))
    return pass
  },
  calibrations: [
    {
      name: `the generated history never holds the targeted notice`,
      law: `covered Electric delivery`,
      history: {
        constructed: `covered insert with a held peer notice before a valid successor`,
      },
      corrupt: (trace) =>
        trace.map((entry) => {
          const result = entry.value as Observation
          return {
            ...entry,
            value: { ...result, covered: { ...result.covered, held: false } },
          }
        }),
    },
    {
      name: `a terminal covered failure prevents any successor delivery`,
      law: `covered Electric delivery`,
      history: {
        constructed: `covered insert with a held peer notice before a valid successor`,
      },
      corrupt: (trace) =>
        trace.map((entry) => {
          const result = entry.value as Observation
          return {
            ...entry,
            value: {
              ...result,
              covered: { ...result.covered, error: `covered source stopped` },
              successor: undefined,
            },
          }
        }),
    },
    {
      name: `a valid continuation reports a source error before recovering`,
      law: `covered Electric delivery`,
      history: {
        constructed: `covered insert with a held peer notice before a valid successor`,
      },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `delivery`) return entry
          const result = entry.value as Observation
          if (!result.successor) return entry
          return {
            ...entry,
            value: {
              ...result,
              successor: {
                ...result.successor,
                after: {
                  ...result.successor.after,
                  sourceErrors: [`transient source failure`],
                },
              },
            },
          }
        }),
    },
  ],
  timeout: 100_000,
})
