/** Recorder controls use the primary receiving loop and shared comparison. */
import { expect, it } from 'vitest'
import {
  reloadWriterWaitOptions,
  reloadWriterWaitState,
} from './reload-writer-wait-campaign-oracle'
import type { ReloadWriterWaitHistory } from './reload-writer-wait-campaign-oracle'
import type { ReloadHistory, ReloadObservation } from './reload-class-oracle'
import type { Observation } from '../../db/tests/oracle-property'

export function registerReloadWriterWaitRecording(
  receive: (history: ReloadHistory) => Promise<ReloadObservation>,
) {
  const options = reloadWriterWaitOptions(receive)
  const input = (): ReloadWriterWaitHistory => ({
    collections: [{ kind: `eager`, missing: [], schemaChange: false }],
    databaseDamage: `none`,
    grantTasks: 1,
    statementLatency: 0,
    need: `none`,
    lifecycle: `none`,
    writerWait: true,
    writerWaitRequired: reloadWriterWaitState(`none`, 1),
  })
  const drive = async (history: ReloadWriterWaitHistory) => {
    const trace: Array<Observation> = []
    await options.driver(history, (checkpoint, value) =>
      trace.push({ checkpoint, value }),
    )
    return trace
  }
  for (const fault of [
    `term`,
    `contents`,
    `partial-term`,
    `partial-contents`,
  ] as const) {
    it(`retains the measured ${fault} mismatch and the later diagnostic`, async () => {
      const partial = fault.startsWith(`partial`)
      const history = {
        ...input(),
        ...(partial
          ? {
              collections: Array.from({ length: 2 }, () => ({
                kind: `eager` as const,
                missing: [],
                schemaChange: false,
              })),
              writerWaitRequired: reloadWriterWaitState(`none`, 2),
            }
          : {}),
        writerWaitDiagnosticFault: fault,
      }
      const trace = await drive(history)
      const diagnostics = [
        {
          checkpoint: `after writer callbacks drained`,
          error: {
            name: `Error`,
            message:
              fault === `partial-term`
                ? `injected writer-wait later term read failure`
                : fault === `partial-contents`
                  ? `injected writer-wait later content read failure`
                  : `injected writer-wait post-drain diagnostic failure`,
          },
        },
      ]
      expect(trace[0]?.value).toMatchObject({ diagnostics })
      const verdict = await options.check(history, trace, null)
      expect(verdict).toMatchObject({
        kind: `violation`,
        law: fault.endsWith(`term`)
          ? `writer-wait durable term`
          : `reload writer-wait work and durability`,
      })
      if (verdict.kind !== `violation`)
        throw new Error(`Expected the captured mismatch`)
      expect(verdict.difference).toContain(
        fault.endsWith(`term`)
          ? `durable election term`
          : `writer-wait election changed durable rows, metadata, row version or reset epoch`,
      )
      expect(verdict.cause).toBeInstanceOf(AggregateError)
      expect((verdict.cause as AggregateError).errors).toEqual(diagnostics)
    }, 120_000)
  }
  it(`reports a receiving failure when the measured product cut is correct`, async () => {
    const history = {
      ...input(),
      writerWaitDiagnosticFault: `diagnostic` as const,
    }
    const trace = await drive(history)
    await expect(
      Promise.resolve().then(() => options.check(history, trace, null)),
    ).rejects.toThrow(`Writer-wait receiving failed`)
  }, 120_000)
  it(`rejects a generated construction missing only its required profile`, async () => {
    const history = input()
    const trace = await drive(history)
    expect(await options.check(history, trace, null)).toEqual({ kind: `pass` })
    const skipped = structuredClone(trace)
    const value = skipped[0]!.value as {
      writerWait: { finalTerms: Array<number>; reopenedTerms: Array<number> }
    }
    value.writerWait.finalTerms = value.writerWait.finalTerms.map(
      (term) => term + 7,
    )
    value.writerWait.reopenedTerms = value.writerWait.reopenedTerms.map(
      (term) => term + 7,
    )
    expect(await options.check(history, skipped, null)).toEqual({
      kind: `pass`,
    })
    expect(
      await options.check(
        { ...history, writerWaitRequired: reloadWriterWaitState(`none`, 4) },
        trace,
        null,
      ),
    ).toMatchObject({ kind: `violation`, law: `writer-wait reach` })
  }, 120_000)
}
