# ESM packaging receivers, 2026-12-23

Base: `2a58e5947b0b5c5b4c562e3c7a987c6420149103`. Initial reviewed source head:
`113ea7a735df910b33a7810b243c7a3198c60981`, including its package manifests
and Vite build configurations. The original oracle inputs have the SHA-256
digests below. It covers the removal of CommonJS package builds and
exports, and the conversion of the two mixed-format packaging tests to oracles.

## Contract and authority

The maintainer requested ESM-only packages on 2026-12-23. CommonJS builds,
runtime JavaScript `require` export conditions, and CommonJS declaration
rewriting are retired.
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

## Review follow-up

This entry supplements the initial results above. Those results describe
`113ea7a735df910b33a7810b243c7a3198c60981`; they do not validate the later
oracle and runner changes described here.

The ORC-004 alphabet claim above was incorrect. The installed fast-check
4.11.0 default `fc.string` generates printable ASCII. A seed-1 sample of 5,000
strings contained 501 empty strings and no code units outside U+0020–U+007E.
The runtime receiver now states that actual domain explicitly. The initial
reach labels also came from histories; the repaired receiver derives key
types and reopened occupancy from observed rows. The type receiver derives
reach from actual ESM declaration resolution and the public `Collection.get`
signature, and obtains schema utilities through the configured factory path.

The package gzip/Brotli decrease above is caused by externalizing Pacer Lite,
whose inlining exception served CommonJS consumers. It is not an application
size saving: all measured application scenarios ship identical bytes. ESM
consumers now resolve the existing declared `@tanstack/pacer-lite` dependency.

Review probes found three CI integration failures on actual candidate builds:
the deleted CJS path gives `MODULE_NOT_FOUND`, requiring the packed ESM main
gives `ERR_REQUIRE_ESM`, and the extracted fixture without Pacer Lite gives
`ERR_MODULE_NOT_FOUND`. CI now uses an installed tarball consumer with the
complete runtime dependency closure and a package-specifier ESM import. Its
db-1 packaging checks use the same gap runner as the package command.

The receipt oracle extends the complete-execution requirement from AGENTS.md.
It varies omitted/duplicate/unknown files, per-file errors, test counts,
exclusions, nondeterminism, incomplete typechecks and tool status. On the
unchanged gate, report `receipt-red-fixed-loader` fails 20 of 45 registrations,
including the omitted-oracle and ordinary-file-error histories. This is RED
at the child-exit comparison; the earlier loader refusal is not RED evidence.
The repaired gate requires every expected file exactly once, no skipped tests,
no failures or exclusions, and successful typechecking of both TS oracles.

The artifact oracle enforces the already-adopted ESM-only distribution rule.
It distinguishes a valid ESM package from runtime `require` exports and stray
CommonJS JavaScript/declarations, while retaining JSON asset exports. Positive
ESM consumer checks alone accepted all of these wrong distributions. This
additional owner judges the packed build-check boundary; the barrel's zero
mutation sites remain no evidence about manifest/build policy.

The receiving scope remains Node/fake-indexeddb and the current compiler.
The unchanged browser smoke uses its own fixed expected values; it supplies
no generated or shared-model receiving claim for the new properties. Its
potential drift from the primary persistence owner remains a limit of that
separate witness, rather than evidence of generated browser conformance.

## Final review-fix evidence

The review-fix source revision and its input digests are recorded in the
following entry. The three independent reviews covered source head
`113ea7a735df910b33a7810b243c7a3198c60981`: GPT-6.1 Sol, GPT-6.2 Sol and Claude
Opus 5.5. The requested Astra, Opus 5.6 and Gemini alternatives could not run
because of model access or provider-budget failures. The maintainer approved
using accessible alternatives. The fixes after those reviews were checked
with the probes and oracle runs below.

- **Law:** retain the ESM persistence/type domains, enforce ESM-only packed
  output, and admit only complete oracle/typecheck receipts. The packaging
  checker also retains its existing metadata/declaration rejection, child
  failure information and ownership of its temporary output. No package law
  besides the approved retirement of CJS is changed.
- **Reach:** runtime key/reopen states come from returned rows. Type states come
  from resolved ESM declarations, the actual configured-schema overload and
  public Collection signatures. Both TS campaigns require their constructed
  states with five bases per construction. The validation-tool campaigns
  likewise retain five bases and 25 generated histories; their states come
  from delivered receipts, archive inputs and child diagnostics.
- **RED:** report `d565338d1349` rejects the unchanged receipt gate at the
  command-exit comparison. Corrected-fixture report `b729000ee458` rejects the
  unchanged artifact checker for runtime require exports and all three legacy
  output forms, while every clean ESM construction passes. An earlier
  node-only export fixture omitted a bundler fallback; that setup defect was
  repaired and is excluded from RED evidence.
- **GREEN:** the final full validation-tool report `e0d557440956`, seed
  20261223, passes all 76 artifact and 77 receipt registrations, without skips
  or nondeterminism. The final package command passes 25 runtime, 33 type and
  three unchanged pack-hook registrations in report `c1f7e3df7581`; both TS
  oracle files typecheck without diagnostics, exclusions or uncovered files.
- **Mutant:** all 113 automatic mutants in the three validation scripts are
  killed in `e0d557440956`, with zero gaps. No timeout is counted as a kill.
  The configured-schema overload mutant is rejected by the compiler-domain
  comparison, while a focused probe confirms that the former detached generic
  consumer accepts that mutant. Runtime damaged-entry/stale-write and direct
  schema-interface mutations remain bound calibrations.
- **Limits:** generated runtime receiving remains current Node/fake-indexeddb,
  one settled row, printable ASCII strings up to 12 code units and integer
  keys −2 through 2. Type receiving remains the current compiler, three ESM
  resolvers, required scalar fields and a string-to-Date schema. The validation
  tools use POSIX Node, controlled pack status/archives and real publint/ATTW;
  the 27 workspace checks separately receive real pnpm packing. No generated
  native-browser, arbitrary-schema, concurrent-writer or registry-selection
  claim follows from these results.

The validation-tool grammar varies package/subpath suffixes 0–99,
JavaScript values −100–100, export-map/array/nesting/subpath/JSON-asset choices,
module/declaration defects and successful/failed/signaled/unavailable packing.
The receipt grammar varies all three file targets, passing counts 1–40,
composed receipt defects, tool status 0/17 and unavailable-tool outcomes.
Every old construction, fixed history, seed and run budget remains. These
small process histories use `fc.noShrink`: the complete input is the failure
witness, and no generated input is excluded. This avoids repeated process
startup during reduction under the gap tool's ten-second mutant limit.

The first full tool check found 47 gaps. The repair added missing generator
axes and observations, then removed duplicate array traversal, an unnecessary
success sentinel, captured-output modes and forced removal of an exclusively
owned directory. A later check isolated three blind spots: false termination
messages, an output path coerced to `undefined` that writes into the caller's
package, and a metadata defect only publint rejects. The final check observes
those effects and kills their mutants. A single fixed metadata receiving
history supplements constructed reach so that the tool's scheduling budget
cannot end before an installed validator runs.

A separate order probe rejects an artifact with both an invalid module field
and a broken declaration under either validator order. The errors differ.
The independent model therefore supplies the set of applicable causes, as
AGENTS.md's implementation-freedom rule requires. It does not copy the
production short circuit. An overlapping-defects construction and an
unrelated-error calibration preserve that distinction.

Other final checks pass: both unchanged build-check regressions, all 27 public
packed package checks, the installed ESM smoke, minified API, SSR bundle and
production-error erasure. The built-dist gap run passes all 5,105 runtime
registrations. Its default package rootDir reports TS6059 for the existing
cross-package cold-IR receiver. A focused project with repository rootDir
checks the same four dist oracle files and their imports successfully, without
suppressing diagnostics. The initial workspace build, real Electron bridge and
size results above remain applicable because the review fixes change tooling,
receiver observations and one production comment. The package-size delta is
Pacer Lite externalization; every measured application scenario is unchanged.

The two initial models remain stateless (ORC-008), with actual runtime/compiler
receiving observations (ORC-005/009/015). The new receipt and artifact models
are also stateless. Their defect axes distinguish omission, wrong format,
wrong validator, lost diagnostics and leaked or overwritten files
(ORC-004/006/013). Their controlled packer premise is explicit and receives
real-packer evidence in the 27 public checks (ORC-014). All files register
through oracleProperty, and fixed histories use the same model, production
driver and comparison (ORC-016). Checked-JavaScript typechecking runs before
the root tool command; both TS receiver files are covered by DB's tsconfig.
The earlier ORC-001–016 controls remain, with these corrections and additions.
The design-grammar trigger from multiple gaps in the validation functions was
applied to their inputs, admission, failure information and resource release.

## Final normal campaigns and replay

The final normal commands leave the random seed unset: package report
`c1f7e3df7581` and validation-tool report `cd427c514b55` pass all 61 and 153
registrations, respectively. The root command's explicit checked-JavaScript
compilation passes before its gap check.

A source-level authored mutant removes the ESM-only policy call and restores
CommonJS admission. It is killed at `artifact check`, law `ESM-only
distribution`, in the captured run and in a fresh direct replay. Both runs use
seed 3, path `0`, property `package-tests.esm-artifact`, and unit `random seed:
generated`, with the evidence store disabled. The first invocation omitted the
CLI seed option and failed during setup; it is excluded. The successful replay
passes `--seed 3` as well as the framework replay selectors.

```json
{
  "id": "restore-commonjs-admission",
  "source": "scripts/check-built-package.mjs",
  "find": "    checkEsmTarball(tarball)",
  "replace": "    void tarball",
  "intent": "Restore the original build check's acceptance of CommonJS distribution artifacts",
  "author": "Codex root, self-generated from the reviewed policy gap"
}
```

For a direct replay, place that JSON in a directory and use:

```sh
TANSTACK_DB_ORACLE_PATH=0 \
TANSTACK_DB_ORACLE_PROPERTY=package-tests.esm-artifact \
TANSTACK_DB_ORACLE_UNIT='random seed: generated' \
pnpm exec oracle-gaps start --env-prefix TANSTACK_DB_ORACLE --package . \
  --config scripts/package-checks.vitest.config.mjs \
  --source scripts/check-built-package.mjs --seed 3 --contexts 2 \
  --mutants /path/to/mutants --only authored:restore-commonjs-admission \
  --no-store --test-timeout 600000
```

The exact reviewed receipt gate also incorrectly accepts 25 of 25 generated
receipts in each of 11 isolated invalid regimes: omitted/duplicate/unknown
files, file failures, exclusions, skipped tests, nondeterminism and four
incomplete typecheck regimes. That is 275/275 (100%) within these declared
invalid regimes, with varied file targets and passing counts at seeds
20261223–20261233. It is not an estimate of their frequency in real CI.
The new generated receipt law rejects these regimes and their compositions.

Reach below sums constructed and generated histories in each final normal
campaign, excluding fixed histories, calibrations and determinism units.

| Receiver | State | Fixed campaign | Fresh random campaign |
| --- | --- | ---: | ---: |
| `indexeddb.package.esm-persistence` | empty reopen | 20 | 26 |
| `indexeddb.package.esm-persistence` | number key | 19 | 16 |
| `indexeddb.package.esm-persistence` | populated reopen | 25 | 19 |
| `indexeddb.package.esm-persistence` | string key | 26 | 29 |
| `indexeddb.package.esm-types` | Bundler | 12 | 18 |
| `indexeddb.package.esm-types` | ESM declarations resolved | 40 | 40 |
| `indexeddb.package.esm-types` | Node16 | 16 | 11 |
| `indexeddb.package.esm-types` | NodeNext | 12 | 11 |
| `indexeddb.package.esm-types` | boolean field | 12 | 16 |
| `indexeddb.package.esm-types` | configured schema overload resolved | 40 | 40 |
| `indexeddb.package.esm-types` | number field | 13 | 11 |
| `indexeddb.package.esm-types` | number key | 20 | 20 |
| `indexeddb.package.esm-types` | string field | 15 | 13 |
| `indexeddb.package.esm-types` | string key | 20 | 20 |
| `package-tests.complete-receipt` | command error | 9 | 8 |
| `package-tests.complete-receipt` | duplicate file | 8 | 6 |
| `package-tests.complete-receipt` | empty registration | 7 | 8 |
| `package-tests.complete-receipt` | excluded file | 8 | 7 |
| `package-tests.complete-receipt` | failed test | 9 | 6 |
| `package-tests.complete-receipt` | file error | 7 | 5 |
| `package-tests.complete-receipt` | nondeterministic | 9 | 7 |
| `package-tests.complete-receipt` | omitted file | 15 | 11 |
| `package-tests.complete-receipt` | provisional | 12 | 5 |
| `package-tests.complete-receipt` | receipt delivered | 98 | 91 |
| `package-tests.complete-receipt` | skipped test | 6 | 5 |
| `package-tests.complete-receipt` | skipped typecheck | 7 | 7 |
| `package-tests.complete-receipt` | tool missing | 12 | 19 |
| `package-tests.complete-receipt` | type error | 8 | 6 |
| `package-tests.complete-receipt` | unchecked oracle | 10 | 6 |
| `package-tests.complete-receipt` | uncovered oracle | 11 | 6 |
| `package-tests.complete-receipt` | unknown file | 6 | 6 |
| `package-tests.esm-artifact` | CJS declarations | 5 | 5 |
| `package-tests.esm-artifact` | CJS directory | 7 | 6 |
| `package-tests.esm-artifact` | CJS file | 7 | 5 |
| `package-tests.esm-artifact` | ESM only | 41 | 41 |
| `package-tests.esm-artifact` | JSON asset | 39 | 43 |
| `package-tests.esm-artifact` | array fallback | 8 | 7 |
| `package-tests.esm-artifact` | broken declarations | 5 | 5 |
| `package-tests.esm-artifact` | broken module field | 11 | 11 |
| `package-tests.esm-artifact` | failed pack | 15 | 13 |
| `package-tests.esm-artifact` | main without export map | 24 | 26 |
| `package-tests.esm-artifact` | missing packer | 9 | 12 |
| `package-tests.esm-artifact` | nested conditions | 26 | 24 |
| `package-tests.esm-artifact` | overlapping package defects | 7 | 6 |
| `package-tests.esm-artifact` | public subpath | 21 | 25 |
| `package-tests.esm-artifact` | runtime require | 10 | 11 |
| `package-tests.esm-artifact` | signaled pack | 11 | 12 |

## Review-fix input identity

The package manifests, Vite configurations and installed dependency lock remain
those at initial source head `113ea7a735df910b33a7810b243c7a3198c60981`. The
review-fix source commit is recorded below after its creation. These digests
identify every changed executable source/driver/config input of the follow-up.

```text
505bae43e1ab1246bf9100e81e80cbbb37d62f6edd3211b57017661647272a92  .github/workflows/pr.yml
f9d1fa0bef066cee91c0adaf3ef5aa0a37594705119eb361fb91dd9248f15851  packages/db/package-tests/indexed-db/packed-consumer-oracle.test.ts
58dca52e7a5225b15eb25f94771602096421d69c084d6f060f616dc9b3a13f0c  packages/db/package-tests/indexed-db/portable-declarations-oracle.test.ts
3a466fcec6331309bba3bb597c71ed0714ac70b301b6ef230b931b1a9b845f1c  packages/db/package-tests/indexed-db/packed-consumer.ts
5b037f4e9e87abbc95476ecbede50e8d1247571a6bfcf766a3599b640c746428  packages/db/src/collection/validate-config.ts
143f4babf08dac34ed12972a8dd14d814706bd9cddf6ebe1717955cb2e1ade39  scripts/check-built-package.mjs
209c1d28244335721f95aa1dfbf23f015bd4f5bdd5fea19466b47a73fe3f0022  scripts/check-indexed-db-package.mjs
7bec31270300da022a25038af45522cf574a85597d7acc70ca083a886531b073  scripts/ci-tests.mjs
b9b4e4d38015ae27d4d9d95d138a20fe3acb3e1928986b4e0ae12e5f764bd534  scripts/check-package-checks.mjs
8eb043389db053adbc4d91e561bf4d2483fd8ef529ea6c372151aa5bab520dd8  scripts/check-packed-db.ts
db65418f5ce53264fbe8467a8de76f7ea134bd7afad550dbcd0933c52bd1e43c  scripts/package-checks.vitest.config.mjs
21d61597bc7a1fc9a2488d552c0a40cf98068d00a44f408eaca11265f49c4989  scripts/package-checks/esm-artifact-oracle.test.js
6c6ae7f989e8c5e0b4250ffd636b0bb70198ae1728a18e9bac39ad24fdb37fbc  scripts/package-checks/package-test-receipt-oracle.test.js
32c412834c916f7f9676dae4a7408cc92771ad67af6a10ddf0bf4093336765bd  scripts/run-oracle-checks.mjs
```

Review-fix source revision: `5a6019f03b8cf20e079bdc9ed73314851e2a1a25`. The following record-only
commit adds this identity; it changes no executable input. Captured and direct
replay input identity: `983290181f8e`, with no reused evidence in either run.
The replayed policy-removal mutant fails the same artifact-admission law.

## Historical RED commands

These commands ran the extended oracle inputs on the unchanged gate/checker,
before the corresponding production edits. The recorded reports retain those
historical inputs; running the commands on the fixed source now gives GREEN.

```sh
pnpm exec oracle-gaps start --env-prefix TANSTACK_DB_ORACLE --package . \
  --config scripts/package-checks.vitest.config.mjs \
  --source scripts/check-indexed-db-package.mjs --contexts 2 \
  --no-mutants --seed 20261223 \
  --out "$PWD/review-validation/receipt-red-fixed-loader"

pnpm exec oracle-gaps start --env-prefix TANSTACK_DB_ORACLE --package . \
  --config scripts/package-checks.vitest.config.mjs \
  --source scripts/check-built-package.mjs,scripts/check-indexed-db-package.mjs,scripts/run-oracle-checks.mjs \
  --contexts 2 --test-timeout 600000 --no-mutants --seed 20261223 \
  --out "$PWD/review-validation/artifact-red-valid-fixtures"
```

Each start was followed by `oracle-gaps watch --log <printed-path> --pid
<printed-pid>` until its `done` line. The first report's command-exit comparison
rejects omitted/duplicate files, ordinary-file failures, exclusions, skips,
nondeterminism and incomplete typechecks. The second report's artifact
comparison rejects JavaScript require exports and CJS JavaScript, declaration
and directory output; its clean ESM constructions pass.

## CodeRabbit receiving-fixture follow-up

CodeRabbit review `6486599848` covered
`4babb820db8a7e0c00f7fd19b9e7eee83ec317cb`. Both controlled command fixtures
included `/usr/bin` and `/bin` in their child `PATH`. A host installation of
pnpm there could defeat the missing-tool histories. A focused probe placed a
harmless pnpm sentinel in a relocated host search directory: both real commands
selected it and exited 17. Searching only the fixture directory instead gave
ENOENT and status 1. This is command-selection evidence, not an installation
into the host's system directories or product RED evidence.

Both production drivers now search only their controlled binary directory.
The artifact fixture supplies Node, tar and gzip explicitly. Its first isolated
Linux run omitted gzip, which tar requires, and failed 46 of 76 artifact
registrations in provisional report `8ee1a06b3a53`. A direct tar probe confirmed
the missing gzip error. That setup failure is excluded from product evidence.
No production code, model, law, history, calibration or run budget changed.

- **Law:** reuse the complete-receipt and ESM-distribution laws, with the
  existing controlled-tool premise. The change repairs that premise.
- **Reach:** the final normal run enters `tool missing` and `missing packer`
  in five constructed histories per fixed and fresh random campaign. Each
  existing construction still reaches its required state.
- **Before:** the ambient-tool probe above distinguishes command selection.
  There is no new product RED claim because production is unchanged.
- **GREEN:** `node scripts/check-package-checks.mjs` passes all 76 artifact
  and 77 receipt registrations in normal report `07dfe9e48cfa`, after its
  explicit strict checked-JavaScript compilation. Lint, formatting and the
  unit-test ratchet pass.
- **Mutant:** full gap report `d0b3f07746ef`, seed 20261223, kills all 113
  automatic mutants with zero gaps, exclusions or nondeterminism. All 113
  stable keys killed in `e0d557440956` remain killed, with no removed or new
  keys. No timeout supplies a kill; evidence reuse is zero.
- **Limits:** these remain POSIX controlled-tool receivers. The probe relocated
  the host search directory instead of modifying `/usr/bin`. The distribution
  policy checks runtime JavaScript require conditions, `cjs/` directories and
  `.cjs`/`.cts` files; it does not classify arbitrary `.js` contents. The
  coverage map now states those exact forms.

The installation guidance also now distinguishes the Svelte toolchain from
direct Node access. Dynamically importing the actual Svelte package in a
scratch Node consumer gives `ERR_PACKAGE_PATH_NOT_EXPORTED`, because its runtime
export uses the `svelte` condition. Direct Node guidance names `@tanstack/db`.
No package export or product promise changed.

The prior ORC-001–016 audit continues to apply to the unchanged laws, models,
histories and checks. This follow-up repairs the controlled-tool premise
(ORC-005/014) and repeats generated reach and sensitivity evidence
(ORC-006/007/015). Cleanup remains in each production driver's `finally`
(ORC-010); no model state or second formulation was introduced
(ORC-008/011). The earlier design-grammar analysis remains applicable to the
unchanged models and histories. The four follow-up items
(three review findings and the discovered gzip dependency) are resolved.

The following digests identify the executable follow-up inputs on top of the
reviewed head; all owned production inputs remain unchanged:

```text
222244117ed1711c582c8fb019476ffedc81a63a56431c61150462c250d79a8e  scripts/package-checks/esm-artifact-oracle.test.js
d8ff54b6d608419c2b9978ad4edf0bb4b10616a7065ec970bc3b10099521c3d6  scripts/package-checks/package-test-receipt-oracle.test.js
```

## Release-range follow-up

CodeRabbit architecture review `6486939275` covered
`62b479fefccc8b167ba7eafd1029439129eba8e3`. It identified a real migration
hazard: an older adapter's CommonJS build can accept the new core's peer range
and fail when it requires that core. The reviewed major changeset does not
exclude this combination during the RC window.

`CONTRIBUTING.md`'s Changesets policy explicitly advances a candidate for either
a minor or major change; stable packages keep ordinary semver. A read-only
Changesets plan passed through the actual `versionForRcRelease` function yields
core `1.0.0-rc.2`, Query Collection `2.0.0` and Offline Transactions `2.0.0`.
Both older adapter manifests' `^1.0.0-rc.0` peers accept that core according to
semver. A scratch CommonJS adapter using the exact current core export map
fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. This is a loader/range probe, not
an installation of an older published adapter.

The adopted RC version policy and the requested CJS retirement permit this
breaking candidate. A new core major line or continued CJS compatibility would
change those decisions. They are not introduced here. The installation guide
and changeset now require a coordinated package upgrade, or pinning the previous
compatible dependency set while keeping older CommonJS builds. Dependency
resolution alone does not enforce that migration. This records an accepted
release-design consequence, not a new compatibility guarantee or a repaired
runtime defect. The executable inputs and validated reports above are unchanged.

## Maintainer release-type correction

Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-23: use minor bumps
for this change during the RC period. All 24 entries in
`remove-commonjs-support.md` now request minor releases. This supersedes the
major release plan recorded above; that section retains its historical evidence.

A fresh read-only Changesets plan passed through `versionForRcRelease` yields
core `1.0.0-rc.2`, Query Collection `1.6.0` and Offline Transactions `1.3.0`.
The coordinated-upgrade guidance still applies. Production code and oracle
inputs are unchanged, so the recorded runtime and mutation evidence remains
applicable.
