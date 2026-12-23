# ESM packaging receivers, 2026-12-23

Base: `2a58e5947b0b5c5b4c562e3c7a987c6420149103`. This record identifies the uncommitted oracle inputs by their
SHA-256 digests below. It covers the removal of CommonJS package builds and
exports, and the conversion of the two mixed-format packaging tests to oracles.

## Contract and authority

The maintainer requested ESM-only packages on 2026-12-23. CommonJS builds,
`require` export conditions, and CommonJS declaration rewriting are retired.
The ESM guarantees remain unchanged:

- For every generated scalar row, settled insert/update and optional deletion
  survive a reopen through the installed ESM package. Authority: the
  [IndexedDB guide](../../collections/indexed-db-collection.md), Mutations and
  Utilities, and the original packed-consumer test on the base commit.
- For every generated ESM consumer, public row/key types and schema input/output
  domains determine which scalar calls and assignments TypeScript accepts.
  Authority: the same guide's Options, Schema Validation and Utilities sections,
  and the original portable-declarations test on the base commit.

The [runtime receiver](../../../packages/db/package-tests/indexed-db/packed-consumer-oracle.test.ts)
and [type receiver](../../../packages/db/package-tests/indexed-db/portable-declarations-oracle.test.ts)
own the public barrel, `src/index.ts`. They install actual built package and
runtime dependency tarballs, without source aliases. The existing IndexedDB
persistence owners keep their broader lifecycle laws. The browser smoke spec
keeps the original fixed ESM consumer; these new generators run in Node only.

## Evidence block

- **Law:** the two retained ESM laws above. The maintainer's ESM-only request
  removes the CJS domain; no ESM expectation was relaxed.
- **Reach:** both properties use 25 generated histories and fixed seed 20261223,
  beside a random campaign. Runtime constructions cover all four key-type ×
  retained/deleted cells with five bases each. Type constructions cover all
  three ESM resolvers, both key domains, and all three row-field domains with
  five bases each. Every required state has a bound omission control.
- **RED:** not applicable to this conversion over correct ESM behavior. The same
  oracle inputs pass against the original dual-format build and the ESM-only
  build. The initial shared-store fixture failure described below was a driver
  isolation defect, not a product RED result.
- **GREEN:** normal package runner report `e092daece3d2`: 25 runtime oracle
  registrations, 30 type oracle registrations and the 3 unchanged pack-hook
  tests pass. This run used no seed override, so its random campaign was fresh.
  Original-build report `47b60f35dfb1`, seed 20261223: all 55 oracle
  registrations pass. Their fixed-seed histories are identical.
- **Mutant:** a damaged packed ESM entry and an omitted update are rejected by
  the runtime comparison. Replacing the actual packed declaration
  `importData(items: Array<TInsertInput>)` with the output-domain `TItem` is
  rejected by the type comparison. Erasing compiler rejections is also
  rejected. These are bound calibrations, including real artifact/driver
  mutations; they are not automatic mutation-campaign kills.
- **Limits:** one settled scalar row, current Node/TypeScript, fake-indexeddb,
  string keys up to 12 code units and integer keys from -2 through 2; type
  consumers use required scalar fields and string-to-Date schemas. No native
  scheduling, concurrent writers, optional/union types, arbitrary transforms,
  or generated receiving claims for other adapters/frameworks.

The selected public barrel contains no automatic mutation sites. The original
build's full scoped gap report has zero mutants and zero gaps. The normal
package runner uses `--no-mutants`; its zero-gap report is baseline evidence,
not a mutation-coverage claim for build configuration or Collection internals.
No prior oracle budgets or automatic mutant kills existed for these two
ordinary tests.

Reach counts below include constructed and generated histories, excluding the
fixed regression histories and calibration executions:

| Receiver | State | Fixed campaign | Fresh random campaign |
| --- | --- | ---: | ---: |
| Runtime | number key | 19 | 16 |
| Runtime | string key | 26 | 29 |
| Runtime | populated reopen | 25 | 19 |
| Runtime | empty reopen | 20 | 26 |
| Types | Node16 | 16 | 11 |
| Types | NodeNext | 12 | 11 |
| Types | Bundler | 12 | 18 |
| Types | string key | 20 | 20 |
| Types | number key | 20 | 20 |
| Types | string field | 15 | 13 |
| Types | number field | 13 | 11 |
| Types | boolean field | 12 | 16 |

## Fixture isolation and runner correctness

The first concurrent original/candidate comparison found one clean type
calibration failing while another consumer mutated its declaration. pnpm's
hardlink installs shared the same declaration inode across temporary consumers.
The fixture now requests `package-import-method=copy` before any mutation.
A rerunnable filesystem probe found separate inodes and link counts `[1, 1]`
for copy installs, versus one shared inode and `[3, 3]` for hardlink installs.
Both complete comparisons pass with copied inputs. No model rule changed.

The normal package command now runs through `oracle-gaps`. Its wrapper checks
both the command status and the baseline report because a completed gap check
can return zero despite a failed baseline. Scratch controls accepted a clean
report, rejected a failed baseline, a provisional report and an empty baseline,
and propagated a command's nonzero exit status.

## Guide controls

- **ORC-001/002:** authority and limits appear beside each model. Expected rows
  are authored values; expected type rejections come from scalar-domain
  equality. Production semantics never calculate expectations.
- **ORC-003:** each file explains its contract, model, grammar, production path,
  observations and comparison cut beside the corresponding code.
- **ORC-004:** fixed histories retain the original ESM runtime case and three
  resolver cases. Removing key type, retention, resolver, scalar kind or quoted
  field names loses the corresponding distinction. Runtime strings include
  empty strings and arbitrary UTF-16; type fields include ordinary, dotted and
  spaced names. Boolean runtime keys, unsupported resolver names and an `id`
  value-field collision are outside the constructive grammars.
- **ORC-005:** child Node processes load installed tarballs; TypeScript compiles
  installed declarations with no aliases and `skipLibCheck: false`. Runtime
  observations include loader/process failures and all three settled snapshots;
  compiler observations include unexpected declaration diagnostics. No concrete
  missing-input hypothesis remains at these checkpoints.
- **ORC-006:** bound missing-entry, stale-write, changed-declaration, type-erasure
  and per-state omission controls pass. A setup crash is not counted as a kill.
- **ORC-007:** both campaigns share each property's grammar, model, driver,
  check and 25-run budget. Framework seed/path/property/unit replay is retained.
  The normal runner leaves the random seed unset; comparison runs pin it.
- **ORC-008/009:** both models are stateless projections. Runtime snapshots
  combine only settled source and optimistic rows; type domains are model-only
  descriptions of caller-declared scalar types.
- **ORC-010:** processes are awaited, Collections and connections close, consumer
  directories are cleaned, and mutated declarations/manifests restore in
  `finally`. Loader errors are compared as observations.
- **ORC-011:** no named common semantic fault requires another formulation;
  TypeScript is the independent type judgment, and authored rows supply the
  runtime judgment.
- **ORC-012:** this record identifies the checked inputs and the scope of the
  reported results.
- **ORC-013:** changed-value constructions distinguish stale writes; retained
  versus deleted rows distinguish empty reopen behavior; scalar candidates and
  schema string/Date cases distinguish widened or reversed public type domains.
- **ORC-014:** the new receiving claim is Node/fake-indexeddb only. The original
  real-browser smoke consumer remains unchanged. Electron's existing real
  runtime bridge was separately rerun successfully.
- **ORC-015:** every required state has a constructed minimum and a same-driver
  missing-state calibration. The measured counts above meet those minima.
- **ORC-016:** the new files register only `oracleProperty`. Fixed cases feed the
  shared model; generated TypeScript calls/assignments are judged by the same
  domain law. No ordinary unit test was added or edited; the two converted
  registrations were removed and the pack-hook tests remain unchanged.

No design-grammar trigger fired: two simple laws, stateless models, no semantic
model simplification, and no automatic mutation gaps.

## Other validation

On isolated Linux, workspace builds and all 27 public package export/type
checks pass, as do production error erasure and the three real Electron IPC
runtime bridge checks. The Electron binary was the exact pinned release.
ESLint, oracle typechecking, the unit-test ratchet and whitespace checks pass.
The DB production-size comparison removes 564 gzip bytes and 535 Brotli bytes;
all measured app scenarios retain identical shipped bytes. Test/model and
runner additions ship no library bytes.

Useful commands, with the required local dependency-check environment exported:

```sh
export pnpm_config_verify_deps_before_run=false
export npm_config_verify_deps_before_run=false
pnpm build
pnpm test:build
pnpm test:production-errors
pnpm --filter @tanstack/db test:indexed-db:package
pnpm exec oracle-gaps start --env-prefix TANSTACK_DB_ORACLE --package packages/db --config vitest.indexed-db.package.config.ts --source src/index.ts --seed 20261223 --contexts 2 --test-timeout 180000
pnpm lint:changed
pnpm size:compare --packages db --files
```

## Checked input digests

```text
35cd00dc9cc8d0d7d0e2eeb863a9583945515d6fcf3b7f69091be73194619fca  packages/db/package-tests/indexed-db/packed-consumer-oracle.test.ts
627c874db618ea2a055c43d0acb99c3e9ef527bd81d3932479d1b48963ba2192  packages/db/package-tests/indexed-db/portable-declarations-oracle.test.ts
b4bc657bf5e5ddd89e19ce253446b010ad1a072063ceda7c47ce559f79d88e47  packages/db/package-tests/indexed-db/packed-consumer.ts
2a4676121baeaf9b6c4afd9f0aa38ab41eb2f1cfe84ce3a67ebc7083207e7560  scripts/check-indexed-db-package.mjs
```
