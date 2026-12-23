// A completed gap check may contain failed or omitted tests. Admit its receipt
// only after every required file and oracle typecheck has completed cleanly.
// Keep the report directory for failures and direct replay.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** @param {{ config: string, source: string, required: string[] }} options */
export function runOracleChecks({ config, source, required }) {
  const out = mkdtempSync(join(tmpdir(), 'tanstack-db-package-oracles-'))
  const result = spawnSync(
    'pnpm',
    [
      'exec',
      'oracle-gaps',
      '--env-prefix',
      'TANSTACK_DB_ORACLE',
      '--package',
      '.',
      '--config',
      config,
      '--source',
      source,
      '--contexts',
      '2',
      '--test-timeout',
      '600000',
      '--ordinary',
      '--no-mutants',
      '--out',
      out,
    ],
    { stdio: 'inherit' },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1
    return
  }
  /** @type {{ provisional: boolean, excluded: unknown[], nondeterministic: unknown[], baseline: Array<{ file: string, failure?: string, failed: number, skipped: number, passed: number }>, typecheck: { checked: string[], diagnostics: unknown[], skipped: unknown[], uncovered: unknown[] } }} */
  const report = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'))
  const typed = required.filter(
    (file) => file.includes('oracle') && file.endsWith('.ts'),
  )
  if (
    report.provisional !== false ||
    report.excluded.length !== 0 ||
    report.nondeterministic.length !== 0 ||
    report.baseline.length !== required.length ||
    !required.every(
      (name) =>
        report.baseline.filter((file) => file.file === name).length === 1,
    ) ||
    !report.baseline.every(
      (file) =>
        file.failure === undefined &&
        file.failed === 0 &&
        file.skipped === 0 &&
        file.passed > 0,
    ) ||
    !typed.every((file) => report.typecheck.checked.includes(file)) ||
    report.typecheck.diagnostics.length !== 0 ||
    report.typecheck.skipped.length !== 0 ||
    report.typecheck.uncovered.length !== 0
  )
    throw new Error(`Oracle checks failed; report: ${out}`)
}
