import { rm } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { pass } from '../../db/tests/oracle-property'
import {
  checkElectricGuardedAdmission,
  checkElectricGuardedAdmissionRecording,
  electricAdmissionPlan,
} from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import { receiveElectricGuardedAdmissionNative } from './electric-guarded-admission-receiving'
import type { ElectricGuardedCleanupResource } from './electric-guarded-admission-sdk-driver'

const resources: Array<ElectricGuardedCleanupResource> = [
  `collection`,
  `provider`,
  `coordinator`,
  `database`,
]
const faults = [...resources, `directory`, `combined`] as const

function primaryCause(error: unknown): unknown {
  if (error instanceof AggregateError && error.cause !== undefined)
    return primaryCause(error.cause)
  return error
}

// These exercise the exact native registrar callback. The real SDK, both
// SQLite connections and every actual release run before an injected fault.
describe(`guarded receiving preserves completed observations`, () => {
  it.each(faults)(
    `retains the product judgment after %s cleanup fails`,
    async (fault) => {
      for (const scenario of [
        `partial unseen update after ready`,
        `complete unseen update after ready`,
      ] as const) {
        const plan = electricAdmissionPlan({
          scenario,
          key: 7,
          label: `fidelity`,
          paged: true,
        })
        const released: Array<ElectricGuardedCleanupResource> = []
        let removed = 0
        const recording = await receiveElectricGuardedAdmissionNative(plan, {
          diagnostic: () => undefined,
          afterCleanup: (resource) => {
            released.push(resource)
            if (fault === resource || fault === `combined`)
              throw new Error(`injected ${resource} release`)
          },
          removeDirectory: async (directory) => {
            await rm(directory, { recursive: true, force: true })
            removed++
            if (fault === `directory` || fault === `combined`)
              throw new Error(`injected directory removal`)
          },
        })
        expect(recording.trace.at(-1)?.checkpoint).toBe(`settled`)
        expect(recording.cleanupErrors.length).toBeGreaterThan(0)
        expect(recording.cleanupErrors.join(`\n`)).toContain(`injected`)
        expect(removed).toBe(1)
        for (const resource of resources)
          expect(released.filter((entry) => entry === resource)).toHaveLength(2)
        const verdict = checkElectricGuardedAdmission(plan, recording.trace)
        if (scenario.startsWith(`partial`)) {
          expect(verdict).toEqual(pass)
          expect(() =>
            checkElectricGuardedAdmissionRecording(plan, recording),
          ).toThrow(AggregateError)
        } else {
          expect(verdict).toMatchObject({
            kind: `violation`,
            checkpoint: `settled`,
            law: `complete versus partial rows`,
          })
          const mixed = checkElectricGuardedAdmissionRecording(plan, recording)
          expect(mixed).toMatchObject(verdict)
          if (mixed.kind !== `violation`)
            throw new Error(`Expected the retained semantic violation`)
          expect(mixed.cause).toBeInstanceOf(AggregateError)
        }
      }
    },
  )

  it.each([`setup`, `record`] as const)(
    `keeps the original %s failure when releases also fail`,
    async (phase) => {
      const primary = new Error(`injected ${phase} failure`)
      let removed = 0
      const plan = electricAdmissionPlan({
        scenario: `partial unseen update after ready`,
        key: 8,
        label: `primary`,
        paged: false,
      })
      let failure: unknown
      try {
        await receiveElectricGuardedAdmissionNative(plan, {
          ...(phase === `setup`
            ? { openDatabase: () => Promise.reject(primary) }
            : {}),
          diagnostic: () => {
            if (phase === `record`) throw primary
          },
          afterCleanup: () => {
            throw new Error(`injected acquired-resource release`)
          },
          removeDirectory: async (directory) => {
            await rm(directory, { recursive: true, force: true })
            removed++
            throw new Error(`injected outer directory removal`)
          },
        })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(AggregateError)
      expect(primaryCause(failure)).toBe(primary)
      expect(removed).toBe(1)
    },
  )
})
