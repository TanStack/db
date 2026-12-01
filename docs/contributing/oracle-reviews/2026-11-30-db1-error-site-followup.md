# DB shard error-site follow-up

## Failed revision and diagnosis

This follow-up repairs CI job `142275372552` from run `46538645000` on
`cc65f08164eb7d6c6b4e84df538178569bf8801b`. Earlier review records remain
historical. The job passed 20,344 tests and failed three tests in two files.

Framework adapters imported `devBuild`, but the explicit import inventory in
`opt-in-operator-bundle.test.ts` omitted it. The repaired inventory includes
the real adapter import in every existing operator-exclusion bundle.

Three new capability guards threw uncoded library text. The source census
caught these sites. The earlier bundle-erasure check passed because its frozen
catalog did not yet contain those literals. Erasure of the existing catalog
did not establish that every new source site belonged to that catalog.

## Law and authority

The Production error messages coverage-map owner requires every plain error
site with library text to retain its development template and use a unique
production code. The maintainer decisions dated 2026-10-07 and 2026-10-08,
quoted by `production-error-messages-oracle.test.ts`, supply authority.

Codes 263, 264, and 265 now name missing index, cursor, and parent-routing
runtime capabilities. The existing error class, guard condition, development
message, and throw timing remain unchanged. The generated errors page documents
all three codes. No runtime recovery or public capability promise changed.

## Evidence block

- **Law:** Every library-owned error site obeys the development/production
  message contract above. The adapter inventory includes actual value imports.
- **Reach:** The existing `production-errors.sites` owner enumerates its source
  census judgments and determinism check. Each census reads all core source
  sites, including the three new guards. This is static census coverage, not
  generated runtime reach. No grammar, comparison, exclusion, or run budget
  changed. Neighboring runtime owners report two missing-index witnesses,
  four bare-reader cursor witnesses, and four missing routed-parent witnesses.
- **RED:** Unchanged `cc65f0816` reproduces the three CI failures. Adding only
  `devBuild` to the inventory and the three frozen catalog entries makes the
  operator checks pass. Unchanged production still fails three error-owner
  registrations: the census, frozen-site comparison, and determinism check.
- **GREEN:** The six-file command below passes all 132 tests with no type
  errors after the three guards use the existing coded-message pattern.
- **Mutant:** Restore each uncoded throw separately. Each mutant fails those
  same three error-owner registrations, with seven passing and 27 filtered
  tests. Each failure identifies the restored site's file and literal.
- **Limits:** The source census judges message structure and catalog coverage.
  It does not execute every throw. Existing index, cursor, and routing owners
  exercise the admission conditions. The erasure check covers the frozen
  literals in ESM/CommonJS development and production bundles. This follow-up
  does not claim a complete workspace run or a local rerun of the full shard.

```sh
pnpm --filter @tanstack/db test tests/opt-in-operator-bundle.test.ts tests/production-error-messages-oracle.test.ts tests/production-error-messages-calibration.test.ts tests/generate-error-docs.test.ts tests/collection-index-value-oracle.test.ts tests/query/subquery-user-value-oracle.test.ts --coverage.enabled=false
pnpm --filter @tanstack/db test tests/production-error-messages-oracle.test.ts --coverage.enabled=false -t production-errors.sites
```

The second command is the mutant experiment. Each source file was restored
before the next experiment and before final validation.

## Further validation and shipped weight

- Distribution: 1,176 tests pass across seven files.
- Minified public API: 113 error names, index metadata, rows, and live updates
  pass.
- Error erasure: 268 literals, including 22 shared literals, disappear from
  production and remain in development, in both ESM and CommonJS builds.
- Core TypeScript passes with `--noEmit --rootDir ../..` for existing
  cross-package fixtures. Typed changed-file ESLint and `pnpm lint:changed`
  pass. Mangle validation passes with 653 names. Generated error docs match.

```sh
pnpm size:compare --base e265879e4 --exact-base --packages db,react-db,query-db-collection --files
```

| App output | Raw | gzip | Brotli |
| --- | ---: | ---: | ---: |
| Exact checkpoint | 260,738 | 84,248 | 74,052 |
| Repaired eager app | 256,529 | 82,970 | 73,625 |
| Eager change | -4,209 | -1,278 | -427 |
| Repaired lazy files | 37,840 | 13,732 | 12,581 |

The repair saves another 61 raw eager-app bytes compared with the published
revision. It exceeds the requested 4,096-byte reduction by 113 bytes.
Test inventories, frozen catalogs, generated error documentation, and this
record are separate from shipped app bytes.

## Integration with indexed scans

Before merging, `main` advanced from `d3aec600e` to `777ead861`, which includes
the indexed-scan changes from PR #2502. The integration keeps both sets of
coverage-map evidence. `ReverseIndex` retains its runtime capability forwarding
and adopts the shared reversed-range operation table. Index optimization keeps
the new exact-bucket representation while using the capability helpers already
separated into `index-runtime.ts`. Import-cycle lint also exposed a new path
from those shared primitives back through `BaseIndex`. Their definitions now
live in `index-runtime.ts`, with their original `base-index.ts` exports retained.
This keeps one exact-bucket symbol and removes the cycle without changing the
lookup protocol. No oracle law, comparison, or run budget changes for this
integration.

The combined tree passes the existing owners and receiving paths:

- Core index, reverse-index, cursor, WHERE publication, cold IR, ordered startup,
  error sites, and operator separation: 1,454 tests across thirteen files.
- Query DB cold IR, cold sync, ownership settlement, and retention housekeeping:
  217 tests across six files, including the configured type checks.
- Distribution: 1,176 tests across seven files.
- Core TypeScript, changed-oracle lint, mangle validation, minified public API,
  and production error erasure pass. The latter still checks 268 literals in
  ESM and CommonJS development/production bundles.

These are integration checks of unchanged accepted contracts. The earlier RED
and mutant experiments remain historical; this merge does not claim new kills.
The combined app measures 256,383 raw, 83,008 gzip, and 73,598 Brotli bytes under
the same exact-checkpoint command. Savings are 4,355 raw, 1,240 gzip, and 454
Brotli bytes. Lazy output is 37,840 raw, 13,729 gzip, and 12,586 Brotli bytes.
