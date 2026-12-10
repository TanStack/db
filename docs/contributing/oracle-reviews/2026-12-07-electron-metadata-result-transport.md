# Electron metadata result transport, December 7

This independent continuation repairs receiving support. It changes no product
law, reference model, history grammar, comparison, production source, or run
budget. The checkout base is `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`;
the accompanying source manifest identifies the frozen r5 receiving support and
named-detail r4 sources used for these runs.

## Observed failure and cause

The original stdout result transport passed the 1 KiB padding control and failed
the 8 MiB control. Awaiting `process.stdout.write`'s callback still left the full
transport suite at thirteen passes and one `Unable to deserialize cloned data`
failure. This is a receiving failure before metadata comparison, not a metadata
law violation or a mutant kill.

A separate diagnostic checkout recorded the emitted V8 byte length and SHA-256,
then captured the exact received stdout. Electron 42.11.18 interleaved a
three-line `No handler registered for 'atomic-reload:reader'` diagnostic inside
the large base64 result write. The same diagnostic followed the completed small
frame. Removing only those exact diagnostic bytes reconstructed the complete
8,395,236-byte serialized result with the emitted SHA-256:
`73f13722f9eba61f82824db399db0c161d9306b368e32300257329a545320dd8`.
The parent Node runtime successfully decoded that reconstructed result, including
all 8,388,608 padding characters. The evidence establishes interleaving, rather
than an incompatible V8 representation or missing result bytes.

A separate logging-only receiving probe identifies the late renderer invocation
as `reserveLeadershipTerm` with `observedTerm: 0`, after main disposal finishes.
The preceding `loadResumeSnapshot` invocations finish before disposal begins.
This probe adds diagnostic IPC calls and is separate from the unchanged
campaign. It does not establish a public metadata defect or a promise that
coordinator disposal cancels every previously scheduled operation. The
transport repair neither filters diagnostic text out of a result nor invents a
metadata observation from it.

## Repair and verification

The metadata main fixture writes the exact serialized result to `result.v8`
inside the receiving parent's fresh temporary directory. The parent reads it
only after child closure, before its existing process-ownership cleanup removes
the directory. Other existing fixtures retain their stdout result route.
An existing result file takes precedence; a malformed file rejects instead of
falling back to a different stdout answer. V8 still preserves explicit
`undefined` properties and all existing result and diagnostic data.

On unchanged production, the repaired r5 sources pass:

- All fourteen actual Electron transport controls, including both padding sizes,
  six primary-mismatch-plus-later-diagnostic cases, five diagnostic-only cases,
  and actual notice provenance.
- Thirteen controlled receiving-support runtime tests, including private-file
  precedence and malformed-file rejection.
- All five real POSIX process-ownership runtime tests. Seven additional
  typecheck units pass. Two conditional registration placeholders are skipped
  by the typecheck collector; no runtime case is skipped.
- Targeted ESLint and the Electron package's complete TypeScript check.

The actual Electron command, run from its package, is:

```sh
pnpm --config.verifyDepsBeforeRun=false exec vitest run \
  --config vitest.e2e.config.ts \
  tests/sync-metadata-recreation-transport.electron.e2e.test.ts
```

## Frozen named-detail receiving result

The full actual Electron named-detail r4 run completes through frozen r5 support
in 1,650.8 seconds. All 1,259 selected units execute: 24 normal passes, 74 normal
metadata REDs, 252 passing checker calibrations, 858 baseline-blocked
calibrations and 51 passing full projected-trace repeatability checks. The
`electron-named-detail` selector excludes 2,225 sibling registrations; it skips
none of the selected property's units.

Both normal campaigns supply all 48 declared profiles. All 1,779 actual
receiving records are complete, with zero body or cleanup diagnostics. Their
1,131 recorded violations name `source reads its row metadata
(metadata.row.get)` at `original named detail applied in its original
transaction order`. The other 648 actual records pass. For each of the 74
failed normal units, the last actual result logged under that unit has that
same comparison violation. Calibration-corrupted records are counted
separately. All 858 failed calibrations explicitly report a failed selected
clean baseline; they earn no kill credit.

One exact random-unit replay executes directly, with campaign seed
`-133240678`, shrink path `0:0`, property
`sync-metadata-session.electron-named-detail`, and unit:

```text
random seed: same transaction: held seed; metadata tail; later keep; partial; tab 0 elected; unknown-suffix reconciliation after original detail
```

It selects one unit and reproduces the same original-detail metadata
comparison failure. Both run exits are 1 because production remains RED.

The seven-file critical-source manifest matches after execution. A separate
469-entry original source inventory, including examples, also matches exactly;
the isolated checkout's direct package-source scan remains unchanged as well.
The downloaded full campaign, replay, commands, logs, source inventories and
audit are in `electron-named-results-r4-file-transport.tar.gz`.

After this freeze, the separate late-journal continuation adds a history flag
and threshold branch to local `main.ts`. Those later sources receive no
execution credit from this frozen run. No production repair or cluster closure
follows from the receiving result.

The downloaded private artifact is
`electron-transport-review-results-r5.tar.gz`; it retains result JSON, logs,
commands/statuses, diagnosis measurements, formatted sources and the source
manifest. `electron-transport-diagnosis-r3.tar.gz` additionally preserves the
complete raw interleaved frames, reconstructed bytes and exact diagnostic
sources. Runs used the existing approved Arclet. This continuation made no VM
lifecycle change.
