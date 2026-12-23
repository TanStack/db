// Run the packed consumers through oracle-gaps. Its exit code reports whether
// the check completed, so also reject a provisional report or failed baseline.
// Keep the report directory for failures and direct replay.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
    'vitest.indexed-db.package.config.ts',
    '--source',
    'src/index.ts',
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
} else {
  const report = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'))
  if (
    report.provisional !== false ||
    !Array.isArray(report.baseline) ||
    report.baseline.length === 0 ||
    !report.baseline.every((file) => file.failed === 0 && file.passed > 0)
  ) {
    throw new Error(`Packed consumer checks failed; report: ${out}`)
  }
}
