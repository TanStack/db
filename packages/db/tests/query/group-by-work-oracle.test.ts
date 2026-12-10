import fc from 'fast-check'
import { differs, oracleProperty, pass, violation } from '../oracle-property.js'
import {
  asProductionError,
  errorViolation,
  isErrorObservation,
} from '../oracle-error-observation.js'
import { withOracleCleanup } from '../utils.js'
import {
  countIteratorSteps,
  createCommentCount,
  groupByCommitSteps,
} from './group-by-work-fixtures.js'
import type { Observation } from '../oracle-property.js'

/**
 * A single count change can be applied to one consolidated contribution.
 * Work therefore stays independent of group size when members contribute the
 * same representative key and count input. This is the grouped aggregate
 * work law in group-representative-exact-value.md and live/ARCHITECTURE.md.
 *
 * The model predicts counts by adding or removing one member at each cut.
 * The work judgment compares measured Map, Set and array iteration steps for
 * the same operation at different group sizes. It observes one synchronous
 * source commit and does not bound compilation, preload, latency or indexed
 * loops. Min/max with distinguishable inputs has a different contribution law.
 */
const receivingPaths = [`root group`, `include group`] as const
type CountHistory = {
  receiver: (typeof receivingPaths)[number]
  sizing: `historical` | `pair`
  size: number
  growth: number
}
const requiredReceiver = new WeakMap<CountHistory, CountHistory[`receiver`]>()
const workLaw = `A grouped count does the same work for a member change at each group size.`
const valueLaw = `A grouped count publishes the number of current members after each commit.`

async function includeCountCommitSteps(size: number) {
  const fixture = createCommentCount(size)
  return withOracleCleanup(async () => {
    await fixture.counts.preload()
    const changes = [
      [`insert`, { id: size, issueId: 1 }],
      [`update`, { id: 0, issueId: 2 }],
      [`update`, { id: 0, issueId: 1 }],
      [`delete`, { id: size, issueId: 1 }],
    ] as const
    return changes.map(([type, value]) => ({
      steps: countIteratorSteps(() =>
        fixture.write(fixture.comments, type, value),
      ),
      count: fixture.commentCount(1),
    }))
  }, [
    () => fixture.counts.cleanup(),
    () => fixture.issues.cleanup(),
    () => fixture.comments.cleanup(),
  ])
}

oracleProperty({
  id: `group-work.count-scaling`,
  law: {
    statement: workLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and consolidated count contributions, and docs/contributing/oracle-reviews/group-representative-exact-value.md, Work law.`,
    limits: `One group at the root or inside a Collection include, with identical representative and count contributions. Compares iterator steps and count after synchronous writes. The include receiver moves a member out and back as well as inserting and deleting.`,
  },
  owns: [`src/query/compiler/group-by.ts#processGroupBy`],
  histories: {
    arbitrary: fc.record({
      receiver: fc.constantFrom(...receivingPaths),
      sizing: fc.oneof(
        { weight: 1, arbitrary: fc.constant(`historical` as const) },
        { weight: 20, arbitrary: fc.constant(`pair` as const) },
      ),
      size: fc.integer({ min: 10, max: 24 }),
      growth: fc.integer({ min: 5, max: 25 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: receivingPaths,
    fixed: receivingPaths.map((receiver) => ({
      name: `${receiver} at all four historical sizes`,
      history: {
        receiver,
        sizing: `historical` as const,
        size: 10,
        growth: 10,
      },
    })),
    constructed: receivingPaths.map((receiver) => ({
      name: receiver,
      enters: [receiver],
      build(sample: CountHistory) {
        const history = { ...sample, receiver }
        requiredReceiver.set(history, receiver)
        return history
      },
    })),
  },
  resolve(history) {
    return {
      ...history,
      required: requiredReceiver.get(history),
      sizes:
        history.sizing === `historical`
          ? [10, 100, 1000, 5000]
          : [history.size, history.size * history.growth],
    }
  },
  model({ receiver, sizes }) {
    return sizes.map((size) => ({
      size,
      counts:
        receiver === `root group`
          ? [size + 1, size]
          : [size + 1, size, size + 1, size],
    }))
  },
  async driver({ receiver, sizes }, observe) {
    const comparePath =
      receiver === `root group` ? groupByCommitSteps : includeCountCommitSteps
    for (const size of sizes) {
      const checkpoint = `group of ${size}`
      try {
        observe(checkpoint, await comparePath(size))
      } catch (error) {
        observe(checkpoint, asProductionError(error))
        return
      }
    }
    observe(`reach`, receiver)
  },
  check({ receiver, required }, trace, expected) {
    let referenceWork: Array<number> | undefined
    for (const { size, counts } of expected) {
      const checkpoint = `group of ${size}`
      const rows = trace.find((entry) => entry.checkpoint === checkpoint)?.value
      if (isErrorObservation(rows)) {
        return errorViolation(checkpoint, valueLaw, rows, `no error`)
      }
      const results = Array.isArray(rows) ? rows : []
      const countMismatch = differs(
        checkpoint,
        valueLaw,
        results.map(({ count }) => count),
        counts,
      )
      if (countMismatch) return countMismatch
      if (receiver === `root group`) {
        const valueMismatch = differs(
          checkpoint,
          valueLaw,
          results.map(({ groupValues }) => groupValues),
          counts.map(() => [1]),
        )
        if (valueMismatch) return valueMismatch
      }
      const work = results.map(({ steps }) => steps)
      if (referenceWork === undefined) referenceWork = work
      const workMismatch = differs(checkpoint, workLaw, work, referenceWork)
      if (workMismatch) return workMismatch
    }
    if (
      trace.find(({ checkpoint }) => checkpoint === `reach`)?.value !==
      (required ?? receiver)
    ) {
      return violation(
        `receiving path`,
        `The count driver missed its configured receiver.`,
        workLaw,
      )
    }
    return pass
  },
  calibrations: [
    ...receivingPaths.map((receiver) => ({
      name: `${receiver} rejects missing constructed reach`,
      law: workLaw,
      history: { constructed: receiver },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects growth in per-commit work at the largest group size`,
      law: workLaw,
      history: { fixed: `root group at all four historical sizes` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (
            entry.checkpoint !== `group of 5000` ||
            !Array.isArray(entry.value)
          )
            return entry
          return {
            ...entry,
            value: entry.value.map((row) => ({ ...row, steps: row.steps + 1 })),
          }
        }),
    },
  ],
})
