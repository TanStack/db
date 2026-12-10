/** Actual renderer IPC and main V8 serialization preserve receiving failures. */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { checkMetadataRecreation } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-campaign-oracle'
import { recreationPlan } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import type { MetadataRecreationHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import type { MetadataRecreationResult } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'
import type { MetadataRecreationDiagnosticFault } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-faults'

const history: MetadataRecreationHistory = {
  family: `recreation`,
  variant: `keep`,
  path: `partial`,
  role: 0,
  key: 1,
  repeats: 1,
  updates: 1,
}
// The wrong peer diverges at the recreation; a later metadata-free update
// commits at the last step, where the later diagnostic fires.
const { actions, recreationStep } = recreationPlan(history)
const laterCommitStep = actions.length - 1
const peerLaw = `the peer observes committed rows and run-local metadata`
let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture()
}, 120_000)
afterAll(() => fixture?.close())
const receive = (diagnosticFault?: MetadataRecreationDiagnosticFault) =>
  receiveElectronScenario<MetadataRecreationResult>(
    { ...history, diagnosticFault },
    fixture!.output,
  )
const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const noticeId = (notice: unknown) =>
  notice !== null && typeof notice === `object` && `txId` in notice
    ? notice.txId
    : undefined

// The shared semantic check remains the judgment of the actual renderer/main
// result. Padding calibrates only the main-process result-frame transport.
it.each([1024, 8_388_608])(
  `preserves a complete receiving frame with %s padding bytes`,
  async (bytes) => {
    const result = await receiveElectronScenario<
      MetadataRecreationResult & { transportPadding: string }
    >({ ...history, diagnosticPaddingBytes: bytes }, fixture!.output)
    expect(checkMetadataRecreation(history, result).kind).toBe(`pass`)
    expect(result.transportPadding).toBe(`x`.repeat(bytes))
  },
  60_000,
)

it(`retains a clean result and matching actual notices through IPC`, async () => {
  const result = await receive()
  expect(checkMetadataRecreation(history, result).kind).toBe(`pass`)
  expect(result.diagnostics).toEqual([])
  expect(result.sourceCommits).toHaveLength(
    actions.filter((action) => action.type === `commit`).length,
  )
  for (const commit of result.sourceCommits) {
    expect(
      result.receivingProvenance?.receiverNotices.some(
        (notice) => noticeId(notice) === commit.txId,
      ),
    ).toBe(true)
    expect(
      result.receivingProvenance?.peerNotices.some(
        (notice) => noticeId(notice) === commit.txId,
      ),
    ).toBe(true)
  }
})

it.each([
  `peer-then-flush`,
  `peer-then-action`,
  `peer-then-cold`,
  `peer-then-cleanup`,
  `peer-then-settle`,
  `peer-then-main-cleanup`,
] as const)(
  `keeps the primary mismatch and later diagnostic through IPC: %s`,
  async (fault) => {
    const result = await receive(fault)
    expect(result.mismatch).toMatchObject({
      step: recreationStep,
      law: peerLaw,
    })
    const first = result.cuts.find((cut) => cut.step === recreationStep)!
    expect(result.mismatch?.actual).toEqual(first.peerReplica)
    expect(result.mismatch?.expected).toMatchObject({
      rowMetadata: { 1: first.observation!.rowMetadata[1] },
    })
    const copy = roundTrip(result)
    expect(copy.mismatch).toEqual(result.mismatch)
    expect(copy.diagnostics).toEqual(result.diagnostics)
    expect(copy.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          error: expect.objectContaining({
            name: `AggregateError`,
            cause: expect.objectContaining({ name: `TypeError` }),
            errors: [expect.objectContaining({ name: `RangeError` })],
          }),
        }),
      ]),
    )
    if (fault === `peer-then-action`)
      expect(
        copy.cuts.find((cut) => cut.step === laterCommitStep)?.failure,
      ).toMatchObject({
        name: `AggregateError`,
        message: `later action failure`,
        cause: { name: `TypeError`, message: `action cause` },
        errors: [{ name: `RangeError`, message: `nested action member` }],
      })
    const verdict = checkMetadataRecreation(history, copy)
    expect(verdict).toMatchObject({
      kind: `violation`,
      law: peerLaw,
      cause: expect.any(AggregateError),
    })
  },
)

it.each([
  `flush`,
  `settle`,
  `cold restore`,
  `cleanup`,
  `main cleanup`,
] as const)(
  `fails a receiving diagnostic without inventing a metadata mismatch: %s`,
  async (fault) => {
    const result = roundTrip(await receive(fault))
    expect(result.mismatch).toBeUndefined()
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          error: expect.objectContaining({
            name: `AggregateError`,
            cause: expect.objectContaining({ name: `TypeError` }),
            errors: [expect.objectContaining({ name: `RangeError` })],
          }),
        }),
      ]),
    )
    if (fault === `cleanup` || fault === `settle` || fault === `main cleanup`)
      expect(() => checkMetadataRecreation(history, result)).toThrow(
        `Oracle receiving failed`,
      )
    else
      expect(checkMetadataRecreation(history, result)).toMatchObject({
        kind: `violation`,
        cause: expect.any(AggregateError),
      })
  },
)
