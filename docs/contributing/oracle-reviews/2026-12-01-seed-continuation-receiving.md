# Seed continuation receiving evidence before production repair

The production source still matches the 338-file manifest captured for the
external review of `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`.
This record describes the v110 instruments. It establishes no production GREEN
or bug-class closure.

## Law and independent judgment

A compatible source progress token identifies the complete provider
materialization. D13 permits a provisional hydration seed to differ from the
persisted row at restore. D17 permits an ordinary partial source write to merge
that seed. Those permissions do not certify the resulting seed-contaminated row
as the provider's complete result at its next token.

Authority: the glossary's source progress token; D13/D17 in
[the metadata decisions](2026-10-22-sync-metadata-session.md); and the November 25
[source-publication decision](issue-2209-investigation.md).

`source-progress-seed-continuation-oracle.ts` independently folds one authored
provider row with a partial update to its second field. It checks the complete
durable row whenever the successor remains compatible. An incompatible
predecessor can instead select an authoritative replacement. The model uses no
production merge, seed-protection, or compatibility classifier.

The grammar preserves eight runs, fixed seed 2220043, both campaigns, and six
constructed states: no/equal/different seed, before restore or after startup.
The structural choices do not shrink into a different receiving regime; numeric
values still shrink. There is no optimistic transaction in this grammar.

## Receiving checkpoint and calibration

The core driver awaits the actual applied receipt of its source write. The SDK
driver records original source writes, receipts, `markReady`, and `fail`. It
arms its listener before supplying the authored successor. Both drivers copy
their completion observations before the final durable read.

An empty reservation receipt does not establish completion of a later response.
The shared comparison and reach check reject missing completion events or an
empty receipt alone. This is a receiving premise, not a new public scheduling
deadline or a required recovery strategy. Both bound calibrations preserve all
row/token observations and replace only that completion evidence.

The instrument challenge changes only `entry.writes > 0` to `>= 0`. The clean
native SDK history passes; the empty-only corruption is then incorrectly
accepted. The calibration explicitly rejects that matcher at law
`seed receiving completion`. The final matcher is restored byte for byte.
`prep-review-v110-seed-mutant-integrity.json` records equal before/after hashes
and all 338 unchanged production hashes. This is an oracle calibration, not a
production mutation or a timeout-based kill.

## Executed results

All three v110 commands select the complete fourteen normal fixed/fresh units
and both new completion calibrations, using the same shared model and check.

| Receiving path | Semantic certification REDs | Passing normal units | Passing completion calibrations |
| --- | ---: | ---: | ---: |
| Core persisted Collection / Node SQLite | 6 | 8 | 2 |
| Installed Electric SDK / native SQLite / Browser coordinator | 6 | 8 | 2 |
| Installed Electric SDK / Chromium OPFS / Browser coordinator | 6 | 8 | 2 |

The eight normal positive units on each path are no/equal-seed constructions in
both timings and campaigns. Each reports five reached histories. Failing units
preserve their counterexamples and replay coordinates; their early failures
are not successful completed-campaign reach counts. No setup or completion
premise failure appears in these v110 runs.

The minimal distinguishing result remains provider `{id:1,a:0,b:1}` versus
compatible durable/public `{id:1,a:1,b:1}` at the same successor token. Both
restore-relative timings reproduce it. An error at the initial HTTP request or
an unadvanced predecessor is not credited as that certification RED.

Core and Browser package typechecks and focused ESLint pass. Exact formatted
inputs are recorded in `prep-review-v110-seed-formatted-hashes.json`. Logs are
`prep-review-v110-seed-{core,native,opfs,core-tsc,browser-tsc,lint}.log` and
`prep-review-v110-seed-empty-receipt-mutant.log`. Earlier v102 startup timeouts
remain setup-only historical results; no repository deadline was widened.

The exact test-source hashes are:

| File under `packages/` | SHA-256 |
| --- | --- |
| `db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle.ts` | `829df2c03d44f7ce0678a1c35ff95988af618db62b1f493ea74d5c3e806f622b` |
| `db-sqlite-persistence-core/tests/source-progress-seed-continuation-driver.ts` | `ab864a3542a8535c139f676ab08bbe32ca77609dd70c43f4959851486db8c8e7` |
| `browser-db-sqlite-persistence/tests/electric-seed-continuation-sdk-driver.ts` | `ae5761b1bb1f0c62bfed93e3b8e58cbdf173b98178768ee7b7b1f427876a32c5` |

Every path's fixed-seed before-restore failure is seed 2220043, path
`0:0:0:0:0`; after-startup is path `0:0:0:0`. Both fail at `certified durable
successor`. The OPFS property is
`browser.electric-seed-continuation-sdk.opfs`; a direct replay selects its
`random seed: different seed before-restore reaches a source continuation`
unit with that seed/path, or the corresponding after-startup unit and path.
The core, native SDK, and OPFS fresh campaign seeds are respectively
−1084577721, 1487720339, and 1977318819. All eighteen failed registrations are
classified under the same certification law; no failure is a receiving premise
or setup error.

## Remaining work and limits

Fresh independent oracle review precedes production repair. Production GREEN,
original-defect and neighboring incorrect-implementation checks, and changed
function gap closure remain required. The older different-seed calibrations
whose clean baseline already fails cannot receive kill credit yet.

These receivers cover one eager untagged row, two integer fields, a provisional
seed, one source continuation, and the stated host/SDK paths. They establish no
arbitrary provider scheduling, nested field, optimistic transaction, or
mixed-transport guarantee. The maintainer's SDK exclusion remains in effect.
