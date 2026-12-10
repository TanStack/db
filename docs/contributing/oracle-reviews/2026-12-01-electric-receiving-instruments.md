# Electric receiving instrument repairs

Reviewed production HEAD: `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`.
The source hashes below identify the tested oracle overlay.

Scope: oracle comparisons, raw observations and receiving diagnostics only. Shipped production and the installed SDK remain unchanged. This record covers the frozen v116/v117 guard/reset repair; it supplies no evidence for the separately accepted retain-newer-outage history.

The shared guard check now judges publication phase/order, permits contract-valid error wording, and compares actual deciding causes/frames before host serialization. Final reset checks conserve both authored rows in public and durable output and require actual completed-source application. The exact registered raw SDK/native-tempdir/OPFS callbacks retain a completed semantic verdict beside later cleanup or page/context diagnostics.

## Exact final results

| Path | Guard normal fixed/random | Guard clean/control registrations | Receiving fidelity | Reset complete property |
| --- | --- | --- | --- | --- |
| Controlled Browser/native SQLite |25 pass /13 semantic RED (I08=5,O20=4,O21=4)|19/19|shared SDK/host boundaries below|not this receiver|
| Installed SDK/native SQLite |26 pass /12 semantic RED (4 each)|19/19|8/8|20/20|
| Installed SDK/Chromium OPFS |25 pass /13 semantic RED (I08=4,O20=5,O21=4)|19/19|8/8|20/20|

Every selected normal/control comparison reached its intended receiving path; there were no final v116 setup/checkpoint/outer-timeout failures. Each path's 24 passing constructed normal units reaches its named states in five randomized histories. Random generated units can select an existing defect, explaining the fifth I08/O20. Fixed seed remains 2611 and authored run budget 8; reset fixed seed 2209/run budget 3. All old scenarios/replay coordinates are preserved. Per-registration histories, actual framing, seed/path, checkpoint/law/difference, raw failure and log SHA are in `cr-receivers-g02-v116-guard-{controlled,native,opfs}-ledger.json`.

All four first-acceptance cause/frame calibrations remain blocked: their selected clean baseline fails the existing O21 first guarded acceptance law. They earn no kill credit. Law-valid decided-failure pure-checker controls reject the detached causes/frames, but they do not replace the blocked live evidence.

Reproduce the normal guarded campaigns and complete reset property from the
repository root. The guarded commands are expected to report the production
REDs above until those defects are repaired.

```sh
pnpm --config.verifyDepsBeforeRun=false --dir packages/browser-db-sqlite-persistence exec vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/multi-tab-electric-oracle.test.ts -t '^browser[.]electric-guarded-admission(?: | > )(?:fixed seed [0-9]+|random seed):'
pnpm --config.verifyDepsBeforeRun=false --dir packages/browser-db-sqlite-persistence exec vitest run --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false tests/electric-source-delivery-sdk-oracle.test.ts -t '^browser[.]electric-guarded-admission-sdk(?: | > )(?:fixed seed [0-9]+|random seed):'
pnpm --config.verifyDepsBeforeRun=false --dir packages/browser-db-sqlite-persistence exec vitest run --config vitest.adapter-oracles.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false e2e/electric-source-delivery-sdk-oracle.browser.test.ts -t '^browser[.]electric-guarded-admission-sdk[.]opfs(?: | > )(?:fixed seed [0-9]+|random seed):'
pnpm --config.verifyDepsBeforeRun=false --dir packages/browser-db-sqlite-persistence exec vitest run --config vitest.adapter-oracles.config.ts --maxWorkers=1 --coverage.enabled=false --typecheck.enabled=false e2e/electric-source-delivery-sdk-oracle.browser.test.ts -t '^browser[.]electric-reset-delivery-sdk[.]opfs(?: | > )'
```

Both package typechecks, helper 3/3, comparison 5/5, targeted ESLint (0 errors; 12 existing warnings), and diff checks pass. The earlier v114 full lint:changed passed. The parent owns the consolidated final-source full lint.

## Instrument challenges and restoration

Seven deliberate instrument regressions are rejected by 28 selected controls on exact clean v116 baselines:

- 16 actual-OPFS checker calibrations reject an old eventual-state allowlist (6), lost fifth-cause/frame judgment (4), lost terminal-cause/frame judgment (2), and row1-only final reset comparison (4). Each failure says the weakened check wrongly accepted the corruption; no setup failure is credited.
- 12 post-recording receiving regressions detect lost completed observations: raw SDK resource cleanup (4), outer native tempdir cleanup (2), and an OPFS secondary-only throw before returning its trace (6).

`g02-v117-instrument-ledger.json` retains every challenge's raw log, digest, intended failure classification and count. These are instrument-regression rejections, not production-mutant closure for I08/O20/O21. After all challenges, `results/prep-review-g02-v117-restored.json` equals the 16-file local/archive/remote manifest below. The runner verified all 338 production hashes against `g02-v113-production.json` before writing the restored manifest. No commit, forge action, SDK patch or VM lifecycle action occurred.

## Why the setup watchdog changed

Before further OPFS challenges, a shared scratch probe preserved the same first-request Promise after its original 2s timer and stopped before replying or comparing product behavior. Twelve valid guard/reset/seed/prefix timelines include three late starts: guard 2.269s, prefix 2.041s, reset 2.225s. At each original crossing a real worker CREATE TRIGGER request was outstanding, then responded and source startup/fetch proceeded. High load alone was not the diagnosis. Thirteen earlier tracer/ASI attempts remain explicit instrumentation nonresults.

`electric-startup-watchdog-evidence.md`, `electric-startup-valid-ledger.json` and `electric-startup-instrumentation-nonresults.json` preserve exact source events, request/response IDs/times, inputs and limits. The harness adds an explicit 10s initial-baseline helper. Other checkpoint watchdogs remain 2s. The guarded outer allowance restores the framework's 120s default for unchanged 8 authored runs; passing five-history OPFS units already took 19.4–28.4s under the former 30s allowance. Reset already used 120s. These are harness limits, not public progress deadlines; no extra restore/read/drain or source-completion premise changed.

## Independent follow-ups and limits

Both final independent rechecks found no supported source blocker for this frozen repair: `fresh-review-electric-followup.md` and `fresh-review-receiving-followup.md`. They verified the exact source hashes, result classifications, setup rationale and seven instrument modes. Product I08/O20/O21 remain open; O21 cause calibrations remain blocked. Bounded histories do not prove all histories, and authored page framing does not prescribe actual SDK subscriber counts. #2265 utility timing remains free.

The user later accepted retaining a newer outage when an older received response applies. Its approved additive plan and existing `2026-12-01-electric-outage-response-order.md` decision record are separate. No result here establishes that new schedule.

## Final source SHA-256

The exact formatted tar was retrieved after verifying no local edits since freeze. Its member hashes match the separately downloaded remote JSON and restored snapshot.

```json
{
  "packages/db/tests/receiving-diagnostics.ts": "9d8173eae96b4a16c3d077f84e26cf31cc4ca386cc01d9a99aa5bb00c1f4a030",
  "packages/db/tests/receiving-diagnostics.test.ts": "066fbaef0917a48df043972877958ca273afae9d8ed6405f1c670370c59b15d7",
  "packages/electric-db-collection/tests/electric-guarded-admission-oracle.ts": "9754de3f7ad9b4b964eec0d96ea63bf7ed47f6bf6c51ec48d89466210b46382f",
  "packages/electric-db-collection/tests/electric-guarded-admission-comparison.test.ts": "04a7bf7340726d0f13cd52781a1c52b4bbb35a5313d9964d1bd668dcc82008da",
  "packages/browser-db-sqlite-persistence/tests/electric-guarded-admission-sdk-driver.ts": "dacc5ce97efc5a20606e7538551acf5d90660680ea1695414681637361f6f04a",
  "packages/browser-db-sqlite-persistence/tests/electric-guarded-admission-observations.ts": "1282446802b88ab4d0dbb4fcd15aaff453d94183db55c9cc60469bd73161c0da",
  "packages/browser-db-sqlite-persistence/tests/multi-tab-electric-oracle.test.ts": "f2609ef10acb3315c6fde479ed2e8eee64285f713709cb5cce1e27ab0342b2fb",
  "packages/browser-db-sqlite-persistence/tests/electric-source-delivery-sdk-oracle.test.ts": "7a7d0eee4af2b8adc21af086a191121498e08b55d52861745c88007223e59b1f",
  "packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk-oracle.browser.test.ts": "e68cbf8e3b32e3ca23c1d17a51ce3eacf53e2a6f69c38047b4272a465457f982",
  "packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk.opfs.ts": "9c19e3cb6244e007e2895f83cbe047bbb356c3274a1a3b015d69f11066f6afb8",
  "packages/browser-db-sqlite-persistence/tests/electric-reset-delivery-driver.ts": "04ddcd7b36638e4790c2f3ff5419de8769365f9fb81dc03e719f3f1e07631713",
  "packages/browser-db-sqlite-persistence/tests/electric-reset-delivery-oracle.ts": "265759d945a4708c5a9873c378902af727327da26bb15af7106089644abf6a84",
  "packages/browser-db-sqlite-persistence/tests/electric-guarded-admission-receiving.ts": "c9581bed9f4601124780946d8389e75c34b7d2489873fa34b0785a0b10b6178f",
  "packages/browser-db-sqlite-persistence/tests/electric-guarded-admission-receiving.test.ts": "4df68105233a2e5b58cd6525fcadf53c730a33191c21bea08ba306cd99807e33",
  "packages/browser-db-sqlite-persistence/tests/opfs-fixture-cleanup.test.ts": "a0d262fac0478d8283718f82ec6fa7dfa4029276e1fe03733f103a210531adb2",
  "packages/electric-db-collection/tests/electric-oracle-lifecycle.ts": "b69ccdef7fcc04b02652292e2d1a8d1bb64157cf426482b5c14a20399fe0960d"
}
```


## Oracle rubric outcomes for the frozen repair

| Requirement | Evidence or limit |
| --- | --- |
| ORC-001 | Existing shared-source publication, Electric health/error and glossary frame laws; the later causal law is explicitly separate. |
| ORC-002 | Authored provider prefixes determine allowed public rows and order; original report/receipt objects supply error-identity truth before serialization. |
| ORC-003 | Law, independent model, phase grammar, production observations and comparison cuts remain distinguishable in the owner and directly named drivers. |
| ORC-004 | Original scenarios, both callback framings, fixed histories and budgets remain; held/refused/accepted ordering and final two-row conservation have distinguishing controls. |
| ORC-005 | Controlled native, installed SDK/native and actual SDK/OPFS comparisons ran; host-local cause/frame relations precede JSON. Every promised final reset row is recorded. |
| ORC-006 | Nineteen passing control registrations on each guard path, full reset controls and 28 intended instrument rejections; four O21 clean baselines remain blocked and receive no kill credit. |
| ORC-007 | Existing IDs, seed 2611/budget eight and reset seed 2209/budget three retain fixed/random parity and their direct replay interface. No new replay coordinates are claimed here. |
| ORC-008 | Phase and chronological source-prefix distinctions reject future and backward publications that an eventual-state set cannot distinguish. |
| ORC-009 | Response receipt, acceptance, applied receipt, authoritative base and subscriber publication remain separate observations. |
| ORC-010 | Actual raw recording, native directory and OPFS page/context paths preserve primary semantic observations beside secondary diagnostics; body failures keep their causes. |
| ORC-011 | No new concrete shared row-model fault requiring a second expected-value formulation was identified in this repair; the later causal model is separate. |
| ORC-012 | This exact-source record states completed evidence, independent review and unresolved product/calibration work. It makes no whole-cluster closure claim. |
| ORC-013 | Four/five failures, held/refused versus accepted rows, alternate error wording, row-two omission/value corruption and empty reservation controls distinguish the named boundaries. |
| ORC-014 | The same judgments receive controlled, real installed-SDK/native SQLite and actual OPFS observations. Receiving fidelity uses actual registered callback boundaries. |
| ORC-015 | Each passing constructed normal unit reaches its named states in five randomized histories. Failing units are recorded as failures; no successful full-campaign reach is inferred from them. |
| ORC-016 | Product checks and bound calibrations register through oracleProperty; ordinary helper/fidelity regressions remain in ordinary test files. |

