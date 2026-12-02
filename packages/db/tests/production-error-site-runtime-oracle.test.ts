// @vitest-environment node
/**
 * The production-error owner also judges site 266 at its public call boundary.
 * Its frozen fixture model and comparison live in production-error-site-oracle.
 * Node supplies development/production. Its controlled no-process call hides
 * the binding only during synchronous diagnostic capture and restores the exact
 * descriptor before observation or cleanup. The native witness separately
 * supplies naturally absent process in Chromium; Node is not browser proof.
 * Enumeration covers the finite runtime × receiver × partial-hook grammar.
 */
import { describe, vi } from 'vitest'
import { oracleProperty } from './oracle-config.js'
import {
  checkIndexDiagnostic,
  indexDiagnosticHistories,
  indexDiagnosticLabel,
  indexDiagnosticLaw,
  modelIndexDiagnostic,
  reachedIndexDiagnostic,
  receiveIndexDiagnostic,
} from './production-error-site-oracle.js'
import type { Observation } from './oracle-property.js'

describe(`production error runtime receiving`, () => {
  // Formatting at site 266 has no interpolated input. This enumeration checks
  // every runtime mode × public receiver × absent/partial preparation cell.
  // The controlled call uses the normal public import, so a source transform
  // reaches the same subject. No alternate bundle stands in for that import.
  // The native witness supplies the actual browser premise separately.
  const indexHistories = indexDiagnosticHistories
  oracleProperty({
    id: `production-errors.index-preparation`,
    law: {
      statement: indexDiagnosticLaw,
      authority: `production-error-messages-oracle.test.ts opening contract; frozen error site 266 and docs/errors.md#error-266; error-message.ts documents unbundled browsers without process.`,
      limits: `Finite development/production Node modes and a controlled synchronous no-process call, root/facade createIndex and no/fork-only/install-only private preparation. Native Chromium separately receives all cells. No interpolated values at site 266 or Query diagnostic law.`,
    },
    owns: [`src/indexes/base-index.ts#indexPreparationRequired`],
    histories: {
      enumerated: indexHistories,
      states: indexHistories.map(indexDiagnosticLabel),
    },
    label: indexDiagnosticLabel,
    model: modelIndexDiagnostic,
    driver: async (history, observe) => {
      vi.stubEnv(`NODE_ENV`, history.mode)
      try {
        const receipt = await receiveIndexDiagnostic(
          history,
          history.mode === `no-process`
            ? (record) => {
                const descriptor = Object.getOwnPropertyDescriptor(
                  globalThis,
                  `process`,
                )
                if (!descriptor)
                  throw new Error(`The Node process descriptor is missing`)
                Object.defineProperty(globalThis, `process`, {
                  configurable: true,
                  enumerable: descriptor.enumerable,
                  writable: true,
                  value: undefined,
                })
                try {
                  // Capture only: no await, registrar or cleanup runs while
                  // the controlled runtime binding differs from Node's.
                  record()
                } finally {
                  Object.defineProperty(globalThis, `process`, descriptor)
                }
              }
            : undefined,
        )
        for (const entry of receipt.trace)
          observe(entry.checkpoint, entry.value)
        if (receipt.cleanupErrors?.length)
          throw new Error(receipt.cleanupErrors.join(`; `))
      } finally {
        vi.unstubAllEnvs()
      }
    },
    reached: reachedIndexDiagnostic,
    check: checkIndexDiagnostic,
    calibrations: [
      ...(
        [
          [`message`, { message: `wrong diagnostic` }],
          [`class`, { configured: false, name: `ReferenceError` }],
          [`outcome`, { kind: `returned` }],
        ] as const
      ).map(([name, changed]) => ({
        name: `rejects a wrong public diagnostic ${name}`,
        law: indexDiagnosticLaw,
        history: { enumerated: 0 },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `createIndex rejection`
              ? { ...entry, value: { ...(entry.value as object), ...changed } }
              : entry,
          ),
      })),
    ],
  })
})
