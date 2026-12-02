import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import fc from 'fast-check'
import * as owner from '../../tests/index-read-domain-oracle.js'
import * as membership from '../../tests/index-old-membership-oracle.js'
import * as absence from '../../tests/index-absent-update-oracle.js'
import * as preparation from '../../tests/prepared-index-work-oracle.js'
import type { Observation, Verdict } from '../../tests/oracle-config.js'

// Use a property binding for process, rather than NODE_ENV replacement. Each
// unbundled diagnostic history removes that property before entering the index.
// A constant replacement would silently hide the supported process-free path.
const script = build({
  stdin: {
    contents: `
      import * as owner from './index-read-domain-oracle.ts'
      import * as membership from './index-old-membership-oracle.ts'
      import * as absence from './index-absent-update-oracle.ts'
      import * as preparation from './prepared-index-work-oracle.ts'
      const owners = { ...owner, ...membership, ...absence, ...preparation }
      globalThis.process = { env: { NODE_ENV: 'test' } }
      globalThis.receiveIndexReadDomain = (kind, history) => {
        const trace = []
        owners['drive' + kind](history, (checkpoint, value) => {
          trace.push({ checkpoint, value })
        })
        return trace
      }
    `,
    resolveDir: fileURLToPath(new URL('../../tests', import.meta.url)),
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  alias: {
    '@tanstack/db-ivm': fileURLToPath(
      new URL('../../../db-ivm/src/index.ts', import.meta.url),
    ),
  },
  define: { process: 'globalThis.process' },
}).then(({ outputFiles }) => outputFiles[0]!.text)

function registerReceivingHistories<History>(
  kind: string,
  arbitrary: fc.Arbitrary<History>,
  constructions: Array<{ name: string; build: (history: History) => History }>,
  model: (history: History) => Array<Observation>,
  check: (
    history: History,
    trace: ReadonlyArray<Observation>,
    expected: ReadonlyArray<Observation>,
  ) => Verdict,
  reached: (
    history: History,
    trace: ReadonlyArray<Observation>,
  ) => Array<string>,
): void {
  for (const [position, construction] of constructions.entries()) {
    test(construction.name, async ({ page }) => {
      const [base] = fc.sample(arbitrary, {
        seed: 20261130 + position,
        numRuns: 1,
      })
      const history = construction.build(base!)
      expect(await page.evaluate(() => typeof globalThis.process)).toBe(
        'undefined',
      )
      await page.addScriptTag({ content: await script })
      const trace = await page.evaluate(
        (input) => {
          const host = globalThis as typeof globalThis & {
            receiveIndexReadDomain: (
              kind: string,
              history: unknown,
            ) => Array<Observation>
          }
          return host.receiveIndexReadDomain(input.kind, input.history)
        },
        { kind, history },
      )
      await test.info().attach('index read and domain history', {
        body: JSON.stringify({ history, trace }),
        contentType: 'application/json',
      })
      expect(reached(history, trace)).toContain(construction.name)
      const verdict = check(history, trace, model(history))
      expect(verdict, JSON.stringify(verdict)).toEqual({ kind: 'pass' })
    })
  }
}

registerReceivingHistories(
  'RangeAdmission',
  owner.rangeAdmissionArbitrary,
  owner.rangeAdmissionConstructions,
  owner.modelRangeAdmission,
  (history, trace, expected) =>
    owner.checkIndexReadDomain(
      history,
      trace,
      expected,
      owner.rangeAdmissionLaw,
    ),
  owner.reachedRangeAdmission,
)
registerReceivingHistories(
  'OrderedReads',
  owner.orderedReadArbitrary,
  owner.orderedReadConstructions,
  owner.modelOrderedReads,
  (history, trace, expected) =>
    owner.checkIndexReadDomain(history, trace, expected, owner.orderedReadLaw),
  owner.reachedOrderedReads,
)
registerReceivingHistories(
  'ExclusiveReentry',
  owner.exclusiveReentryArbitrary,
  owner.exclusiveReentryConstructions,
  owner.modelExclusiveReentry,
  owner.checkExclusiveReentry,
  owner.reachedExclusiveReentry,
)
registerReceivingHistories(
  'IndexDiagnostics',
  owner.indexDiagnosticArbitrary,
  owner.indexDiagnosticConstructions,
  owner.modelIndexDiagnostics,
  (history, trace, expected) =>
    owner.checkIndexReadDomain(
      history,
      trace,
      expected,
      owner.indexDiagnosticLaw,
    ),
  owner.reachedIndexDiagnostics,
)
registerReceivingHistories(
  'RangeReentry',
  owner.rangeReentryArbitrary,
  owner.rangeReentryConstructions,
  owner.modelRangeReentry,
  owner.checkRangeReentry,
  owner.reachedRangeReentry,
)
registerReceivingHistories(
  'PrefixReentry',
  owner.prefixReentryArbitrary,
  owner.prefixReentryConstructions,
  owner.modelPrefixReentry,
  owner.checkPrefixReentry,
  owner.reachedPrefixReentry,
)

registerReceivingHistories(
  'OldMembership',
  membership.oldMembershipArbitrary,
  membership.oldMembershipConstructions,
  membership.modelOldMembership,
  membership.checkOldMembership,
  membership.reachedOldMembership,
)

registerReceivingHistories(
  'AbsentUpdate',
  absence.absentUpdateArbitrary,
  absence.absentUpdateConstructions,
  absence.modelAbsentUpdate,
  absence.checkAbsentUpdate,
  absence.reachedAbsentUpdate,
)

registerReceivingHistories(
  'PreparedWork',
  preparation.preparedWorkArbitrary,
  preparation.preparedWorkConstructions,
  preparation.modelPreparedWork,
  preparation.checkPreparedWork,
  preparation.reachedPreparedWork,
)
