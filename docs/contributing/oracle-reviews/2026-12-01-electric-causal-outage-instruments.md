# Buffered-response outage oracle before production repair

Production remains at the reviewed source for
`6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`; all 338 baseline production
hashes match before and after these runs. This record supplies oracle evidence,
not production GREEN or cluster closure.

## Law and independent model

The [December 1 decision](2026-12-01-electric-outage-response-order.md) requires
an older buffered response to retain a newer outage when it applies. A response
received after that outage clears it upon application. The existing Electric
five-failure threshold and failure-frame identity rules still apply. Reusing an
Error value preserves its first frame position and timestamp while supported.
Utility settlement remains distinct from source application under #2265.

The model folds authored failure occurrences, response receipt and response
application. Application retires only occurrences that preceded that response's
receipt. A separate frame contains distinct Error values, so retiring an older
occurrence cannot discard a newer occurrence of the same value. It imports no
production queue, recovery classifier or semantic helper.

Sixteen randomized constructions cross acceptance/application holds, four/five
later failures, distinct/reused deciding Error values and single/paged response
completion. Both campaigns retain seed 2612 and run budget eight. The actual
completed U1 response must own a positive-write original receipt. Its acceptance
or application remains pending at both held cuts. Actual rejected fetch values,
received framing, optimism and U2 absence establish the overlap independently of
the health result.

## Observation fidelity and repeatability repair

Every source cut records public rows, durable rows, status, failure frames,
actual source receipts and chronological `health:change` events. A later read or
cleanup failure cannot erase an earlier finite public violation. Source receipt
counts remain diagnostic; the law prescribes no provider request count.

The first complete runs exposed nineteen repeatability failures on each path.
Each paired trace differed only in literal timestamp fields: 184 differing
paths per receiving host, with no other differences. Raw evidence remains in
`ELECTRIC_CAUSAL_OUTAGE_EVIDENCE`. The compared copy uses one injective,
order-preserving renaming of finite timestamps across the whole history,
including problem timestamps, entry timestamps and trailing announcements.
It preserves ties, inequality, changed retained timestamps, inconsistent
problem/entry timestamps, absent values and nonfinite values. It removes only
the clock origin and elapsed gaps between independent executions.

Twenty-five ordinary shared-comparison controls pass, including changed
timestamps, transient clears, later read failure, source receipt attribution,
whole-history renaming, idempotence and original-record preservation. This
projection changes no model rule, history, checkpoint or run budget.

## Completed receiving evidence

| Receiving path | Passing units | Normal semantic REDs | Baseline-blocked calibrations | Passing repeatability units |
| --- | ---: | ---: | ---: | ---: |
| Controlled Browser source with native SQLite | 64 | 10 | 2 | 19 |
| Installed SDK with native SQLite | 64 | 10 | 2 | 19 |
| Installed SDK with Chromium OPFS | 65 | 9 | 2 | 19 |

Repeatability units are included in passing units. Each path also passes 21
calibrations through the same comparison. All sixteen first constructed
histories reach their required overlap in both campaigns on each path: 96
first-history observations, with no shrinking credit. All 450 recorded normal
executions, including reductions, reach the overlap and preserve five source
cuts with empty body/cleanup diagnostics.

The reused-Error, five-later-failure histories fail at `U1 applied health:change`
under `causal outage retention`. Their shared Error retains its original
timestamp through the later failures, then disappears when U1 applies before
U2 arrives. Original and reduced failures retain that law and checkpoint.
Four-failure and distinct-Error neighbors preserve their allowed outcomes.
The OPFS random generated unit passes eight draws without a reused-five
history; its four constructed reused-five units remain RED.

Each path's two blocked calibrations select an already-failing reused-five
baseline. They are not mutant kills. The passing receiving-fault calibrations
separately demonstrate detection of an actual transient health event, a later
observation failure and both together on a clean four-failure baseline.

Direct captured-path replays execute exactly one RED on each path at the same
U1 health checkpoint. They select the respective causal property, seed 2612,
path `0:0:0` and unit
`random seed: acceptance; 5 later failures; reused; one response`.
The recorded property IDs are `browser.electric-causal-outage`,
`browser.electric-causal-outage-sdk` and
`browser.electric-causal-outage-sdk.opfs`. The controlled title retains its
outer describe; the replay interface selects the unit directly.

Three package typechecks, consolidated oracle lint and strict registration
validation pass. The full orchestration and direct-replay integrity checks
retain all 171 tested inputs and all 338 production hashes. Independent source
and result review verifies the complete failure taxonomy, actual overlap reach,
raw versus projected repeatability pairs, first-violation/reduced checkpoints
and direct replays. The [source manifest](2026-12-01-electric-causal-outage-instruments.sources.json)
identifies the causal machinery and its receiving registrations.

## Remaining production work

CAUSAL-INSTR-S08 is repaired within this boundary. S-ELEC-CAUSAL01 remains a
production defect: later occurrences sharing an Error value lose their outage
when the older response applies. Production repair, GREEN, original/rival
production mutants and the changed-function gap ratchet remain required.

These histories cover one ready eager HTTP sync run, controlled response
framing and legal failed requests. They do not establish arbitrary SDK
schedules, SSE-enabled HTTP fallback ordering, multiple sync runs or a numeric
progress deadline. The maintainer's SDK exclusion remains in effect.
