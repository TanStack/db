/**
 * This oracle owns the packed-package test command's admission of gap-check
 * receipts. It checks the exit status of scripts/check-indexed-db-package.mjs.
 *
 * ```ts
 * pnpm --filter @tanstack/db test:indexed-db:package // → succeeds only when both oracles and the pack-hook file pass completely
 * ```
 * AGENTS.md requires applicable oracle coverage, typechecking, and gap-only
 * execution. A completed command is not evidence that every required file ran.
 * The independent model accepts exactly histories without an authored receipt
 * fault. It does not parse the report to compute the expected answer.
 *
 * The grammar composes missing/duplicate files, file and test failures,
 * exclusions, skipped registrations, incomplete typechecks and command errors.
 * Each fault has a construction over varying counts and target files. A real
 * child Node command receives JSON through a temporary pnpm protocol fixture.
 * The producer records the receipt it actually delivered; reach reads that
 * record. At child exit, the check compares invocation and admission.
 *
 * Limits: the pinned oracle-gaps report protocol and POSIX Node processes.
 * The actual packed runtime/type properties own their underlying product laws.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
} from '../../packages/db/tests/oracle-config.js'

/** @typedef {{ faults: string[], target: number, passed: number }} History */
/** @typedef {{ file: string, ordinary: boolean, passed: number, failed: number, skipped: number, failure?: string }} FileReceipt */
/** @typedef {{ provisional: boolean, excluded: string[], nondeterministic: string[], typecheck: { checked: string[], diagnostics: string[], skipped: string[], uncovered: string[] }, baseline: FileReceipt[] }} Report */
/** @typedef {{ report: Report, status: number }} Receipt */

const root = fileURLToPath(new URL('../../', import.meta.url))
const command = join(root, 'scripts/check-indexed-db-package.mjs')
const required = [
  'package-tests/indexed-db/pack-hooks.test.ts',
  'package-tests/indexed-db/packed-consumer-oracle.test.ts',
  'package-tests/indexed-db/portable-declarations-oracle.test.ts',
]
const faults = [
  'omitted file',
  'duplicate file',
  'file error',
  'excluded file',
  'skipped test',
  'failed test',
  'provisional',
  'nondeterministic',
  'type error',
  'unchecked oracle',
  'skipped typecheck',
  'uncovered oracle',
  'empty registration',
  'unknown file',
  'tool missing',
  'command error',
]
// Keep the complete, compact receipt as the failure witness. This preserves
// every generated input while avoiding repeated process startups for shrinking.
const arbitrary = fc.noShrink(
  fc.record({
    faults: fc.subarray(faults),
    target: fc.integer({ min: 0, max: 2 }),
    passed: fc.integer({ min: 1, max: 40 }),
  }),
)

/** @param {History} history */
function receiptOf(history) {
  /** @type {Report} */
  const report = {
    provisional: false,
    excluded: [],
    nondeterministic: [],
    typecheck: {
      checked: required.slice(1),
      diagnostics: [],
      skipped: [],
      uncovered: [],
    },
    baseline: required.map((file, index) => ({
      file,
      ordinary: index === 0,
      passed: history.passed,
      failed: 0,
      skipped: 0,
    })),
  }
  const target = report.baseline[history.target]
  const duplicate = report.baseline[(history.target + 1) % required.length]
  if (!target || !duplicate)
    throw new Error('Receipt target is outside its grammar')
  for (const fault of history.faults) {
    switch (fault) {
      case 'omitted file':
        report.baseline = report.baseline.filter(
          (entry) => entry.file !== target.file,
        )
        break
      case 'duplicate file':
        report.baseline.push({ ...duplicate })
        break
      case 'file error':
        target.failure = 'unhandled worker error'
        break
      case 'excluded file':
        report.excluded.push(target.file)
        break
      case 'skipped test':
        target.skipped = 1
        break
      case 'failed test':
        target.failed = 1
        break
      case 'provisional':
        report.provisional = true
        break
      case 'nondeterministic':
        report.nondeterministic.push('unstable unit')
        break
      case 'type error':
        report.typecheck.diagnostics.push('type mismatch')
        break
      case 'unchecked oracle':
        report.typecheck.checked.splice(history.target % 2, 1)
        break
      case 'skipped typecheck':
        report.typecheck.skipped.push('package tsconfig')
        break
      case 'uncovered oracle':
        report.typecheck.uncovered.push(...required.slice(1, 2))
        break
      case 'empty registration':
        target.passed = 0
        break
      case 'unknown file':
        target.file = 'unexpected.test.ts'
        break
      case 'command error':
        break
    }
  }
  return { report, status: history.faults.includes('command error') ? 17 : 0 }
}

// These are facts from the protocol producer's delivered bytes. They do not
// use the gate's classifications or determine the model's expected verdict.
/** @param {Receipt} delivered */
function receivingStates(delivered) {
  const { report, status } = delivered
  const states = new Set(['receipt delivered'])
  const entries = report.baseline
  if (required.some((name) => entries.every((entry) => entry.file !== name)))
    states.add('omitted file')
  if (new Set(entries.map((entry) => entry.file)).size !== entries.length)
    states.add('duplicate file')
  if (entries.some((entry) => entry.failure !== undefined))
    states.add('file error')
  if (report.excluded.length) states.add('excluded file')
  if (entries.some((entry) => entry.skipped > 0)) states.add('skipped test')
  if (entries.some((entry) => entry.failed > 0)) states.add('failed test')
  if (report.provisional) states.add('provisional')
  if (report.nondeterministic.length) states.add('nondeterministic')
  if (report.typecheck.diagnostics.length) states.add('type error')
  if (
    required.slice(1).some((name) => !report.typecheck.checked.includes(name))
  )
    states.add('unchecked oracle')
  if (status) states.add('command error')
  if (report.typecheck.skipped.length) states.add('skipped typecheck')
  if (report.typecheck.uncovered.length) states.add('uncovered oracle')
  if (entries.some((entry) => entry.passed === 0))
    states.add('empty registration')
  if (entries.some((entry) => !required.includes(entry.file)))
    states.add('unknown file')
  return states
}

/**
 * @param {History} history
 * @param {(checkpoint: string, value: unknown) => void} observe
 */
function runGate(history, observe) {
  const directory = mkdtempSync(join(tmpdir(), 'package-receipt-oracle-'))
  const marker = join(directory, 'delivered.json')
  const tool = join(directory, 'bin/pnpm')
  mkdirSync(join(directory, 'bin'))
  symlinkSync(process.execPath, join(directory, 'bin/node'))
  if (!history.faults.includes('tool missing'))
    writeFileSync(
      tool,
      `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const delivered = JSON.parse(process.env.PACKAGE_RECEIPT_INPUT)
delivered.argv = process.argv.slice(2)
fs.writeFileSync(process.env.PACKAGE_RECEIPT_MARKER, JSON.stringify(delivered))
console.log('gap-producer-out')
console.error('gap-producer-err')
const out = process.argv[process.argv.indexOf('--out') + 1]
fs.writeFileSync(path.join(out,'results.json'), JSON.stringify(delivered.report))
process.exit(delivered.status)
`,
      { mode: 0o755 },
    )
  try {
    const result = spawnSync(process.execPath, [command], {
      cwd: join(root, 'packages/db'),
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        // The missing-tool history must not discover a host pnpm installation.
        PATH: join(directory, 'bin'),
        PACKAGE_RECEIPT_INPUT: JSON.stringify(receiptOf(history)),
        PACKAGE_RECEIPT_MARKER: marker,
      },
    })
    const called = existsSync(marker)
    /** @type {(Receipt & { argv: string[] }) | undefined} */
    const delivered = called
      ? JSON.parse(readFileSync(marker, 'utf8'))
      : undefined
    const args = delivered?.argv ?? []
    observe('gate', {
      called,
      accepted: result.status === 0,
      status: result.status,
      stdout: result.stdout.includes('gap-producer-out'),
      stderr: result.stderr.includes('gap-producer-err'),
      launchError: result.stderr.includes('ENOENT'),
      configured:
        args[0] === 'exec' &&
        args[1] === 'oracle-gaps' &&
        args[args.indexOf('--config') + 1] ===
          'vitest.indexed-db.package.config.ts' &&
        args[args.indexOf('--source') + 1] === 'src/index.ts' &&
        args[args.indexOf('--env-prefix') + 1] === 'TANSTACK_DB_ORACLE' &&
        ['1', '2'].includes(args[args.indexOf('--contexts') + 1] ?? ''),
    })
    if (delivered)
      for (const state of receivingStates(delivered)) observe('reach', state)
    else if (result.stderr.includes('ENOENT')) observe('reach', 'tool missing')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const law = 'complete packed-package receipt'
oracleProperty({
  id: 'package-tests.complete-receipt',
  law: {
    statement:
      'For every delivered gap-check receipt, the package test command succeeds exactly when its command succeeds and all required files and typechecks pass without omissions, duplicates, exclusions, failures or skips.',
    authority:
      'AGENTS.md: applicable oracle coverage, typechecking and gap-only execution; packages/db/vitest.indexed-db.package.config.ts and the two package oracle owners.',
    limits:
      'Pinned report protocol, the three current required files, positive passing counts and POSIX child processes; no product-law judgment inside the receipt gate.',
  },
  owns: [
    'scripts/check-indexed-db-package.mjs',
    'scripts/run-oracle-checks.mjs',
  ],
  histories: {
    arbitrary,
    runs: 25,
    fixedSeeds: [20261223],
    states: ['receipt delivered', ...faults],
    constructed: [
      {
        name: 'complete receipt',
        enters: ['receipt delivered'],
        build: (base) => ({ ...base, faults: [] }),
      },
      ...[
        'tool missing',
        'command error',
        ...faults.filter(
          (fault) => fault !== 'tool missing' && fault !== 'command error',
        ),
      ].map((fault) => ({
        name: `isolated ${fault}`,
        enters:
          fault === 'tool missing' ? [fault] : ['receipt delivered', fault],
        build: (/** @type {History} */ base) => ({ ...base, faults: [fault] }),
      })),
    ],
    fixed: [
      {
        name: 'only ordinary tests ran',
        history: { faults: ['omitted file'], target: 1, passed: 3 },
      },
    ],
  },
  // An omitted entry cannot also deliver its per-file faults. This concerns
  // receipt reach only; every authored fault still requires rejection.
  model: (history) => ({
    gate: {
      called: !history.faults.includes('tool missing'),
      accepted: history.faults.length === 0,
      status: history.faults.includes('tool missing')
        ? 1
        : history.faults.includes('command error')
          ? 17
          : history.faults.length > 0
            ? 1
            : 0,
      stdout: !history.faults.includes('tool missing'),
      stderr: !history.faults.includes('tool missing'),
      launchError: history.faults.includes('tool missing'),
      configured: !history.faults.includes('tool missing'),
    },
    reach: [
      ...(history.faults.includes('tool missing')
        ? ['tool missing']
        : [
            'receipt delivered',
            ...history.faults.filter(
              (fault) =>
                !history.faults.includes('omitted file') ||
                ![
                  'file error',
                  'skipped test',
                  'failed test',
                  'empty registration',
                  'unknown file',
                ].includes(fault),
            ),
            ...(history.faults.includes('unknown file') &&
            !history.faults.includes('omitted file')
              ? ['omitted file']
              : []),
          ]),
    ].sort(),
  }),
  driver: runGate,
  check: (_history, trace, expected) =>
    differs(
      'gate',
      law,
      trace
        .filter((entry) => entry.checkpoint === 'gate')
        .map((entry) => entry.value),
      [expected.gate],
    ) ??
    differs(
      'receiving reach',
      'receipt receiving reach',
      trace
        .filter((entry) => entry.checkpoint === 'reach')
        .map((entry) => entry.value)
        .sort(),
      [...new Set(expected.reach)].sort(),
    ) ??
    pass,
  calibrations: [
    {
      name: 'incomplete receipt accepted',
      law,
      history: { constructed: 'isolated omitted file' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'gate'
            ? {
                ...entry,
                value: {
                  .../** @type {object} */ (entry.value),
                  accepted: true,
                  status: 0,
                },
              }
            : entry,
        ),
    },
    ...['receipt delivered', ...faults].map((state) => ({
      name: `missing ${state} reach is rejected`,
      law: 'receipt receiving reach',
      history: {
        constructed:
          state === 'receipt delivered'
            ? 'complete receipt'
            : `isolated ${state}`,
      },
      corrupt: (
        /** @type {ReadonlyArray<import('@tanstack/oracles').Observation>} */ trace,
      ) =>
        trace.filter(
          (entry) => entry.checkpoint !== 'reach' || entry.value !== state,
        ),
    })),
    {
      name: 'complete receipt rejected',
      law,
      history: { constructed: 'complete receipt' },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'gate'
            ? {
                ...entry,
                value: {
                  .../** @type {object} */ (entry.value),
                  accepted: false,
                  status: 1,
                },
              }
            : entry,
        ),
    },
  ],
})
