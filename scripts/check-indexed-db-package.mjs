import { runOracleChecks } from './run-oracle-checks.mjs'

runOracleChecks({
  config: 'vitest.indexed-db.package.config.ts',
  source: 'src/index.ts',
  required: [
    'package-tests/indexed-db/pack-hooks.test.ts',
    'package-tests/indexed-db/packed-consumer-oracle.test.ts',
    'package-tests/indexed-db/portable-declarations-oracle.test.ts',
  ],
})
