// @vitest-environment node
/** Ordinary instrument controls reuse the primary model and comparison. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import fc from 'fast-check'
import {
  buildRetirementBoundaryVariant,
  retirementBoundaryVariants,
  retirementPrefixCases,
} from './retirement-boundary-variants.js'
import {
  retirementInvariantArbitrary,
  retirementPlans,
} from './bucket-facade-retirement-invariant-oracle.js'
import type * as Retirement from './bucket-facade-retirement-invariant-oracle.js'
import type { Observation } from '../oracle-property.js'

const bases = fc.sample(retirementInvariantArbitrary(), {
  seed: 20261203,
  numRuns: 3,
})

for (const variant of retirementBoundaryVariants) {
  test(`preserves the declared cut and allowed publication: ${variant}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), `retirement-boundary-`))
    try {
      const path = join(directory, `subject.mjs`)
      await writeFile(
        path,
        await buildRetirementBoundaryVariant(variant, `esm`),
      )
      const subject = (await import(
        /* @vite-ignore */ pathToFileURL(path).href
      )) as typeof Retirement
      for (const base of bases)
        for (const plan of retirementPlans) {
          for (const healthy of variant.startsWith(`late failed`)
            ? [1, 2, 3]
            : [base.healthy]) {
            const history = {
              ...base,
              origin: plan.origin,
              retraction: plan.retraction,
              healthy,
            }
            const trace: Array<Observation> = []
            let executionError: unknown
            try {
              await subject.driveRetirementInvariant(
                history,
                (checkpoint, value) => trace.push({ checkpoint, value }),
              )
            } catch (error) {
              executionError = error
            }
            const receipt = await subject.receiveRetirementInvariant(history)
            const prefix = retirementPrefixCases.find(
              ({ name }) => name === variant,
            )
            if (prefix) {
              expect(String(executionError)).toContain(
                `prefix recording interrupted`,
              )
              expect(receipt.kind).toBe(`incomplete`)
              if (receipt.kind !== `incomplete`)
                throw new Error(`prefix control unexpectedly completed`)
              expect(receipt.recordingError).toContain(
                `prefix recording interrupted`,
              )
              const candidate = subject.checkRetirementInvariant(
                history,
                trace,
                subject.modelRetirementInvariant(history),
              )
              const pinned =
                candidate.kind === `violation` &&
                trace.some(
                  ({ checkpoint }) => checkpoint === candidate.checkpoint,
                )
                  ? candidate
                  : undefined
              for (const partial of [
                receipt,
                {
                  kind: `incomplete` as const,
                  trace,
                  recordingError: String(executionError),
                },
              ]) {
                const verdict = subject.judgeRetirementReceipt(history, partial)
                expect(verdict?.kind).toBe(
                  prefix.expectedCheckpoint ? `violation` : undefined,
                )
                if (verdict?.kind === `violation`)
                  expect(verdict.checkpoint).toBe(prefix.expectedCheckpoint)
                expect(subject.isRetirementReachDiagnostic(verdict)).toBe(
                  prefix.expectedCheckpoint === `retirement premise`,
                )
              }
              expect(pinned?.kind).toBe(
                prefix.expectedCheckpoint ? `violation` : undefined,
              )
              if (pinned?.kind === `violation`)
                expect(pinned.checkpoint).toBe(prefix.expectedCheckpoint)
              continue
            }
            if (variant.endsWith(`post capture failure`)) {
              expect(String(executionError)).toContain(
                `post capture interrupted`,
              )
              expect(receipt.kind).toBe(`incomplete`)
              if (receipt.kind !== `incomplete`)
                throw new Error(`capture control unexpectedly completed`)
              expect(receipt.recordingError).toContain(
                `post capture interrupted`,
              )
              for (const observations of [trace, receipt.trace]) {
                expect(
                  observations.some(
                    ({ checkpoint }) =>
                      checkpoint === `retirement flush returns`,
                  ),
                ).toBe(true)
                expect(
                  observations.some(
                    ({ checkpoint }) =>
                      checkpoint === `retirement reactions settled`,
                  ),
                ).toBe(false)
              }
              for (const partial of [
                receipt,
                {
                  kind: `incomplete` as const,
                  trace,
                  recordingError: String(executionError),
                },
              ]) {
                const verdict = subject.judgeRetirementReceipt(history, partial)
                expect(verdict?.kind).toBe(
                  variant.startsWith(`wrong return`) ? `violation` : undefined,
                )
                if (verdict?.kind === `violation`)
                  expect(verdict.checkpoint).toBe(`retirement flush returns`)
              }
              for (const checkpoint of [
                `before retirement`,
                `retirement premise`,
              ]) {
                expect(
                  subject.judgeRetirementReceipt(history, {
                    ...receipt,
                    trace: receipt.trace.filter(
                      (entry) => entry.checkpoint !== checkpoint,
                    ),
                  }),
                ).toBeUndefined()
              }
              continue
            }
            expect(executionError).toBeUndefined()
            expect(receipt.kind).toBe(`complete`)
            if (receipt.kind !== `complete`)
              throw new Error(receipt.recordingError)
            const late =
              variant.startsWith(`late failed`) && plan.retraction === `omitted`
            const wrong =
              late ||
              (variant === `delayed rows` && plan.retraction === `complete`) ||
              (variant === `omitted throw` && plan.retraction === `omitted`) ||
              (variant === `unconditional throw` &&
                plan.retraction === `complete`) ||
              (variant.startsWith(`standalone layout`) &&
                plan.origin === `active` &&
                plan.retraction === `complete`)
            for (const observations of [trace, receipt.trace]) {
              const verdict = subject.checkRetirementInvariant(
                history,
                observations,
                subject.modelRetirementInvariant(history),
              )
              expect(
                verdict.kind,
                JSON.stringify({ variant, history, verdict }),
              ).toBe(wrong ? `violation` : `pass`)
              if (verdict.kind === `violation`)
                expect(verdict.checkpoint).toBe(
                  late
                    ? `retirement reactions settled`
                    : `retirement flush returns`,
                )
            }
          }
        }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

for (const healthy of [1, 2, 3])
  for (const index of new Set([0, Math.floor(healthy / 2), healthy - 1])) {
    test(`rejects replaced healthy mapping ${index} of ${healthy} on both fault origins`, async () => {
      const directory = await mkdtemp(join(tmpdir(), `retirement-mapping-`))
      try {
        const path = join(directory, `subject.mjs`)
        await writeFile(
          path,
          await buildRetirementBoundaryVariant(`mapping`, `esm`, index),
        )
        const subject = (await import(
          /* @vite-ignore */ pathToFileURL(path).href
        )) as typeof Retirement
        for (const base of bases)
          for (const origin of [`pre-resolved`, `active`] as const) {
            const history = {
              ...base,
              origin,
              healthy,
              retraction: `omitted` as const,
            }
            const trace: Array<Observation> = []
            await subject.driveRetirementInvariant(
              history,
              (checkpoint, value) => trace.push({ checkpoint, value }),
            )
            const receipt = await subject.receiveRetirementInvariant(history)
            expect(receipt.kind).toBe(`complete`)
            if (receipt.kind !== `complete`)
              throw new Error(receipt.recordingError)
            for (const observations of [trace, receipt.trace]) {
              const verdict = subject.checkRetirementInvariant(
                history,
                observations,
                subject.modelRetirementInvariant(history),
              )
              expect(verdict.kind).toBe(`violation`)
              if (verdict.kind === `violation`)
                expect(verdict.checkpoint).toBe(`retirement flush returns`)
            }
          }
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    })
  }
