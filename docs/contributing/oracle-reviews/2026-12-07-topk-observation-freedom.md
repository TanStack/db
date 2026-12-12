# TopK observation freedom, 2026-12-07

This repairs oracle overconstraints on the local tree based on published head
`db55f58e73ac473b2f5da54da332b4f4dcbd7733`. Production is unchanged by this
repair. Evidence is in `/tmp/2501-relax-oracle-constraints-1207`;
`ORACLE-SEAL.json` binds the executable inputs and `PRODUCTION-SEAL.json`
binds all 168 DB/IVM source files. The preserved independent-fixes worktree
is unchanged.

## Authority and expectations

Kyle Mathews (GitHub KyleAMathews), 2026-12-07: “right, ok relax what you're
overconstraining,” after review of the following three findings. The governing
`oracle-authoring` instruction is: “Preserve freedom where the contract leaves
scheduling, representation, or implementation choices open.”

| Finding | Previous expectation | Revised expectation |
| --- | --- | --- |
| A1: option access | Group getter deferred until pipe; exactly one getter read; stateful getters prescribed access order. | Getter fixtures have stable authored meaning. Read count, order and capture phase are diagnostic. Global/grouped selection remains strict. |
| A2: comparator work | Cold load at most `2*n` comparisons; a specific logarithmic tail formula. | Comparison counts are diagnostic. Extraction/cache checks and comparative source-work mutation guards remain; runtime acceptance is separate. |
| A3: window delta encoding | Delivered entries equal the symmetric-difference cardinality exactly. | Balanced redundant changes are allowed when the accumulated signed relation, unit weights, rows/size and surviving indices agree. Counts remain diagnostic. |

A4 is unchanged: canonical pre-start `getWindow()` follows its public JSDoc
and reference documentation. PostgreSQL count normalization supplies the
canonical count interpretation. Hook arguments, native immediate results,
comparator window moves, same-operator recursive row-write refusal, errors,
atomic publication and receiving checkpoints are unchanged.

The design-grammar trigger fired because the boundary has more than five
interacting guarantees. The parts remain the independent signed support/rank
model, generated histories, semantic observations at graph/native-return cuts,
diagnostic measurements, and separate performance/size acceptance gates.
The intended preservation relation keeps the named result/error/callback
laws while revising the three observational freedoms above. No new oracle
owner, history exclusion, production change or framework change is introduced.

## Distinguishing controls

Each source control runs through two existing registered fixed-seed units,
one raw and one grouped, with randomized constructed inputs. The selector is
`fixed seed 409033: retirement then.*interior first number finite singleton group 0`.
Scratch Vite transforms change loaded source only; source files stay sealed.

| Control | Before repair | After repair |
| --- | --- | --- |
| Read stable LIMIT twice, reorder option/comparator reads, pre-read grouped key option | Two failures. Stateful option fixtures select a different width at `ordered accessor`. | Two pass. The same row model judges stable option meaning. |
| Call the comparator three times per sort comparison, retaining its answer | Two failures at `monotone initial load comparison budget`. | Two pass. |
| Add a balanced duplicate `+1/-1` pair to moved-window output | Two failures at `crossed ranks bound emitted delta work`. | Two pass. |
| Drop the first selected bulk row (`rank > offset`) | Not needed for this repair. | Two failures at the selected-row comparison. |

`before-proof-*.json`, `after-*-selected.json`, transform-hit records and
`control-verdicts.jsonl` distinguish assertion failures from setup failures.
The initial anchored selectors selected no tests; their exit-zero receipts
are retained as no-execution attempts and receive no GREEN credit. The first
incorrect scratch config is retained as a setup failure.

Ordinary checker controls also accept varying diagnostic traces and balanced
delta pairs. They reject reversed selected rows and unbalanced live weights.
Existing registered wrong-row/index controls and missing-state calibrations
remain. No fixed history supplies a replacement expected answer.

## Validation

The complete IVM suite passes **6,263 checks** (240.87 seconds), with zero
failures or skipped checks. All 6,261 preceding test identities remain; two
ordinary checker controls were added. The support-window owner's fixed and
random generated campaigns each run 100 histories for both raw and grouped
receivers. Every campaign reaches `ordered accessor`, `grouped accessor` and
`window move work` 100 times. The required constructions and missing-state
calibrations pass. `IDENTITY-RETENTION.json` and `GENERATED-REACH.json` retain
the exact counters. Property IDs, run budgets and fixed-seed declarations are
unchanged.

IVM source/test types pass with `pnpm exec tsc --noEmit --rootDir ../..`.
`pnpm lint:changed`, strict ESLint on all three edited test modules and
`git diff --check` pass. All 168 sealed production source hashes are unchanged.
No staging, commit, push or framework/pin edit is part of this repair.

Source controls are targeted sensitivity and allowed-alternative evidence,
not a canonical mutation campaign or a performance comparison. Historical kills caused only by the three retired assertions are
not carried forward as current semantic kills. The final source composition
still needs its canonical mutation, runtime and official compressed-size gates.


## Conformance scope

| Requirements | Evidence or limit for this repair |
| --- | --- |
| ORC-001–003 | Approved freedoms are stated beside the existing independent signed/rank judgment; diagnostics are separate data observations. |
| ORC-004 | No generator, resolver, bound, fixed input or construction changed. Stable accessor fixtures replace access-schedule assumptions without removing their receiving modes. |
| ORC-005–006 | Source transform hits and recorded comparison verdicts show the intended path. Permitted alternatives pass; a dropped selected row, wrong order and excess weight fail. |
| ORC-007 | Both fixed and random generated campaigns pass with unchanged IDs, run budgets, seed declarations and replay registration. |
| ORC-008–009 | No signed-relation model state changes. Diagnostic observations are explicitly test measurements, outside the model's semantic references. |
| ORC-010 | Existing runtime recording/cleanup stays; full suite and failure-fidelity checks pass. |
| ORC-011 | No new shared semantic-fault hypothesis; the row/rank model is unchanged. |
| ORC-012 | This record binds the repair to its source head, sealed test inputs and command receipts. Full PR readiness is not established. |
| ORC-013 | Existing selected-window boundary histories remain; the strict-lower-bound source control fails at selected rows. |
| ORC-014 | This is the existing D2 receiving boundary; no new provider or browser claim is made. |
| ORC-015–016 | All required-state and wrong-result calibrations remain registered; new supplemental acceptance/rejection controls live in the ordinary calibration test file. |


## Ordinary-test follow-up

The first direct-options implementation run passes 6,262 of 6,263 checks. Its
only failure is the ordinary inherited-options test: it changes LIMIT from one
to two between factory call and pipe but expects the earlier width. This is the
same capture-phase overconstraint covered by the 2026-12-07 decision. The
fixture now keeps its inherited authored width stable, retains the throwing
unrelated getter, and still checks the selected row. This adjustment changes no
product law, oracle history, run budget or receiving-state obligation. The
direct-options source remains a separate uncommitted candidate while this test
correction is recorded.
