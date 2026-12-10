import { expect, it } from 'vitest'
import { checkMetadataRecreation } from './sync-metadata-recreation-campaign-oracle'
import { createPersistedDriver } from './sync-metadata-session-persisted-driver'
import { recordMetadataRecreation } from './sync-metadata-recreation-record'
import { recreationPlan } from './sync-metadata-recreation-history-oracle'
import type { MetadataRecreationHistory } from './sync-metadata-recreation-history-oracle'

const history: MetadataRecreationHistory = {
  family: `recreation`,
  variant: `keep`,
  path: `partial`,
  role: undefined,
  key: 1,
  repeats: 1,
  updates: 1,
}
const { actions, recreationStep } = recreationPlan(history)
// The later metadata-free update commits third, at the last step.
const laterCommitStep = actions.length - 1
const peerLaw = `the peer observes committed rows and run-local metadata`

// A peer that revives the dropped metadata write once the row is recreated
// (its second commit) is a deliberate instrument error. These tests judge
// diagnostic failure fidelity, not a new product law; the generated family
// judges production with its shared model.
async function wrongPeerDriver() {
  const driver = await createPersistedDriver(true, true, false, true)
  const { storedRows, storedRowMetadata } = driver
  if (!storedRows || !storedRowMetadata)
    throw new Error(`missing durable recorder`)
  let commits = 0
  return {
    ...driver,
    commit: async () => {
      await driver.commit()
      commits++
    },
    peerReplica: () => ({
      rows: storedRows(),
      rowMetadata:
        commits >= 2
          ? { ...storedRowMetadata(), 1: { revived: true } }
          : storedRowMetadata(),
    }),
  }
}

it(`keeps the first mismatch when a later authored action throws`, async () => {
  let commits = 0
  const result = await recordMetadataRecreation(history, async () => {
    const driver = await wrongPeerDriver()
    return {
      ...driver,
      commit: async () => {
        await driver.commit()
        if (++commits === 3) throw new Error(`later action failure`)
      },
    }
  })
  expect(result.mismatch).toMatchObject({ step: recreationStep, law: peerLaw })
  expect(
    result.cuts.find((cut) => cut.step === laterCommitStep)?.failure,
  ).toMatchObject({
    message: `later action failure`,
  })
  expect(result.cleanupErrors).toEqual([])
})

it(`finishes later cuts while preserving the earliest mismatch`, async () => {
  const result = await recordMetadataRecreation(history, wrongPeerDriver)
  expect(result.mismatch).toMatchObject({ step: recreationStep, law: peerLaw })
  expect(result.steps).toBe(actions.length)
  expect(result.cuts.at(-1)?.action).toBe(`settle`)
  expect(
    result.cuts.find((cut) => cut.step === laterCommitStep)
      ?.storedRowMetadata?.[1],
  ).toBe(`<absent>`)
  expect(result.cleanupErrors).toEqual([])
})

it(`returns the first mismatch beside a portable later diagnostic`, async () => {
  let commits = 0
  let cleaned = false
  const result = await recordMetadataRecreation(history, async () => {
    const driver = await wrongPeerDriver()
    return {
      ...driver,
      commit: async () => {
        await driver.commit()
        commits++
      },
      flush: async () => {
        await driver.flush()
        if (commits === 3)
          throw new AggregateError(
            [new RangeError(`member`)],
            `later flush failure`,
            { cause: new TypeError(`cause`) },
          )
      },
      cleanup: async () => {
        await driver.cleanup()
        cleaned = true
      },
    }
  })
  expect(result.mismatch).toMatchObject({ step: recreationStep, law: peerLaw })
  expect(JSON.parse(JSON.stringify(result.diagnostics))).toEqual([
    {
      step: laterCommitStep,
      checkpoint: `flush`,
      error: {
        name: `AggregateError`,
        message: `later flush failure`,
        cause: { name: `TypeError`, message: `cause` },
        errors: [{ name: `RangeError`, message: `member` }],
      },
    },
  ])
  expect(cleaned).toBe(true)
})

it(`keeps a cold-restore failure beside the first mismatch`, async () => {
  const result = await recordMetadataRecreation(history, wrongPeerDriver, () =>
    Promise.reject(new Error(`cold restore failed`)),
  )
  expect(result.mismatch).toMatchObject({ step: recreationStep, law: peerLaw })
  expect(JSON.parse(JSON.stringify(result.diagnostics))).toContainEqual({
    step: actions.length,
    checkpoint: `cold restore`,
    error: { name: `Error`, message: `cold restore failed` },
  })
})

it(`records setup failure without starting a cold run or claiming semantic success`, async () => {
  let coldStarted = false
  const result = await recordMetadataRecreation(
    history,
    () => Promise.reject(new TypeError(`source setup failed`)),
    () => {
      coldStarted = true
      return Promise.resolve({
        replicas: [],
        sourceCursors: [],
        cleanupErrors: [],
        cleanupDiagnostics: [],
      })
    },
  )
  expect(coldStarted).toBe(false)
  expect(result.mismatch).toBeUndefined()
  expect(result.diagnostics).toEqual([
    {
      step: -1,
      checkpoint: `recording`,
      error: { name: `TypeError`, message: `source setup failed` },
    },
  ])
  expect(
    checkMetadataRecreation(history, result, undefined, false, false),
  ).toMatchObject({ kind: `violation`, cause: expect.any(AggregateError) })
})
