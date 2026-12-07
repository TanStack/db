import { expect, it } from 'vitest'
import {
  checkRunResult,
  driveRunResult,
  runResultModel,
} from './topk-run-result-oracle.js'
import type { Observation } from '../../../db/tests/oracle-property.js'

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
