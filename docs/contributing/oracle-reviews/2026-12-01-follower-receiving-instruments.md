# Follower receiving instruments: December 1 review

Reviewed HEAD: `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`, with the
oracle-only overlay identified in the [source record](2026-12-01-follower-receiving-instruments.sources.json).
Production remains unchanged in this review round. This record preserves
instrument evidence before the next production repair. I02 remains RED.

## Law and independent judgment

The retained demands determine what a rotated follower must reacquire. A
released demand imposes no obligation. A successful caller waits for the
current owner's establishing rows to apply. A superseded source restart
cannot crash the current recovery; a current restart failure remains terminal.
Authority is the maintainer's #2139 design, #2128 applied settlement, the
public persistence contract and the Collection lifecycle contract.

`follower-rotation-oracle.ts` models authored versions and retained obligations.
`follower-rotation-receiving-oracle.ts` supplies the shared receiving judgment.
Their expected results do not use production recovery queues or route helpers.
The Node and Chromium OPFS drivers exercise real coordinators, SQLite and
native notification delivery with a controlled upstream source.

The recorder distinguishes native response receipt, delivery to the persisted
wrapper, Collection application, and the caller continuation's public read.
Synchronous callbacks retain their observed fold before later work can repair
it. Deferred application retains the original receipt and authored revision.
Exact local Error identity remains distinct from an Error reconstructed by RPC.

## Executed evidence and reach

The original generated properties preserve seed 2139, four generated runs per
campaign and 35 declared states. A separate enumerated `.sib002` property
expresses its receiving-only selector without changing that grammar.

| Selection | Recorded result |
| --- | --- |
| Core comparison controls | 11/11 pass. Includes callback, deferred revision, exact error, wrong target, caller outcome and invoked-caller/read distinctions. |
| Native completed-request controls | 2/2 pass, including the ordinary crossing caller's clean base and duplicate-log rejection. |
| Selector/registration controls | 3/3 pass. |
| Node `.sib002` | 4/4 pass; each of its five declared states reaches once. |
| Chromium OPFS `.sib002` | 4/4 pass; each of its five declared states reaches once. |
| Node normal campaigns | Four semantic RED units, one calibration blocked by its failing clean base, four determinism passes and four filtered registrations. |
| Chromium OPFS normal campaigns | Four semantic RED units, one calibration blocked by its failing clean base, four determinism passes and sixteen filtered registrations. |
| Direct Node and OPFS replays | Each selects one unit and reproduces the same public authority violation. |

The semantic mismatch is a healthy runtime becoming crashed after an obsolete
restart rejects, while the current replacement remains authoritative. Both
before-current and after-current result cuts are recorded. Current-hook
failure supplies the opposite control. The failed campaign aggregates do not
establish successful reach minima for all 35 states. Determinism that repeats
a wrong observation is not production GREEN. A blocked calibration is not a
kill. The completed normal/replay logs contain no setup, timeout or cleanup
failure marker; this does not prove arbitrary cleanup reliability.

The direct replay coordinates are:

| Host | Property | Seed | Path |
| --- | --- | ---: | --- |
| Node | `persistence.follower-rotation-node` | 1217453623 | `0:0:0` |
| Chromium OPFS | `persistence.follower-rotation-opfs` | 508330593 | `0:0` |

Both use unit `random seed: fresh election and both retirement mechanisms after native result receipt`.
Run the Node test `tests/follower-rotation-node-oracle.test.ts` or the OPFS
test `tests/follower-rotation-opfs-oracle.test.ts` in
`packages/browser-db-sqlite-persistence`, with the corresponding property,
seed, path and unit environment variables. OPFS also uses
`--config vitest.adapter-oracles.config.ts`. Both use one worker, disabled
coverage and disabled Vitest typechecking. The source record retains raw log
names and hashes; historical logs retain their original labels.

## Independent review dispositions

The independent review found no further supported blocker in the stale-hook
model, intermediate comparisons, original receipts, exact caller errors,
target-faithful fixtures or generated-state enforcement. It requested one
description repair, FOL-M01. The fixed property's prose previously described
two reads discovering claim loss. Its actual measured cut has two invoked
callers and one entered old-generation adapter read held before gate release.

The corrected type comment, local prose, law and limits now name that cut.
Two display labels change with them. A follow-up compared the exact v111
archive and verified that semantic history payloads, case order and count,
models, comparisons, observations, states and run budgets remain unchanged.
No simultaneous-read requirement was added. These source-description edits
need no invented product RED. Final integrated lint remains pending.

FOL-H01 remains a conditional test idea. The fresh-only branch returns before
the ordinary branch's completed-request count assertion. Its `remoteRequests`
list records decorated coordinator-method invocations. It does not establish
wire packet, provider request, physical acquisition or lease counts. No
fresh-only mutation was executed, and the inspected authority supplies no
universal exactly-one coordinator-invocation consequence. This observation
does not grant an allowance or waive ownership, retirement, applied settlement
or the existing retained-demand refetch-loop law. If an authority establishes
the additional count consequence, its fresh-only completed cut needs its own
clean receiving control and wrong-log calibration.

## Rubric outcomes and remaining work

ORC-001/002/003/009: authority, independent judgment and the corrected vocabulary
are explicit. ORC-004/007/008/015: existing semantic grammar and budgets remain;
enumerated reach is measured separately, while the failed main campaigns
cannot supply completed reach minima. No model-state merge was introduced.
ORC-005/006/013/014: the named native and OPFS cuts have actual receiving and
comparison controls, with the conditional count idea kept separate.
ORC-010: original mismatches and secondary cleanup diagnostics remain distinct;
fault-free runs are bounded evidence. ORC-011: no additional concrete shared
semantic-fault hypothesis requiring a second formulation was established.
ORC-012: exact source, log identities, review dispositions and limits are
versioned here. ORC-016: product registrations use `oracleProperty`; ordinary
instrument diagnostics remain outside oracle files.

The preceding oracle repairs have unchanged-production REDs and independent
review. Production repair, GREEN campaigns, clean calibration reruns, original
and neighboring production mutants, changed-function gaps and final integration
remain open. This evidence covers the named controlled source and Node/Chromium
receiving histories. It establishes no live Electric emitter, arbitrary host
schedule, additional transport-count law or whole-cluster closure.

## Initial production repair and original-defect challenge

After the complete preproduction gate, the candidate fences terminal reporting
by the existing scoped-recovery sequence. An obsolete restart still rejects its
own caller, but cannot terminalize the current recovery. A current restart
failure keeps its existing terminal consequence. No additional generation,
retry or recovery lifecycle was added.

The controlled run then exposed a masked instrument error: two late-current-
demand assertions required undefined healthy slots. HealthNode.failureReason
and HealthNode.error are HealthProblem or null in the public API. The two
assertions now require null. An independent exact-delta oracle review found no
authority, grammar, checkpoint, run-budget or model relaxation. It preserved
row version 4, ready status and the separate current-restart failure control.

The corrected property passes all 17 units. In both campaigns each of the three
constructed states reaches five histories: current failure remains terminal,
obsolete rejection while current acquisition is held, and obsolete rejection
after current rows apply. The additional generated units reach all three too.
Replacing only the catch fence with the original unconditional terminal report
produces six normal comparison failures at the original authority checkpoints;
two calibration baselines are blocked separately. None fails on null versus
undefined, setup or a timeout. The candidate source was restored afterward.

The complete selected native and Chromium follower properties each pass 13
units, including their fixed/random campaigns, reach, calibration and
repeatability checks. The original candidate source integrity check matches
176 instrument inputs and 338 candidate production paths. The
[exact source and result identities](2026-12-01-follower-initial-repair.sources.json)
record this checkpoint. Logs use the production-v8 and production-v9 prefixes.

This is initial follower GREEN and a demonstrated original-defect kill within
the named boundaries. The changed-function gap ratchet, neighboring mutations,
remaining metadata/Electric repairs and final integrated PR verdict remain
open. It is not whole-cluster closure.
