# Electric retry decision: a release after the stream stops (#2548)

## The failure

`electric.retry-decision > random seed: generated` failed twice in CI with a
`TypeError` in its test driver, not with a law violation:

- seed -1494622338, path 17:0:1:0:0:3:4:6:5: `[demand, hold-acceptance,
  up-to-date, abort, release]` (TanStack/db#2544, job `Test (collections-4)`);
- seed 356168707, path 18:0:1:0:0:1:3:1:6: `[demand, hold-acceptance,
  up-to-date, error sync-retry, release]` without `onError`
  (TanStack/db#2630, job `Test (collections-5)`).

Both histories release an optimistic transaction that no `hold` step created.
No client can produce that. The driver's `release` step then read the unset
persistence promise.

## Cause

The legality filter `retryStepIsLegal` in `electric-retry-decision-model.ts`
admitted any `release` once the model's `stopped` was set, that is, after the
first snapshot was committed with its acceptance held and then an external
abort or a final failure stopped the stream. Before the stop it already
required a held transaction.

A scratch sample of 200,000 histories from the campaign's arbitrary (not
committed) found the illegal step in 115 (about 1 in 1,700), which gives each
30-run campaign roughly a 1.7% chance to fail. The same sample drew the legal
neighbor, a held transaction released after the stop, in 29 histories (about
1 in 7,000), so the campaign almost never judged that case.

## Change

- The filter admits a `release` only while a transaction is held, stopped or
  not. Production code and the model's predictions are unchanged.
- A focused property, `electric.retry-release-after-stop`, constructs the
  legal neighbor through the same production driver and comparison:
  `[demand?] hold, hold-acceptance, up-to-date, <stop>, [demand], release,
  [accept | accept-fails]`, in full-log, eager and changes-only sources. The
  six stops are an external abort, a client give-up, a synchronous give-up
  from `onError`, a throwing `onError`, an asynchronous give-up from
  `onError`, and a provider error without `onError`. A progressive snapshot
  is ready at its first up-to-date, so it never reaches this state.
- Law (approved by Kyle Mathews, KyleAMathews, 2026-12-22): "Releasing an
  optimistic transaction after the stream stopped applies the committed
  snapshot's rows and settles its waiting demands; the held acceptance still
  decides readiness." Its other authority is the retry-decision model's
  READY-9 and HEALTH-1 rules and the maintainer decision of 2026-11-02 that
  an aborted stream no longer syncs.
- Twelve declared states, each with a constructed builder and a bound
  calibration: one per stop, one per source, and one per readiness outcome
  observed on the Collection's readiness wait after the last step (pending,
  fulfilled, rejected). Each history must reach its own three states. The
  states are reached separately, not in every combination.

## Evidence

- RED, on `4c23e063e`: both seeds above fail with `TypeError: Cannot read
  properties of undefined (reading 'resolve')`.
- GREEN: both replays pass. The retry properties pass 144 tests, and the
  whole `tests/electric-oracle.property.test.ts` passes 316.
- Reach, generated histories per state, fixed seed 42731 / random campaign:

  | State | Fixed | Random |
  | --- | --- | --- |
  | release after stop: abort | 5 | 3 |
  | release after stop: client-give-up | 3 | 8 |
  | release after stop: onError sync-give-up | 7 | 4 |
  | release after stop: onError throw | 4 | 5 |
  | release after stop: onError async-give-up | 5 | 5 |
  | release after stop: error without onError | 6 | 5 |
  | full-log source | 9 | 13 |
  | eager source | 6 | 7 |
  | changes-only source | 15 | 10 |
  | readiness pending | 15 | 14 |
  | readiness fulfilled | 8 | 10 |
  | readiness rejected | 7 | 6 |

  Each constructed builder adds five histories that enter its state.
- Mutants:
  - Production, `src/electric.ts`: the full snapshot resolves only for a
    commit that applies at once. The property fails 24 tests at its law; the
    first is `[demand, hold, hold-acceptance, up-to-date, abort]`, where the
    waiting demand rejects with `StreamAbortedError` instead of waiting for
    the release.
  - Grammar: a filter that forbids every release after a stop. The property
    fails 29 tests, but in `resolve`, its history builder
    (`illegal retry step {"kind":"release"}`). That is a setup rejection, not
    a kill; it shows that the grammar cannot lose the legal case silently.
  - The twelve calibrations each remove one reach observation, and the check
    rejects each under `constructed reach`.
- The existing campaign keeps its histories. Its step generator is unchanged,
  and the filter now drops only the illegal release, which made every history
  that held it crash. Under `TANSTACK_DB_ORACLE_SEED=2541`, the seed that the
  repository's gap reports use for the random campaign, all 70 retry-decision
  tests pass with both the old and the new filter, so that seed drew no
  illegal release and its histories, and with them the gap report's kills,
  are the same. The fixed campaign (seed 42731) passes on `main` in CI, so the
  same holds for it.

## Review round (2026-12-22)

GPT-5.6-Terra, Claude Sonnet 5.5 and Kimi K3 reviewed `e92e09927`. They found
no defect in the filter. Their findings, all fixed in the follow-up commit:

- The `error:throw` and `error:sync-give-up` states were labelled from the
  step's decision, so a history without `onError` (where any error is final)
  could enter them. The stops are now named from the path that ran, and
  `resolve` sets `onError` for every `onError` stop.
- The prose said that sources and acceptance outcomes cross each stop, but
  only the stop was declared. Source and readiness states are now declared
  too, and the prose says that they are reached separately.
- The retry-decision late-wait census counted every run of the shared
  driver, so the new property's stops could satisfy it. It now counts only
  the retry-decision campaigns.
- The grammar now includes a demand started after the stop.
- The grammar mutant is classified as a setup rejection, and a production
  mutant that the check rejects is recorded above.
- This record, and the wording of the coverage map ("the model's
  predictions are unchanged"; which campaign seed 2541 seeds).

## Limits

- One held transaction and one stop per history; the states are reached
  separately, not in every combination of stop, source and outcome.
- Controlled `ShapeStream` only: no real Electric server and no native
  persistence host.
- Progressive sources never reach the state.
