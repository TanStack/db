import { expect, it } from 'vitest'
import {
  checkHeldRootFacade,
  driveHeldRootFacade,
  expectedHeldRootFacade,
  wrapperCopyMigrationCases,
} from './includes-held-root-publication-oracle.js'
import type { Observation } from '../oracle-property.js'

// A wrapper that omits publication identity breaks the forwarding contract.
// Record what its two delivery schedules expose to help migrate the wrapper.
it.each(wrapperCopyMigrationCases)(
  'wrapper migration: $name',
  async (scenario) => {
    const history = { value: 1, pairs: 1, scenario }
    const trace: Array<Observation> = []
    await driveHeldRootFacade(history, (cut, value) =>
      trace.push({ checkpoint: cut, value }),
    )
    expect(
      checkHeldRootFacade(history, trace, expectedHeldRootFacade(history)),
    ).toMatchObject({
      kind: 'violation',
      checkpoint: 'at core commit return',
      values: { actual: { rows: [1, 0] }, expected: { rows: [1, 2] } },
    })
  },
)
