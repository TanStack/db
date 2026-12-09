import { expect, it } from 'vitest'
import {
  checkRunResult,
  driveRunResult,
  runResultModel,
} from './topk-run-result-oracle.js'
import type { Observation } from '../../../db/tests/oracle-property.js'

it.each(
  [false, true].flatMap((grouped) =>
    [1, 15].flatMap((count) =>
      [0, 16].map((nested) => ({ grouped, count, nested })),
    ),
  ),
)(
  'accepts public-only native setup: grouped=$grouped count=$count nested=$nested',
  ({ grouped, count, nested }) => {
    const history: Parameters<typeof driveRunResult>[0] = {
      occupied: 2,
      pending: 1,
      initialSupport: 1,
      retire: 1,
      forward: false,
      grouped,
      routing: `native only`,
      offset: 0,
      limit: null,
      nonce: 13,
      replacementSupport: 1,
      runResult: {
        count,
        mode: `replace`,
        window: `full`,
        late: true,
        smallFlush: {
          nested,
          arrayPrototype: false,
          counts: false,
          retireGroup: false,
          direct: true,
          retention: `continuous`,
        },
      },
    }
    const trace: Array<Observation> = []
    const arities: Array<number> = []
    driveRunResult(
      history,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      (native, receiver) =>
        function (key, value, weight, result) {
          arities.push(arguments.length)
          Reflect.apply(native, receiver, [key, value, weight, result])
        },
    )
    expect(arities.length).toBeGreaterThan(0)
    expect(arities.every((arity) => arity === 4)).toBe(true)
    expect(
      checkRunResult(history, trace, runResultModel(history, trace)).kind,
    ).toBe(`pass`)
    const corrupted = trace.map((entry) =>
      entry.checkpoint === `graph result native return`
        ? { ...entry, value: { ...(entry.value as object), changes: [] } }
        : entry,
    )
    expect(
      checkRunResult(history, corrupted, runResultModel(history, corrupted))
        .kind,
    ).toBe(`violation`)
  },
)

// The campaign API supports rejecting wrong traces, but has no accepted-trace
// calibration entry. These ordinary checker controls use the same production
// context, input model and comparison. They do not add a product oracle owner.
it.each([false, true])(
  'accepts forward outer admission between separate checkpoints: grouped=%s',
  (groupedReceiver) => {
    const history: Parameters<typeof driveRunResult>[0] = {
      occupied: 1,
      pending: 1,
      initialSupport: 1,
      retire: 1,
      forward: false,
      grouped: groupedReceiver,
      routing: `native only`,
      offset: 3,
      limit: 0,
      nonce: 0,
      replacementSupport: 1,
      runResult: {
        count: 16,
        mode: `withdraw`,
        window: `finite`,
        late: false,
        extractor: `peer admit`,
        extractorBatch: false,
        extractorAnchors: true,
      },
    }
    const trace: Array<Observation> = []
    driveRunResult(history, (checkpoint, value) =>
      trace.push({ checkpoint, value }),
    )
    expect(
      checkRunResult(history, trace, runResultModel(history, trace)).kind,
    ).toBe(`pass`)
    const pending = trace.map((item) => {
      if (item.checkpoint === `graph result extractor size`)
        return { ...item, value: 1 }
      if (item.checkpoint === `graph result extractor return`)
        return { ...item, value: { ...(item.value as object), changes: [] } }
      return item
    })
    expect(
      checkRunResult(history, pending, runResultModel(history, pending)).kind,
    ).toBe(`pass`)
    const progressed = pending.map((item) =>
      item.checkpoint === `graph result extractor size`
        ? { ...item, value: 2 }
        : item,
    )
    expect(
      checkRunResult(history, progressed, runResultModel(history, progressed))
        .kind,
    ).toBe(`pass`)
  },
)
