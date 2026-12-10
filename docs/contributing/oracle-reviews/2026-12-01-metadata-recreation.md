# Metadata recreation: law, receiving evidence, and open gates

Reviewed production HEAD: `6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`.
The [owned-source manifest](2026-12-01-metadata-recreation.sources.json)
identifies the exact twenty model, grammar, driver and control files.
Later appendices record additional completed gates without rewriting earlier results.

Status: source and failure-fidelity review accepted; final source/campaign gate
is running. **This record does not claim a production repair or class closure.**
Production remains unchanged. S-META03 and S-META04 remain open, alongside the
original I03/I04 findings. Pending results below must be completed before this
appendix is used as final readiness evidence.

## Exact reviewed source

The formatted overlay has 25 files: 20 metadata model/grammar/driver/control
files, four parent registry/runtime configurations, and the parent's unchanged
`packages/db/tests/receiving-diagnostics.ts` dependency. The downloaded manifest
also includes `src/persisted.ts`, for 26 hashes total. Its SHA-256 is
`175e85ed7ee51f1c1352070ab84be86f49bd0b509fa253caaa50180647d3e434`.
At the independent fidelity checkpoint, all 26 hashes matched the reviewed
working files. The 20 owned metadata hashes still match. Two parent registry
files later received additive causal-outage registrations; this frozen metadata
manifest is not a claim about those later combined configurations. The parent
consolidated gate owns that combination. The independent follow-up
review found the recording-fidelity blocker repaired in this exact source.

All **338 paths and hashes** in the shared reviewed-production manifest match
before and after the real-host fidelity controls. This is equality with the
reviewed source baseline, not merely equality between two independently
collected lists. An earlier 325-file self-check covered only top-level package
`src` trees and omitted 13 nested source paths; it is supplemental evidence.
The authoritative persisted implementation remains SHA-256
`a490b8d2913939ff64ebc735c68d8c8121177d20ecc29b76578de8c4b492ead9`.
No production source file is in the overlay. The new weight is test/model/
receiving-instrument code; shipped production bytes are unchanged by this work.

## Law and authority

A metadata-free update preserves a named metadata value in its sync run,
including when it recreates the row and when later metadata-free updates
follow. Keeping the value does not write it durably. A governing explicit
metadata write/delete, implicit insert clear, row delete, truncate/reset, or
end of the run remains a distinct boundary.

Authority is the October 5 update-keeps decision, D6 independent transactions
and commit order, D9 keeping-is-not-writing, D11 named peer source authority,
D16 rest-of-run retention for absent-row metadata, and D18/the October 30 kept-
metadata durability record. D11 establishes authority for an actual named
metadata effect; it does not invent an implicit clear on a metadata-free row
update. Independent review resolved the earlier D11 interpretation question
from these records, separately from production observations.

The smallest distinguishing history starts with cached row 1:

1. Begin an outer transaction and issue a metadata-free update while row 1 exists.
2. Begin an inner transaction, delete row 1, set metadata M, and commit the inner transaction.
3. Commit the outer update, which recreates the row in commit order.
4. Optionally commit one through three more metadata-free updates.
5. End both receiving runs and start two fresh runs from the durable cache.

| Observation | Old peer projection | Law-derived peer projection |
| --- | --- | --- |
| inner delete/set committed, row absent | M | M |
| outer update recreated row, durable metadata absent | absence | M |
| later metadata-free update | absence | M |
| fresh run after old run ends | absence | absence |

The model keeps a peer-run metadata ledger independently of row membership.
Only governing committed metadata effects update it. Row presence and durable
metadata cannot replace that ledger: two histories can have the same recreated
row and absent durable metadata, while only one wrote M during row absence.
A peer metadata read distinguishes them. The durable projection still has no
metadata slot when its row is absent and does not materialize M during a keep.
This correction changes the instrument's prediction, not product policy.

## Contract × history × host × cut

Every host uses the same primary session model, primitive recreation grammar,
shared recorder and comparison. Key 1 starts cached; key 2 receives a committed
source-written prefix. Partial/full/on-demand profiles, both elected roles,
repeated metadata sets, and zero versus one-to-three later updates are separate
grammar dimensions. Effects are keep, outer set/delete, insert clear, later
set/delete, row delete, and truncate. Controlled persistence additionally owns
its existing reset effect.

| Path | Declared constructions | Actual host and restart boundary |
| --- | ---: | --- |
| controlled | 108 | existing controlled persisted driver; no real-peer or fresh-host claim |
| native SQLite | 192 | two real Collections/coordinators, BroadcastChannel/Web Locks, actual SQLite file closed/reopened, two fresh sync runs |
| Chromium/OPFS | 192 | actual browser and two OPFS workers, both closed/reopened on the same file, two fresh sync runs |
| Electron | 192 | actual renderer/main IPC adapters and coordinators; two fresh Collection/sync runs with fresh adapter resolutions on the existing main-process SQLite host |

Electron does **not** claim physical SQLite connection reopen between original
and fresh sync runs. Native/OPFS do not stand in for Electron's IPC boundary.
Real-host reset is not authored here; source truncate and controlled reset are
reported separately.

The recorder compares source reads, peer reads, applied rows/receipts, and
completed durable metadata at every correlated action cut. It retains direct
durable rows/metadata beside those cuts. The recreation cut precedes all later
updates or clearing effects. The first mismatch remains primary even if later
writes make final metadata look correct. Diagnostic continuation finishes legal
remaining actions and records later failures separately; it never turns an
earlier RED into GREEN. A failed driver setup does not start a new cold run.

The receiving commit barrier requires each authored request's actual transaction
ID in both coordinators' received notices, then drains wrapper application work.
Random raw IDs and complete request/notice payloads remain in raw evidence;
the repeatability comparison observes deterministic public facts. This does not
remove the already-asserted request/arrival relation. Independent processing of
v109 native evidence found 15,056 non-reload request/notice pairs with identical
`rowMetadataMutations` arrays and no difference. Full-reload notices omit that
array as their protocol allows; those 502 pairs are recorded separately.

## Receiving findings before any production edit

**S-META03:** a cached row on demand first loses M at the inner delete/set commit.
The actual named transaction reaches both coordinators with the deletion and
set-M effect. The source-written-key prefix is the opposite control: its peer
receives M at the inner commit. The earlier mismatch is preserved separately
from the later recreation and fresh-run observations.

**S-META04:** eager partial/full peers keep M at recreation and lose it on a later
metadata-free update. An on-demand source-written row receives M at the inner
commit and loses it at the metadata-free outer recreation. Actual requests and
notices carry no metadata mutation for these updates. Origin metadata remains;
durable metadata remains absent. Nearby explicit replacement/clearing effects
are controls, not excuses to accept the earlier loss.

v108 ran 40 recorded histories per real host, including shrinking, with the same
classification on native SQLite, OPFS, and real Electron: 16 clean runs, four
earliest inner-delete/set mismatches, five earliest recreation mismatches, and
15 earliest later-update mismatches. All 120 records have two fresh-run replicas and empty cleanup diagnostics.
The primary verdict returns the earlier semantic mismatch before a cold
comparison. A separate bounded closed-form calculation, derived from D6 and
D9/D18 and the authored action index, checks all 240 actual fresh replicas: all
match the keep family's durable projection. That check uses no production
helper or primary event-model computation and claims no other effect variant.
This is bounded receiving evidence, not a complete normal campaign or a
production GREEN.

The v109 complete controlled/native run registered 1,224 test units: 747 passed
and 477 failed. Its native normal campaigns each had 93 semantic RED units and
100 passing units. The remaining failures must not be added to that product
count: 93 bound missing-state calibrations had already-RED baselines, 197
repeatability units compared random raw IDs, and one fixed history was semantic
RED. All 197 native repeated semantic pairs matched after removing only raw
transport provenance. The final source keeps raw provenance outside that
comparison. v109's later host work is superseded; no complete frozen v109
three-host run is claimed.

## Failure-fidelity RED/GREEN

The first short validation attempt could not import the parent's shared
receiving-diagnostics helper from its older frozen source base. This is setup
failure; no real Electron control ran and no RED/GREEN credit is assigned.
The helper was then included unchanged as an explicit dependency.

Against the preceding runner/recorder, the actual Electron clean control passes,
and two targeted assertions fail:

- An earlier peer mismatch followed by flush failure returns no mismatch.
- An earlier peer mismatch followed by action failure replaces its law/step
  with `legal action threw` at step 6.

With the revised recorder, **all 12 actual renderer IPC → main V8 → parent → JSON
controls pass**. They cover clean execution; an earlier peer mismatch followed
by action, flush, settlement, cold-restore, renderer cleanup, or main cleanup
failure; and receiving failures without an earlier metadata mismatch. The
original law, step, expected/actual values and partial cuts survive. Explicit
error descriptors retain name, message, cause and aggregate members. Without an
earlier semantic mismatch, receiving failure still fails the shared check and
cannot fabricate a metadata law or return GREEN. Five recorder controls and the
existing model calibration also pass, six total. Independent exact-source
review accepted this repair and its stated transport limits.

## ORC requirement outcomes

| Requirement | Evidence and current limit |
| --- | --- |
| ORC-001 authority | October 5, D6/D9/D11/D16/D18 and October 30 records; interpretation independently reviewed. |
| ORC-002 independence | Expected effects come from the primary independent event model; captured requests/notices never compute expected values. |
| ORC-003 literate responsibilities | Opening laws/limits, model ledger explanation, grammar controls, real-host production paths and cuts, and shared check remain explicit in directly named modules. |
| ORC-004 grammar controls | Minimal cached/source-written witnesses reconstruct; each axis has an ablation reason; bounded domains are explicit; an update issued while absent is excluded. Final measured construction census pending. |
| ORC-005 path/observation | Actual request/arrival matching and drain precede source/peer/durable cuts; raw facts answer the concrete missing-information hypothesis. Full final-host campaigns pending. |
| ORC-006 sensitivity | Clean eager peer-drop and accidental-durability observation controls pass in v109; final-family controls pending. Failure-fidelity faults have intended original RED and repaired actual-host GREEN. No production-mutant kill is claimed. |
| ORC-007 campaigns/replay | Budget 8, fixed seed 2220042 and fresh-seed campaigns share generator/driver/check. Final three-host campaigns and direct seed/unit/path replays pending. |
| ORC-008 minimality | Same row/durable state with versus without earlier M has a distinct later peer read; run-local metadata cannot collapse into row membership or durable storage. |
| ORC-009 vocabulary | Sync run, accepted transaction, durable projection and observation cut follow the glossary. Peer ledger is explicitly a model projection for another receiving sync run. |
| ORC-010 failure fidelity | Original mismatch and partial cuts survive later errors through actual IPC/V8/JSON; causal/aggregate descriptors remain separate; all 338 reviewed production hashes preserved. General arbitrary process termination is outside these controls. |
| ORC-011 second formulation | The last-governing-metadata-effect account distinguishes the old row-membership rule. A separate closed-form keep-family durable projection checks all 240 v108 fresh replicas; it uses only authored index arithmetic and D6/D9/D18. Its scope is bounded and it is not a new registered campaign or another variant's evidence. Production findings remain open. |
| ORC-012 review evidence | This record distinguishes source acceptance, measured receiving facts, setup/instrument failures and remaining gates; it makes no class-closure claim. |
| ORC-013 boundary witnesses | Keep versus insert-clear, explicit set/delete, row delete and truncate/reset distinguish retention from unconditional keep/clear. Real-host reset remains outside scope. |
| ORC-014 handoff | Same law/model/grammar/check runs on actual native, OPFS and Electron entry points. Physical reopen and fresh-adapter claims remain separate. |
| ORC-015 reach | Fresh-object builders name all states; every generated construction is checked for actual recreation. Reach records premise separately from verdict. Final per-state counts and baseline-blocked missing-state controls pending. |
| ORC-016 law-only files | Oracles register only through oracleProperty. Ordinary recorder/transport assertions remain in ordinary test files; no concrete unit assertion is added to an oracle file. Consolidated lint pending. |

## Evidence block and precise remaining gates

- **Law:** named run-local metadata survives metadata-free recreation and later
  updates; keeping is not writing, under the authority above.
- **Reach:** 108 controlled/192 per-real-host constructions declared with fresh
  objects; fixed and fresh budgets remain 8. Final per-state measured counts
  are pending. A semantic RED does not erase an actually reached premise.
- **RED:** v107 and the pending final old-model gate distinguish the wrong peer
  projection. S-META03/04 are separate unchanged-production receiving REDs.
  Failure-fidelity original-host RED is exactly the two assertions above.
- **GREEN:** source/failure-fidelity instrument controls are GREEN (12 actual
  transport plus six native/model). There is no production repair GREEN.
  Complete final campaigns and neighboring control accounting remain pending.
- **Mutant:** wrong retained-peer and wrong durable-metadata observations judge
  different shared laws. Final calibrated outcomes must distinguish intended
  kills from already-RED baselines. No anchored production gap is closed by
  this instrument-only change.
- **Limits:** two keys and bounded plain-record values; explicit legal nested
  commits; two real elected roles; no new arbitrary recovery/response-loss
  grammar; no real-host reset; no Electron physical reopen or OS process restart
  claim; no universal proof from sampled histories.

Remaining gates are the three package typechecks; final native/OPFS/Electron
preflights, old-model controls and complete new-family campaigns; direct S-META03/
04 replays; existing calibration and original I03/I04 preservation checks;
consolidated lint; final 26-source/338-production hash equality; and independent
review of those final results. Original I03/I04 registrations/states/budgets
remain unchanged, and their prior 549 semantic RED units remain retained evidence.
A parent consolidated lint run owns lint; this work does not launch a competing
full lint.


## Final source gate: completed native stage

All three affected package typechecks pass on the exact final metadata source.
The old-model native gate fails all eight selected eager keep constructions at
the intended recreation mismatch, not at setup. Its 13 original/shrunk records
retain empty cleanup diagnostics.

The final complete controlled/native registrar has 1,223 units: 943 pass and
280 fail. All 443 controlled units pass. All 197 native repeatability units now
pass. Each native normal campaign has 100 passing units and 93 semantic RED
units (92 named constructions plus its generated unit). The other failures are
93 bound missing-observation controls whose clean baselines are already RED,
and one fixed-history semantic RED. They are not additional product findings.
Both semantic sensitivity controls pass on their clean eager basis.

A first-history-only census excludes all shrinking runs and confirms one actual
recreation premise for every declared construction in each normal campaign:
108 controlled states and 192 native states, for 600 initial generated
construction observations across the two properties and two campaigns. Native
per-campaign construction outcomes are 100 clean, 32 earliest inner delete/set
losses, 20 earliest on-demand recreation losses, and 40 earliest later-update
losses. Actual reach does not waive those semantic REDs or their blocked
calibrations. Across all 3,570 recorded final native/control executions, cleanup
diagnostics are empty.

Full final OPFS/Electron campaigns, direct replays, original I03/I04 preservation,
final hash equality and parent consolidated lint remain pending. OPFS/Electron
old-model stages have returned and await their detailed attribution review. No
production source changed and no production GREEN or class closure is claimed.

## 2026-12-01: old-model receiving attribution completed

Native SQLite, Chromium/OPFS, and actual Electron each reject all eight selected
generated eager keep constructions under the preceding model. Each host retains
13 original and shrinking records. Every mismatch is at recreation: the old
peer projection expects absence and the actual receiving peer retains M. This
is the intended instrument RED under the existing law, not a production-defect
RED or a setup failure.

The constructions cross cached/source-written keys, elected roles 0/1, and
partial/full updates without a later update. All 39 records retain actual
durable metadata absence at recreation and two fresh-run observations with
metadata absence. Cleanup and receiving diagnostics are empty. The complete
final OPFS/Electron campaigns and later preservation gates remain pending;
this attribution does not replace them.

## 2026-12-01: OPFS fixed-seed campaign completed

The final OPFS fixed-seed campaign completes all 193 units: 100 pass and 93
report the known semantic violations. A first-history-only census confirms an
actual recreation premise for all 192 named generated constructions; shrinking
runs supply no reach credit. Cleanup and receiving diagnostics are empty.

Its 774 recorded fixed-campaign executions, including shrinking, have the same
semantic records as the 774 native fixed-campaign executions. This comparison
excludes host labels and raw request/notice identities. Each host still asserts
its own actual request/arrival relation before recording public observations.
Agreement is receiving evidence at these bounded cuts, not an independent vote
that the shared production implementation is correct.

This is a completed campaign within an unfinished registrar. The fresh-seed,
repeatability and calibration units, complete Electron registrar, replay and
preservation gates remain pending. These prefix records are not counted again
as additional executions when the complete registrar is classified.

The exact preceding model used by all three old-model receiving controls has
SHA-256 `691cf306f1d2ffaf793e83f5c344df8f6ff34f83311c3b8ee3ee574ced231674`.
Its distinguishing prediction uses durable metadata once the row is present,
which discards the run-local value at recreation. The law-derived projection
retains the named run value independently of row membership.

## 2026-12-01: both OPFS normal campaigns completed

The fixed-seed and fresh-seed OPFS campaigns each finish with 100 passing units
and 93 semantic RED units. All 192 named initial generated constructions reach
their actual recreation premise in each campaign, for 384 observations with no
shrinking credit. Every recorded normal-campaign action mismatch has the shared
peer metadata law; source-read or durable-write failures do not replace that
attribution. Cleanup and receiving diagnostics remain empty in this prefix.

The registrar's calibration and repeatability units are still running. This
completed normal-campaign evidence does not claim that the whole registrar
passed or that the production metadata violations are repaired.

## 2026-12-01: complete OPFS registrar attributed

The complete final OPFS registrar finishes in 5,450.81 seconds with 780 units:
500 pass and 280 fail. Each normal campaign has 100 passing units and 93
semantic RED units. A fixed history supplies one additional semantic RED.
Ninety-three bound missing-observation calibrations fail because their clean
baselines already violate the peer law; they supply no missing-state kill.
The other 102 calibrations pass, including the retained-peer-drop and accidental
durable-materialization controls on their clean eager basis. All 197
repeatability checks pass.

All 192 initial generated constructions reach their actual recreation premise
in both normal campaigns. The fixed seed is 2220042; the fresh campaign records
seed 1432493607. The full log retains each emitted unit, seed and shrink path.
All 2,114 recorded executions have empty receiving and cleanup diagnostics.
The earlier prefix records are part of this run and are not additional runs.

This completes OPFS receiving evidence for the known violations and neighboring
controls. Complete Electron, direct replay, original I03/I04 preservation,
final source/production integrity, consolidated lint and final independent
result review remain pending. No production repair or class closure is claimed.


## 2026-12-01: complete Electron registrar and direct replays

The complete actual Electron registrar finishes in 1,723.73 seconds with 780
units: 500 pass and 280 fail. Each normal campaign has 100 passing units and
93 semantic RED units. The fixed-history and baseline-blocked calibration
accounting matches OPFS: one fixed-history semantic RED and 93 omission
calibrations blocked by the peer law in their selected clean baseline. The
other 102 calibrations pass, including both semantic sensitivity controls,
and all 197 repeatability checks pass. These blocked calibrations supply no
missing-state kill.

A first-history-only census confirms all 192 named initial constructions in
each normal campaign, with no shrinking credit. Each campaign has 100 clean
constructions and earliest losses at inner delete/set (32), recreation (20),
or later update (40). The fixed seed is 2220042; the fresh seed is 51477585.
All 2,118 recorded executions have empty receiving and cleanup diagnostics.
The 774 fixed-campaign public semantic records match native after excluding
host identity, raw provenance, and host-specific recovery-input descriptions.
Electron records cached on-demand startup as `unknown-storage-observation`,
where native and OPFS record `cached-startup-journal`; no journal-path
equivalence is inferred from that semantic agreement.

Direct native replays each execute one selected history with seed 2220042.
S-META03, path `0:0`, reproduces the peer run-local metadata law at the inner
commit, step 5: the cached on-demand row is absent and the expected named M
is missing. S-META04, path `0:0:1:0`, reproduces the same law at step 9 after
one later metadata-free update to an eager cached row. Both preserve the
intended law and checkpoint, two fresh observations, and empty receiving and
cleanup diagnostics; neither is a setup failure.

The existing metadata calibrations, model calibration, and ordinary recorder
controls pass all 18 tests across three files. Original I03/I04 preservation,
final source/production integrity, parent consolidated lint, and independent
final-result review remain pending. No production repair or class closure is
claimed.

## 2026-12-01: original-law preservation and final integrity

The full original controlled/native absent-peer registrar completes all 680
units: 192 pass and 488 fail. Its 243 semantic failures retain the original
`source reads its row metadata (metadata.row.get)` law. The other failures are
121 omission calibrations blocked by an already-RED baseline, and 124
repeatability failures at their first `receiving premises` observation. All
124 paired first observations differ only in random transaction identifiers:
a consistent first-encounter renaming preserves every equality, order and
other premise value. This identifies the reported comparison defect; it does
not establish repeatability of the later trace. The original absent-peer
registrar still needs that instrument repair before its repeatability gate
can be GREEN. No comparison is relaxed or source changed here. All 1,398
recorded receiving executions have empty cleanup diagnostics.

The selected original OPFS keep witnesses reproduce 48 semantic metadata-read
REDs across journal, set/set journal, set/delete journal and queued schedules,
partial/full/on-demand paths, elected roles 0/1, and fixed/fresh campaigns.
The selected original Electron keep witnesses reproduce 12 queued semantic
REDs across those paths, roles and campaigns; its original registrar has no
journal registrations. OPFS records 80 receiving executions and Electron 20,
all with empty cleanup diagnostics. All observed queued version premises
remain valid. These selectors skip 442 OPFS and 118 Electron units. They
preserve the selected witnesses, and do not rerun the complete original
three-host campaign or add its historical 549 RED units to the new totals.

The serial validation script reaches its done marker. Its final integrity
check matches all **338 production paths** to the reviewed baseline and all
**26 frozen source entries** to the final validation manifest. Local checks
also match all 338 production paths and all 20 independently reviewed owned
metadata files. Parent registry additions remain separate from that frozen
overlay. Remote and scoped local `git diff --check` pass.

All requested host, typecheck, replay, calibration, selected-preservation and
integrity executions have now returned. Parent consolidated lint and
independent final-result review remain pending. The original repeatability
instrument limit above remains explicit. S-META03/S-META04 and the original
metadata-read findings remain open; this model/history correction supplies
no production repair GREEN or bug-class closure.

## 2026-12-01: independent final-result recheck

A read-only independent audit verifies all 45 retained result identities, the
20 owned/versioned source hashes, and all 338 production baseline paths. It
confirms the complete normal-unit breakdowns and initial reach, all 39
old-model false-RED records, the exact S-META03/S-META04 replay checkpoints,
and the original-law preservation premises. It finds no attribution error or
new semantic finding in this final accounting.

The audit confirms the explicit unresolved gate: the original absent-peer
registrar's 124 first-premise UUID repeatability failures need an instrument
repair and complete repeatability/preservation rerun. The paired-premise
analysis grants neither later-trace GREEN nor a scope waiver. Parent combined
registry validation and consolidated lint also remain pending. Product
findings and bug-class closure remain open under the limits above.

## 2026-12-01: original full-trace repeatability repaired

The original absent-peer registrar now records random transaction identifiers
through one injective first-encounter renaming across its entire premise list.
Raw `METADATA_RECEIVING_EVIDENCE` retains the original identifiers. The compared
projection preserves identity equality, order, duplicates, batch boundaries,
null versus empty replay information, keys, read paths, versions and absence.
It changes no metadata model, history, observation cut or run budget.

Seventeen ordinary projection controls pass. An independent finite probe
preserves all 122 identity-equality patterns over 1,458 assignments. Corrupted
identity relationships and other premise facts remain distinguishable.
The [three-file manifest](2026-12-01-metadata-repeatability.sources.json)
identifies this instrument repair separately from the twenty recreation files.

The complete original registrars then run on unchanged production:

| Receiving registrar | Passed units | Semantic RED units | Baseline-blocked calibrations | Passing full-trace repeatability units |
| --- | ---: | ---: | ---: | ---: |
| Controlled and native SQLite | 316 | 243 | 121 | 173 |
| Chromium OPFS | 124 | 243 | 123 | 124 |
| Actual Electron | 34 | 63 | 33 | 34 |

The last column is included in passed units. These are test units, not distinct
bugs. All 331 repeatability units compare two complete traces, including later
premises, action cuts and session observations. The first registrar includes
19 controlled and 154 native repeatability units. Independently reconstructed
raw identity-equality matrices and every other ordered premise fact agree in
each pair. All recorded cleanup lists are empty.

All 680 native/control, 490 OPFS and 130 Electron registered names match their
earlier registrars. Exactly the 124 former native UUID repeatability failures
become passing; all other native statuses remain. Earlier OPFS and Electron
selectors ran only 48 and 12 units respectively. Their executed statuses remain
RED; their skipped repeatability units supply no earlier runtime evidence.

Every remaining failure is attributed to the existing metadata-read law or to
a calibration whose selected clean baseline already violates it. The two extra
blocked OPFS/Electron sensitivity controls select their first journal/queued
construction; native selects a passing contiguous construction. No blocked
baseline receives mutant-kill credit.

The orchestration batch finishes with its done marker and exit zero; individual
registrars retain their semantic RED exits. Before and
after checks match all 169 input files and all 338 production paths. Independent
review verifies the raw results, all twenty recreation source hashes and the
full-trace repeatability comparison. No repeatability blocker remains within
these receiving paths. Electron covers its actual queued legacy/per-subset
path; it supplies no atomic-opcode or journal witness.

This closes META-INSTR-S03. The 549 metadata semantic REDs and 277 blocked
calibrations across these registrars remain production work. S-META03/S-META04,
production GREEN, production mutants and whole-cluster readiness remain open.
