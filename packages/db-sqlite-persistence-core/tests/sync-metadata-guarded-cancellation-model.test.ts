/** Model calibrations only. These checks supply no production coverage credit. */
import { describe, expect, it } from 'vitest'
import {
  absentMarker,
  cachedMetadata,
  cachedRow,
  createSessionModel,
} from '../../db/tests/sync-metadata-session-oracle'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import {
  cancellationExpectations,
  cancellationModel,
  cancellationObservedCutsReachState,
} from './sync-metadata-guarded-cancellation-oracle'
import type { CancellationHistory } from './sync-metadata-guarded-cancellation-oracle'

const history: CancellationHistory = {
  path: `partial`,
  role: 0,
  phase: `after-durable`,
  effect: `row`,
  successor: `none`,
  seed: `none`,
  bareSeed: false,
  guarded: true,
  value: 37,
  repeats: 2,
}
describe(`guarded cancellation model authority`, () => {
  it(`counts a complete deciding prefix while still rejecting missing, reordered or extra cuts`, () => {
    const stopping = { ...history, successor: `dependent` as const }
    const required = [
      `baseline`,
      `durable result held`,
      `successor queued`,
      `cancelled with result held`,
      `source settled`,
    ]
    expect(cancellationObservedCutsReachState(stopping, required)).toBe(true)
    expect(
      cancellationObservedCutsReachState(stopping, [
        ...required,
        `row-and-token restored`,
      ]),
    ).toBe(true)
    for (let index = 0; index < required.length; index++) {
      expect(
        cancellationObservedCutsReachState(
          stopping,
          required.filter((_, position) => position !== index),
        ),
      ).toBe(false)
      expect(
        cancellationObservedCutsReachState(stopping, [
          ...required.slice(0, index),
          required[index]!,
          ...required.slice(index),
        ]),
      ).toBe(false)
    }
    const swapped = [...required]
    ;[swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!]
    expect(cancellationObservedCutsReachState(stopping, swapped)).toBe(false)
    expect(
      cancellationObservedCutsReachState(stopping, [
        ...required,
        `unknown cut`,
      ]),
    ).toBe(false)
    expect(
      cancellationObservedCutsReachState(stopping, [
        ...required,
        `row-and-token restored`,
        `row-and-token restored`,
      ]),
    ).toBe(false)
    const nonstopping = { ...history, successor: `none` as const }
    const ordinary = [
      `baseline`,
      `durable result held`,
      `cancelled with result held`,
      `source settled`,
      `row-and-token restored`,
    ]
    expect(cancellationObservedCutsReachState(nonstopping, ordinary)).toBe(true)
    expect(
      cancellationObservedCutsReachState(nonstopping, ordinary.slice(0, -1)),
    ).toBe(false)
  })
  it(`allows a whole ordinary successor prefix without imposing its acceptance deadline`, () => {
    const ordinary = {
      ...history,
      guarded: false,
      successor: `independent` as const,
    }
    const choices = cancellationExpectations(ordinary).find(
      (cut) => cut.checkpoint === `successor queued`,
    )!.alternatives
    expect(
      choices.some((choice) => choice.source.base[2] === absentMarker),
    ).toBe(true)
    expect(
      choices.some((choice) => choice.source.base[2] !== absentMarker),
    ).toBe(true)
    expect(
      choices.every(
        (choice) =>
          choice.peer.rows[2] === absentMarker ||
          choice.durable.rows[2] !== absentMarker,
      ),
    ).toBe(true)
    expect(
      choices.every(
        (choice) =>
          choice.source.receipts[1] !== `applied` ||
          (choice.source.base[2] !== absentMarker &&
            choice.durable.rows[2] !== absentMarker),
      ),
    ).toBe(true)
    expect(
      cancellationModel(ordinary, `source settled`).source.receipts,
    ).toEqual([`applied`, `applied`])
  })
  it(`defers a truncate before handoff while ordinary accepted truncates still apply`, () => {
    const deferred = createSessionModel(sessionGrammarPaths.partial)
    deferred.holdBeforeHandoff()
    deferred.begin()
    deferred.truncate()
    deferred.commit()
    expect(deferred.observe().base[1]).toEqual(cachedRow)
    expect(deferred.canAbandon).toBe(true)
    deferred.abandon()
    deferred.release()
    expect(deferred.observe().base[1]).toEqual(cachedRow)
    expect(deferred.observe().receipts).toEqual([`rejected`])
    deferred.hold()
    deferred.begin()
    deferred.truncate()
    deferred.commit()
    expect(deferred.observe().base[1]).toBe(absentMarker)
    expect(deferred.observe().receipts).toEqual([`rejected`, `applied`])
  })
  it(`keeps the durable replacement separate from an abandoned local delivery`, () => {
    const pending = cancellationModel(
      { ...history, effect: `replace` },
      `durable result held`,
    )
    const settled = cancellationModel(
      { ...history, effect: `replace` },
      `source settled`,
    )
    expect(pending.source.base[1]).toEqual(cachedRow)
    expect(pending.durable.rows[1]).toBe(absentMarker)
    expect(settled.source.base[1]).toEqual(cachedRow)
    expect(settled.source.receipts).toEqual([`rejected`])
    expect(settled.durable.rows[2]).toEqual({
      id: 2,
      v: { source: 37, index: 1 },
    })
  })
  it(`preserves the loss of a seed row that arrived behind the abandoned write`, () => {
    const settled = cancellationModel(
      { ...history, seed: `during` },
      `source settled`,
    )
    expect(settled.source.base[1]).toEqual(cachedRow)
    expect(settled.source.rowMetadata[1]).toEqual({ seed: 37 })
    expect(settled.durable.metadata[1]).toEqual(cachedMetadata)
  })
  it(`stores the issue-time seeded row without making implicit metadata durable`, () => {
    const settled = cancellationModel(
      { ...history, seed: `before` },
      `source settled`,
    )
    expect(settled.durable.rows[1]).toEqual({
      id: 1,
      v: { source: 37, index: 1 },
      seedOnly: 37,
    })
    expect(settled.durable.metadata[1]).toEqual(cachedMetadata)
  })
})
