import { execFileSync } from 'node:child_process'
import { runOracleChecks } from './run-oracle-checks.mjs'

// The gap runner typechecks TS oracle files. These scripts use checked JSDoc,
// so check them explicitly before admitting their runtime evidence.
execFileSync(
  'pnpm',
  [
    'exec',
    'tsc',
    '--noEmit',
    '--allowJs',
    '--checkJs',
    '--skipLibCheck',
    '--strict',
    '--noUncheckedIndexedAccess',
    '--noImplicitReturns',
    '--esModuleInterop',
    '--module',
    'ESNext',
    '--moduleResolution',
    'Bundler',
    '--target',
    'ES2022',
    '--types',
    'node',
    'scripts/package-checks/esm-artifact-oracle.test.js',
    'scripts/package-checks/package-test-receipt-oracle.test.js',
    'scripts/run-oracle-checks.mjs',
  ],
  { stdio: 'inherit' },
)

runOracleChecks({
  config: 'scripts/package-checks.vitest.config.mjs',
  source:
    'scripts/check-built-package.mjs,scripts/check-indexed-db-package.mjs,scripts/run-oracle-checks.mjs',
  required: [
    'scripts/package-checks/package-test-receipt-oracle.test.js',
    'scripts/package-checks/esm-artifact-oracle.test.js',
  ],
})
