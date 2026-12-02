/** Native subjects reuse the primary recorder, row/layout judgment and host guard. */
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import fc from 'fast-check'
import {
  buildRetirementBoundaryVariant,
  retirementBoundaryVariants,
  retirementPrefixCases,
} from '../../tests/query/retirement-boundary-variants.js'
import {
  retirementInvariantArbitrary,
  retirementPlans,
} from '../../tests/query/bucket-facade-retirement-invariant-oracle.js'
import { receiveRetirementInBrowser } from './bucket-facade-retirement-receiver.js'

async function subjectScript(
  variant: Parameters<typeof buildRetirementBoundaryVariant>[0],
  index = 0,
) {
  const script = `${await buildRetirementBoundaryVariant(variant, `iife`, index)}\nglobalThis.receiveRetirementInvariant = RetirementBoundary.receiveRetirementInvariant`
  const path = test.info().outputPath(`executed-subject.js`)
  await writeFile(path, script)
  await test
    .info()
    .attach(`executed-subject`, { path, contentType: `text/javascript` })
  await test.info().attach(`subject-identity`, {
    body: JSON.stringify({
      variant,
      index,
      sha256: createHash(`sha256`).update(script).digest(`hex`),
    }),
    contentType: `application/json`,
  })
  return script
}

for (const variant of retirementBoundaryVariants) {
  test(`native cut and publication alternative: ${variant}`, async ({
    page,
  }) => {
    const script = await subjectScript(variant)
    const [base] = fc.sample(retirementInvariantArbitrary(), {
      seed: 20261203,
      numRuns: 1,
    })
    for (const plan of retirementPlans) {
      for (const healthy of variant.startsWith(`late failed`)
        ? [1, 2, 3]
        : [3]) {
        const history = {
          ...base!,
          origin: plan.origin,
          retraction: plan.retraction,
          healthy,
        }
        const received = await receiveRetirementInBrowser(page, script, history)
        await test.info().attach(`${plan.name}: ${healthy}`, {
          body: JSON.stringify(received),
          contentType: `application/json`,
        })
        expect(received.browser).toBe(true)
        expect(received.hostErrors).toEqual([])
        const prefix = retirementPrefixCases.find(
          ({ name }) => name === variant,
        )
        if (prefix) {
          expect(received.receipt?.kind).toBe(`incomplete`)
          expect(received.executionErrors.join(`; `)).toContain(
            `prefix recording interrupted`,
          )
          expect(received.verdict?.kind).toBe(
            prefix.expectedCheckpoint ? `violation` : undefined,
          )
          if (received.verdict?.kind === `violation`)
            expect(received.verdict.checkpoint).toBe(prefix.expectedCheckpoint)
          expect(received.reachDiagnostic).toBe(
            prefix.expectedCheckpoint === `retirement premise`,
          )
          continue
        }
        if (variant.endsWith(`post capture failure`)) {
          expect(received.receipt?.kind).toBe(`incomplete`)
          expect(received.verdict?.kind).toBe(
            variant.startsWith(`wrong return`) ? `violation` : undefined,
          )
          if (received.verdict?.kind === `violation`)
            expect(received.verdict.checkpoint).toBe(`retirement flush returns`)
          expect(received.executionErrors.join(`; `)).toContain(
            `post capture interrupted`,
          )
          continue
        }
        expect(received.executionErrors).toEqual([])
        expect(received.reach).toEqual([plan.name])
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
        expect(received.verdict?.kind, JSON.stringify(received)).toBe(
          wrong ? `violation` : `pass`,
        )
        if (received.verdict?.kind === `violation`)
          expect(received.verdict.checkpoint).toBe(
            late ? `retirement reactions settled` : `retirement flush returns`,
          )
      }
    }
  })
}

for (const healthy of [1, 2, 3])
  for (const index of new Set([0, Math.floor(healthy / 2), healthy - 1])) {
    test(`native mapping ${index} of ${healthy} after failed retirement`, async ({
      page,
    }) => {
      const script = await subjectScript(`mapping`, index)
      const [base] = fc.sample(retirementInvariantArbitrary(), {
        seed: 20261203,
        numRuns: 1,
      })
      for (const origin of [`pre-resolved`, `active`] as const) {
        const history = {
          ...base!,
          origin,
          healthy,
          retraction: `omitted` as const,
        }
        const received = await receiveRetirementInBrowser(page, script, history)
        await test.info().attach(origin, {
          body: JSON.stringify(received),
          contentType: `application/json`,
        })
        expect(received.executionErrors).toEqual([])
        expect(received.hostErrors).toEqual([])
        expect(received.verdict?.kind).toBe(`violation`)
        if (received.verdict?.kind === `violation`)
          expect(received.verdict.checkpoint).toBe(`retirement flush returns`)
      }
    })
  }
