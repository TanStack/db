# Metadata ordering instruments: completed evidence and remaining gate

These are pre-repair metadata results on production HEAD
`6f2474d795c86ec32683cdb9e3b0bdb03d5a05cf`. The
[source manifest](2026-12-02-metadata-ordering-instruments.sources.json)
separately identifies the frozen overlap v17 and delayed-notice v22 instruments.
Later working instruments have additional changes; their results cannot be
attributed to either frozen manifest. No metadata production repair or cluster
closure is claimed here.

## Law and independent model

D6 commit order and D11 source-write/LWW preserve an immutable transaction's
original position when its notice is delayed. Later explicit same-key set or
clear N governs older M; a write to another key does not erase M. D9/D18 make a
metadata-free update a keep, including D16's legal nested recreation of a row
whose metadata was written while absent. Equal explicit set/clear establishes
source authority against a later hydration seed. These are existing decisions
in the [session record](2026-10-22-sync-metadata-session.md), not new policy.

The existing session model supplies every expected metadata value. The overlap
runner allows whole accepted peer prefixes and retains every nondecreasing
prefix explanation across the trace. It rejects M appearing and disappearing
without a governing effect. The delayed runner authors M once before N in one
knowledge projection and omits M in the uninformed projection. A completed
actual journal or original callback supplies knowledge. D15 computes unknown
storage effects against that knowledge at the actual cut; inferred effects are
transferred unchanged, rather than recomputed against fictitious knowledge.
Delivery never authors a second M.

## Completed overlap receiving evidence

The 72 profiles cross partial/full/on-demand, both elected roles, queued M
versus local/peer same/other-key set/clear, and equal explicit set/clear versus
a later seed. Each campaign retains eight generated runs, fixed seed 2220044,
fresh constructed histories and a random campaign. All hosts share the model,
grammar, source observations and comparison. Native SQLite, Chromium OPFS and
Electron each use their actual coordinator and storage path.

| Frozen run | Selected units | Pass | Normal semantic RED | Blocked calibrations |
| --- | ---: | ---: | ---: | ---: |
| Native v17 | 437 | 235 | 82 | 120 |
| Chromium OPFS v18 | 437 | 235 | 82 | 120 |
| Electron v18 | 437 | 235 | 82 | 120 |

All 75 complete-trace determinism units pass per host. The normal REDs include
74 named-metadata losses and eight late-seed authority failures. Actual immutable
notices, mutation payloads, ordered versions and completing snapshots establish
the receiving premises. Native/OPFS/Electron raw records number 1,250/1,245/1,249;
all complete with no body or cleanup diagnostics. These counts include shrink
attempts and calibration baselines, not distinct bugs.

Two new disappearing-M controls reject the older checker; all 26 repaired
ordinary controls pass. The three receiving typechecks, focused lint, changed
lint and registration checks pass. All fourteen inputs and all 338 baseline
production hashes match before and after each receiving campaign. Independent
source and runtime review found no remaining blocker for this frozen overlap
instrument. Production failures remain open; blocked calibrations are not kills.

## Completed delayed-notice native evidence

The 108 profiles cross three paths, two roles, retained/unavailable journal and
nine local/peer same/other-key set/clear or legal local-keep effects. The same
eight-run fixed/random grammar uses campaign seed 2220045. Five public source
cuts distinguish withholding, later effects, baseline request settlement and
original callback delivery. A baseline request may require no additional read;
it is not a claim that eager hydration always performs a physical snapshot.

Native v22 has 654 selected units: 48 normal passes, **170 normal metadata
comparison failures**, 73 passing calibrations, **252 calibrations blocked by
their failing clean production baseline**, and 111 passing full-trace
determinism units. Both campaigns complete every constructed profile. All 1,228
raw records complete with no body or cleanup diagnostics. Every first mismatch
is row metadata; shrinking preserves its law and checkpoint.

All 54 premise/recorder/checker controls and twelve session-model controls pass.
The old checker fails the new combined earlier-mismatch/later-release-failure
control at the intended wrong-law assertion. The DB test TypeScript config and
three receiving-package typechecks pass, as do lint and registration checks.
Nine direct captured seed/path/unit replays, covering all three paths, each
execute one comparison failure at its original checkpoint. All 21 inputs and
338 baseline production hashes match before/after the replay run.

Two independent reviews accept the v22 input/fidelity repairs. They separately
identify an unexercised composition: 611 raw records learn M from an actual
completed journal, while 617 receive an actual unknown-storage input before M
is known. Every such unknown input has empty inferred effects. No actual v22
history performs an unknown observation after learning M. Ordinary controls
express that distinction but cannot supply receiving evidence for it.

## Remaining pre-repair gate

The required composition is learned absent-row M, metadata-free recreation,
actual unknown storage observation that clears differing metadata under D15,
then original M delivery without revival. The existing recovery owner and
missing-row histories do not supply that whole sequence. A companion receiving
grammar now targets it through a genuine missed suffix on key 1 and a fixed
SQLite replay threshold. It must prove the actual unknown response and
completing read on native, OPFS and Electron before metadata production edits.
A source snapshot is insufficient to isolate this distinction because its
truncate/reinserts can themselves supply a newer row-2 metadata clear.

The v22 real-host runs and the newer companion's corrected instrumentation,
complete campaigns, direct replays and independent review remain separate gates
until their results are recorded. After production repair, all comparisons and
currently blocked calibrations must pass, original and rival mutants must fail
at their public comparisons, and changed-function gap accounting must complete.
Reset, rotation, seed races and arbitrary overlapping recoveries need their
own recorded owners; this bounded grammar supplies no evidence for those cells.

## Frozen delayed Electron v23 result

The Electron run completed against the same v22 model/checker and 21 frozen
inputs: **654 executed units**, with 567 other registrations skipped. Its
selected results are 108 normal passes, **110 normal metadata REDs**, 162 passing
calibrations, **163 clean-baseline-blocked calibrations**, and 111 passing
complete-trace determinism units. All 1,374 raw traces complete with no body or
cleanup diagnostics. Independent review verifies immutable payloads, original
positions, primary/rich input agreement, every reference cut against an
authored metadata fold, and unchanged law/checkpoint through shrinking. Both
integrity checks match all 21 inputs and 338 baseline production files.

The different native/Electron counts reflect different observed behavior. With
a retained journal, Electron rewinds later local same-key set/clear N to M,
while native passes those profiles. Several retained peer/other-key/keep
profiles pass on Electron and fail natively. The evidence does not identify the
internal cause merely from these results. Both use the same knowledge rule.
Electron has one actual renderer and two real IPC adapter/coordinator paths;
this is not a claim about two renderer processes.

## Informed-recovery companion: native v27 result

The companion constructs all three update paths and both elected roles. A fixed
actual SQLite replay threshold of four admits the original M/recreation journal.
It then misses all but the final notice of six to eight metadata-only commits
on key 1, so the real larger replay returns an unnamed response. These writes
contain no row change, row delete, collection metadata mutation or truncate.
They supply no named metadata clear for key 2.

All **75 native companion traces** complete six cuts with no body or cleanup
diagnostics. Every trace first records a completed journal supplying M, then
the actual missed suffix, an unnamed response from version 5 through version
11, 12 or 13, and a completed storage read of row 2 without durable metadata.
The informed D15 model infers exactly two effects: the last suffix metadata on
key 1 and absent metadata on key 2. Original delivery remains false at that
cut. The source comparisons check absence there and after original delivery.
All nine complete-trace determinism units pass.

The 43 companion units comprise fourteen normal REDs at the earlier M-loss cut,
twenty calibrations blocked by those failing clean baselines, and nine passing
determinism units. Those earlier REDs retain their original metadata law and
checkpoint. The later D15/late-delivery observations do not create another
confirmed production defect in this run; they distinguish a repair that would
preserve or revive M incorrectly.

All four typechecks and 65 ordinary controls pass on v27. Its three lint errors
remain separate from the semantic evidence. The following source corrects those
reports and strengthens the ID controls so they preserve old equality
relationships while testing disjointness and uniqueness independently. Final
source, static checks, native preservation and both real-host companion runs
remain required before the metadata production gate closes.

## Completed three-family receiving gate and direct replays

Later v34 Chromium OPFS and Electron runs executed the frozen v33 instrument;
native v35 executed the final v35 instrument. Each selected 788 units. The
single semantic checker delta removes an unnecessary `from<M` prerequisite
from the no-prefix unknown-read premise. A row cursor at M does not prove that
the receiver learned M's absent-row metadata. The actual completed response
covering N remains required. An ordinary control distinguishes the correction.
The model, runner, generated histories and public comparisons are unchanged.

| Host/source | Normal pass | Normal RED | Calibration pass | Calibration blocked | Determinism pass |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native v35 | 60 | 198 | 99 | 296 | 135 |
| Chromium OPFS v34/v33 | 60 | 198 | 99 | 296 | 135 |
| Electron v34/v33 | 134 | 124 | 208 | 187 | 135 |

Every failing normal unit rejects source row metadata at its original public
checkpoint. All 1,479 native, 1,481 OPFS and 1,663 Electron raw traces complete
without body or cleanup diagnostics. Independent reconstruction agrees with
every expected metadata cut. Every actual host verifies the recorded source
and 338-file unchanged production baseline. These are sampled, bounded
receiving results; blocked calibrations receive no kill credit.

The informed Electron family passes all 43 units, including fourteen normal
units and twenty calibrations. Its 114 raw traces visibly establish M, then
clear it through a coherent M-informed D15 read, then deliver original M
without revival. Native and OPFS each exercise the same actual nonempty D15
effects in 76 raw traces. Their earlier M-loss defect remains the first RED;
their twenty companion calibrations remain blocked.

The no-prefix family also completes on each host. A local source truncate
governs a key with no prior receiver metadata entry; a later fresh write
applies. Its effect-free unknown-read neighbor must accept original M when M
finally arrives. The latter remains RED on every host. The comparison checks
the original-delivery cut before the fresh write can conceal that loss.

A separate checker-only evaluation preserves all 1,814 normal v34 host
records, their old/new verdicts and archived expected/actual observations.
Zero verdicts change under v35. All 516 archived normal registration statuses
agree with the reevaluation. This is rejudgment, not fresh execution or new
receiving reach. None of those records supplies the separate real-host
`from=M` neighbor; that adjacent freedom is calibrated by the ordinary control.

Fifteen captured native v35 seed/path/unit replays subsequently execute exactly
one RED each, covering partial/full/on-demand crossed with unrelated work,
metadata-free keep, peer clear, informed recovery and no-prefix unknown read.
Every replay preserves its original metadata law/checkpoint and completes with
no body/cleanup failure. All 21 inputs and 338 production hashes match before
and after. No passing truncate replay path was invented; clean truncate
campaign units remain separately credited.

## Actual peer source truncate remains a separate gate

The existing source-truncate law clears earlier row metadata globally. D11
transfers peer source writes, whereas D15/D16 protect orphan metadata under an
ordinary unknown reload. Two independent authority reviews support preserving
both obligations. Their peer-truncate transfer is a stated composition of
accepted rules, not a newly located verbatim maintainer decision.

The real receiving driver's older `peer(reload)` creates its envelope through
a source snapshot, while its model judges only unknown storage information.
That abstraction does not establish composition of actual peer source truncate
semantics. The coordinator receives actual truncate intent but its full-reload
projection can omit it; exact-ID reconciliation can also announce a current
position different from the operation's original committed position.

The new peer-truncate companion therefore records authored intent, original
position, actual wrapper-delivered messages and coherent read certificates
separately. It pairs a real truncate with an ordinary delete after the same
complete certified baseline, and crosses direct delivery, reconciliation,
unavailable replay, later same-key metadata and fresh metadata. The first
native probe finds retained orphan metadata after the actual peer truncate.
That probe also exposes instrument gaps in cuts, input correspondence and
claim-ID projection. Their repairs and full receiving review remain pending.
No same-input protocol conclusion, metadata production repair or whole-cluster
closure follows from that initial probe.

## Authority correction for the peer-truncate candidate

This section supersedes the candidate interpretation above; it preserves the
recorded source facts and run outcomes. Two further independent authority
reviews followed D11/D13/D15/D16/D18 to the eighth-round contract. Every ordinary
full-reload notice uses D15, including direct and reconciliation notices.
Transaction identity and original commit acknowledgement do not claim complete
forwarding of that transaction's source effects.

Consequently, authored peer truncate intent alone does not clear this
receiver's already-absent metadata. A post-truncate value on an absent key is
also not learned from an unknown snapshot. The earlier model imported facts
the receiver had not learned. The **56 candidate normal failures per host** in
native v5 and OPFS/Electron v6 are not confirmed production defects under the
accepted contract. The same-input pair measurements, complete read certificates,
calibration outcomes and repeatability results remain valid observations;
opposite omniscient expectations do not establish a missing product guarantee.

The accepted law needs no extension to continue this repair. The corrected
model stages the authored durable operation, then accepts only named effects
or D15's changed-object observation. It preserves the important distinction:
a known local source truncate governs older M, while a peer's ordinary unknown
reload supplies no absent-key clear. M must apply when its actual original
named callback finally arrives. A stronger guarantee retaining complete truncate
transactions and nondurable metadata through lost notices/replay would be a
separate proposal, with new retention and completeness obligations.

The added same-transaction metadata dimension remains useful: it checks that
the unknown receiver projection does not invent a value the sender alone holds.
It does not assert atomic publication of a complete remote transaction that
the full-reload boundary never supplied. Native/real-host execution and
independent review of this corrected model remain required. Metadata production
was not changed for the rejected candidate law.


## Corrected native information-relative gate (v10/v11)

The corrected model and receiving recorder use the authority above. Two
independent reviews accept the bounded v10 native instrument. All 29 input
hashes and 338 unchanged production hashes agree before and after. All four
package typechecks, focused lint, registration, changed-file lint and 75
ordinary controls pass. The main property passes 328 units: 194 normal,
11 clean calibrations and 123 complete-trace repeatability checks.

The full delayed file executes 831 units: 60 normal pass, 210 normal metadata
RED, 99 calibration pass, 321 calibrations blocked by their failing production
baseline, and 141 repeatability pass. The new peer-truncate/no-prefix profile
contributes twelve constructed RED units across both campaigns. Its failure
is original named M's loss at actual late delivery, under the accepted law.
Known local truncate remains the governing neighbor. No blocked calibration
receives a kill or allowance.

V11 changes one campaign module only. It adds two clean calibrations that reject
unknown full reload wrongly clearing orphan L or inventing an unreceived
post-truncate metadata value. The main property passes all 330 units:
194 normal, 13 calibration and 123 repeatability. Its selected no-prefix
companion executes 134 units: 12 normal pass, 26 normal metadata RED,
26 calibration pass, 49 blocked calibrations and 21 repeatability pass.
The final v11 source review independently checks all 29 inputs, 1,272 raw
records, 144 repeat pairs and both-campaign 72/18-profile reach. It finds no
new blocking instrument issue. These are native results; the fresh v12 OPFS
and Electron campaigns remain separate pending receiving evidence.

Six current-law v13 direct native replays subsequently reproduce exactly one
metadata RED each. They use captured seed 2220045, path `0:0` and the actual
random-unit coordinate for partial/full/on-demand crossed with both roles.
Each completes all six cuts without body or cleanup error. Its first failure
is `source reads its row metadata (metadata.row.get)` at
`original notice delivered after the baseline request`: expected M is absent
from production. An actual ordinary unknown peer reload and coherent empty
read precede the original callback. The later fresh write succeeds without
concealing the earlier comparison. Independent review verifies those source
facts, exact selection and all 29/338 before/after hashes. These replays are
not the rejected historical peer-truncate candidate expectations.

## Guarded metadata ordering receiving gap

Existing guarded admission and source-slot oracles exercise real metadata-bearing
commits, but do not compare row-metadata authority against late original M or
metadata seeds. A bounded inventory identifies the missing observations. The
new companion uses the existing SessionModel and full applied comparison for
accepted same-key/other-key metadata and known local truncate, and for refused
metadata/truncate followed by a seed and actual original M. Both elected roles
remain generated; payload values and repeated writes stay random.

The first v1 static checks pass, including core/browser types and lint. Its
native test collection fails before registering any test because its two new
property IDs were missing from the static registry. That run supplies no product
RED, GREEN, reach or calibration credit. The missing registration is repaired.
Independent source review also identifies failure-fidelity and reach-premise
gaps; their repairs and actual applied-receipt recording are pending execution.
A further test-helper repair propagates an actual writer rejection to its held
reply wait, so it can report the receiving failure and clean up.

Native and OPFS execution, clean calibrations, review of the final guarded
instrument and complete receiving verification remain required before metadata
production changes. Electron currently exposes no guarded source capability;
its ordinary metadata receiving obligations remain intact. No whole-cluster
closure follows from these native instruments or from the new source alone.


## Final information-relative receiving review (v12)

Fresh OPFS and Electron v12 use the exact final v11 29-input source and the
unchanged 338-file production baseline, verified before and after. Each host
selects 464 units. Each main peer-information property passes all 330 units.
Each no-prefix family has 12 normal pass, 26 normal metadata RED, 26 clean
calibration pass, 49 baseline-blocked calibrations and 21 repeatability pass.
All 1,274 raw histories per host complete without body or cleanup failure.
Independent host reviews verify all 144 complete projected repeat pairs,
both-campaign 72/18-profile reach and first-failure preservation at original
metadata delivery. OPFS supplies 1,277 bound atomic read callbacks; Electron
supplies 1,187 coherent legacy groups reconstructed from actual complete
resume/subset/resume payloads. Neither diagnostic reads nor producer intent
supplies receiving credit.

Both v12 hosts' two generated no-prefix failures take the peer-truncate route.
Their 26 normal failures split into fourteen peer-truncate and twelve local
unrelated-write failures. Independent review also corrects the earlier v10
narrative attribution of its two generated failures: its raw results have the
same fourteen/twelve split. V10's aggregate 210 normal REDs and raw/audit verdicts
remain intact. The earlier unsupported global-peer-truncate expectations stay
refuted; none is reused as a current-law failure.

## Bounded guarded ordering gate (v9 source, v10 OPFS, v11 replays)

The repaired guarded owner records actual coordinator fulfillment or rejection,
actual applied receipts before and after the held result, and the same original
metadata callback. Direct stale-predecessor refusal rejects; forwarded refusal
returns a failed reply. The recorder retains and delays the actual outcome,
then returns or rethrows it. Both lawful forms reach the seed and late-M cuts.

Native v9 and fresh OPFS v10 each execute 133 units: sixteen normal pass,
six normal metadata RED, eighty clean calibration pass, eighteen baseline-blocked
calibrations and thirteen complete-trace repeatability pass. Native's 225 and
OPFS's 228 raw histories all complete without body or cleanup failure. All normal
failures lose M after an unrelated accepted metadata write. Same-key/local-truncate
neighbors retain their governing authority; refused work preserves the later seed
and accepts the actual original M. Two captured native v11 seed/path/unit replays
reproduce one intended metadata failure each, with no body/cleanup failure.
Each execution verifies all 32 inputs and 338 unchanged production files.

Core/browser typechecks, focused lint, registration and changed-file lint pass.
Independent v9 source/native review finds no remaining GM-01 through GM-08
instrument issue within this bounded scope. It verifies full observations,
actual admission/receipt premises, all ten constructed profiles in both
campaigns and all thirteen projected repeat pairs. The receiving/replay review
remains separate until its final artifact is recorded.

The first v2 attempt, like v1, collected zero tests: its mapped object-constant
arbitrary could not accept constructed histories for shrinking. A primitive-record
grammar repairs that failure. V3's direct-refusal diagnostics exposed a recorder
assumption, not a product value failure. V8 stops at initial lint before tests.
These attempts receive no claimed product comparison or reach credit.

## Further order distinctions remain open before metadata production

A separate obligations review identifies candidate-sensitive distinctions that
the current bounded grammar does not establish. A local ordering stamp must be
challenged with requested position < original M < certified commit position.
An unknown-read stamp needs response position J < original M < actual coherent
read R, where R really inferred a governing object change. The existing M before
J cannot distinguish a stamp at J from a stamp at R.

The same review identifies a model question under existing D15/D16: an actual
dropped row is a source delete, so a later hidden metadata effect may need an
explicit inferred clear even when the uninformed projection already read
metadata absence. Source authority and the smallest legal distinguishing history
are being checked before any expectation changes. Global peer-truncate authority
is not proposed. Stamp qualification across reset/rotation/new runs and existing
guarded abort behavior also remain required repair obligations.

These open distinctions prevent a complete metadata gate or whole-cluster
closure claim. Metadata production remains unchanged.


## Dropped-row model correction under D15/D16

An independent source/authority review resolves the question above. D15 names an
actually observed dropped row as a source delete; D16 gives that delete a per-key
metadata clear. Equal prior absence does not remove the clear's authority.
The old effect list could contain row absence alone. Transferring it into a
projection containing older hidden M then left M alive. The corrected effect
list includes row-metadata absence for that actually dropped row, with no new
model state or receiver-global peer truncate.

Two supplemental model-law controls run against the unchanged model first:
four existing controls pass and both new controls fail. One exposes old M after
transferring the inferred row drop; the other accepts a later metadata seed after
that source-backed row was deleted. The old predictions are respectively M and
the later seed; existing D15/D16 require absence in both. This is model-only RED,
not production RED or a production mutant kill. The minimal model-rule repair
adds the delete's metadata consequence even when values compare equal.
Generated real receiving histories, corrected-model GREEN and adjacent-case
preservation remain required. Existing already-absent peer-T cases retain their
information-relative law.


## Extended certified-position and dropped-row receiving evidence

The extended guard now places the requested local position strictly before M,
with its actual certified success strictly after M. All twenty profiles run in
both campaigns. Native v12 independently verifies 128 accepted strict intervals;
OPFS v15, on frozen v14 source, verifies 124. Each retains 271 units with eighteen
normal metadata REDs, 120 clean calibration passes, 86 blocked calibrations and
23 complete projected repeat pairs. Generated unseeded profiles can change the
first-cause split; they do not change the registered unit outcomes or law.

The corrected dropped-row model passes six supplemental model-law controls.
Frozen v14 native and v15 OPFS/Electron each pass all 108 dropped-row units.
Independent receiving review verifies 233 raw histories per host, including
actual atomic OPFS bindings or coherent Electron legacy groups, and fifteen
complete projected repeat pairs. These runs have the stronger actual facts but
retain the v14 enforcement gaps DR14-01/02; their source does not inherit later
predicate repairs.

Frozen v16 uses the shared stronger dropped-row predicate in both comparison and
reach. Native passes 132 units: 26 normal, 91 clean calibrations and fifteen
complete projected repeat pairs. Independent review checks all 257 raw dropped
histories and 420 raw guarded histories. All 33 frozen input hashes and 338
production hashes match before/after. All four package typechecks, lint,
registration and changed-file lint pass. Exact-v16 further-host runs remain
separate receiving obligations.

The preserved v16 native owners retain every earlier registered unit status:
437 overlap, 330 corrected peer-information, 134 no-prefix delayed and 697
ordinary/informed delayed units. The 1,598 selected units have 865 passes and
733 failures; independent review classifies all 292 generated normal REDs at
their original source-metadata checkpoints. Every failing shrink preserves its
law/cut. All 339 complete projected repeat pairs agree. The peer-information
census is 146 generated normal units, 48 fixed histories, thirteen calibrations
and 123 repeatability units; its fixed histories are not extra repeat pairs.

A consistent early-journal knowledge control remains after v16's flag-only
control. Current source correctly excludes early M knowledge. The missing
control must establish a mutually consistent earlier M journal, knowledge and
public prefix before demonstrating rejection of that uninformed-state claim.
This is an untested instrument distinction, not a newly observed production
failure or a product-law choice.

## Further read-position and same-transaction detail instruments

The coherent-read companion adds changed, clear and effect-free neighbors to the
same session judgment. Its schedule holds actual response J before admission,
commits and withholds M, commits and misses N, then reads R with J < M < N <= R.
Actual source read entries remain observed through original delivery. A later
real peer replacement supplies a receiving probe while preserving model-derived
durable rows and metadata. No query-count or scheduling deadline is promised.

The first v17 selector executes zero tests. The corrected smoke executes but
finds an attribution defect in the test's shared last transaction ID. It is not
a product RED. Independent source review also requires stronger read binding,
trailing-cut checks, failure ordering, later-journal knowledge, probe validation
and projection controls. Repairs are under fresh verification and receive no
inherited source or execution verdict. Metadata production remains unchanged.

A separate source review finds same-transaction detail absent from the grammar:
X deletes a row and then sets its metadata M in one commit. An unknown read at
exactly X's position loses that tail; actual named X detail must later preserve
its issue order. A held seed also needs X's row effect, while a newer metadata-
free update must keep its own row and not acquire metadata-write authority.
The planned two-projection relation treats the exact-X read as partial knowledge
of that same authored event. It does not suppress a genuinely later D15 effect.
No executable same-X receiving result or closure is claimed yet.

These remaining states and stamp qualification across reset, cache rotation and
new sync runs keep the metadata gate and whole cluster open. The public laws
remain D6/D11/D13/D15/D16/D18. No new global peer-truncate guarantee, allowance or
SDK change is introduced.

## Final coherent-read and dropped-row receiving evidence (v24/v25)

The final frozen v24 source resolves the v16 consistent early-journal control.
All twelve dropped-row constructions now corrupt the earlier M journal receipt,
knowledge flags, public prefix and pre-drop metadata consistently. The shared
premise rejects that informed trace before a generic inconsistency can supply
the verdict; the same predicate excludes it from the uninformed declared state.
These are checker corruptions, not actual early journal deliveries by the host.
Native v24 and OPFS/Electron v25 each pass all 144 dropped-row units: 26 normal,
103 clean calibration and fifteen complete projected repeatability units.
Every older dropped-row unit and budget remains.

The coherent-read owner uses the existing SessionModel knowledge projections.
Actual response J is held before admission; M is committed and withheld; N is
committed and missed; then actual coherent read R completes. All reviewed runs
have `from=2 < J=4 < M=5 < N=6 <= R=6`, reset epoch zero. Changed/clear R supplies
a later governing metadata effect. Equal R sees baseline L and supplies no
key-2 effect; the actual original callback must then reveal M. A reached row
version alone does not acknowledge unlearned metadata.

| Run on frozen v24 | Selected | Pass | Normal metadata RED | Blocked calibrations | Complete repeat pairs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native v24 | 497 | 417 | 14 | 66 | 36 |
| Chromium OPFS v25 | 497 | 417 | 14 | 66 | 36 |
| Electron v25 | 497 | 417 | 14 | 66 | 36 |

Each coherent property contributes 353 units: 24 normal passes, fourteen equal-
profile metadata REDs, 228 clean calibration passes, 66 blocked baselines and
21 complete projected repeat pairs. Each dropped-row property contributes the
144 passing units above. All fourteen normal failures first lose M at
`original callback completed after the coherent read`, under
`source reads its row metadata (metadata.row.get)`. Production exposes L.
All failing shrinks retain this checkpoint/law; baseline-blocked calibrations
are not kills or additional product defects.

Independent review checks 499 native, 497 OPFS and 496 Electron coherent raw
records, plus 269 dropped-row records per host. All complete without body or
cleanup diagnostics. OPFS binds 497 initial atomic reads and 378 actual probe
reads; Electron reconstructs 496 initial and 379 probe legacy reads from equal
complete before/after certificates in the same hydration scope, target, claim
and reset lineage. Every actual row key/value and durable metadata projection
agrees with the model. All eighteen coherent and twelve dropped-row profiles
occur in both campaigns. Equal profiles reach the receiving premise and fail
the value comparison; neither entire coherent campaign is GREEN.

The read-entry hook remains armed through original release and the later real
snapshot probe. Baselines perform zero receiving row reads inside original
release. That is a permitted implementation choice. The real later probe
establishes armed-hook reach, while `N → M → N`, later-diagnostic and repeated-
proof controls establish checker sensitivity and preserve distinct intermediate
values. They are **not** an executed production StampJ-plus-repair-read mutant.
That production experiment remains unexecuted. No baseline selects the optional
later named-N journal projection; its source review is not actual branch reach.

The executed v24 archive is SHA-256
`9aca30b32139eb1a37d6c28bd02cb59dde2ff5e8884ac07114846d771e81da4d`.
All 35 before/after input hashes match, and 338 production hashes remain
unchanged. All four package typechecks, focused lint, registration and changed-
file lint pass. V25 verifies the same 35/338 files before and after each host.
The linked source manifest records the exact independent reports and artifacts;
this final evidence supersedes their earlier pending static/host qualifications
only for these frozen receiving paths.

## Preserved native owners and direct coherent replays (v26/v28)

V26 runs the older owners on frozen v24's broader facts-only receiving driver.
All 1,598 registered unit statuses match v16 exactly: 865 pass and 733 fail.
All 292 generated normal RED units retain their first law and checkpoint, and
all 339 full projected repeat pairs agree. The independent audit covers 3,830
raw histories: 1,546 delayed, 1,241 overlap and 1,043 corrected peer-information.
The 497 new unrelated units are skipped by this preserved-owner selector, not
omitted old histories. Before/after checks preserve 35 source and 338 production
files. Immutable peer-submission capture and retaining additional public/durable
row keys therefore have native preservation evidence; known metadata failures
and 441 blocked calibration baselines remain open.

Six v28 direct native replays reproduce the captured equal-profile failures
across partial/full/on-demand and both elected roles. Each uses seed 2220049,
the exact captured shrink path and unit, selects one assertion, emits one
complete raw trace, and fails only the original metadata comparison. The entire
source-defined projected result matches its unique frozen-v24 shrunk record,
including public rows, receipts, effects, receiving proof and durable data.
Each process skips 1,327 unrelated assertions; these are six direct replays,
not six complete campaigns. The earlier failed plan-generation attempt executes
no replay and receives no credit.

V28 uses frozen v27 archive SHA-256
`1ad16653e6dfae0f3bf5bd3bf93874bcafb4aec67ca3deec0d004c6273a40b0e`.
The coherent campaign is unchanged from v24; its read-binding helper is renamed
and exported without changing its algorithm. Unused named-detail scaffolding
receives no coherent replay verdict. All 38 source and 338 production hashes
match before/after. These replays establish failure fidelity, not repaired
production GREEN, production-mutant sensitivity or named-N branch reach.

## Same-X detail: corrected known-prefix authority and v29 classification

Two independent authority analyses explicitly **supersede ND27-03's earlier
recommendation that a later read of N at q must clear M**, and the matching
over-broad sentence in `metadata-same-position-model-plan.md`. Those earlier
records remain immutable in the source manifest as challenged interpretations.
The correction derives from existing D6/D9/D11/D13/D15/D16/D17/D18; it is not a
new maintainer decision or permission to retire ordinary unknown-write tests.

The bounded complete history is actual X detail at certified p, whose ordered
effects delete the row and then set M, followed by the receiver's own certified
metadata-free **update** N at `q=p+1`. Its source intent is an update over the
issue-time seed; a normalized durable insert is not a source insert. Once actual
X detail and the actual N certificate account for every source position through
q, the source fold is N's newer row with run-local metadata M. Durable metadata
may remain absent: keeping metadata does not materialize it.

A second same-ID reconciliation/read at that already explained q adds no source
metadata command. After original X detail, M must remain; the law does not
require an extra query. A valid implementation may avoid that read when its
complete certificate is sufficient. A genuinely unexplained later interval is
the necessary neighbor: an actually missed later source clear followed by a
coherent read or complete named journal can supply a later governing effect.
Neither a later read position alone nor the test producer's private intent
establishes that effect. The accepted [session record](2026-10-22-sync-metadata-session.md) also distinguishes per-key
unknown authorship from the key becoming known again through this tab's source
write. Full-reload shape alone cannot erase received source information.

The analyses do not establish a universal rollback algorithm for arbitrary late
journals, or settle every intermediate cut before original X detail. The next
known-prefix/unknown-suffix receiving extensions remain unexecuted. Preserve
actual earlier cuts and use the after-original-detail neighbor to distinguish
already explained reads without inventing pre-callback M knowledge. The earlier
coherent J/M/N/R changed/clear cases still contain genuinely missing later source
information and retain their governing D15 effects.

Frozen v27's limited named-detail smoke had two passes and four genuine metadata
REDs among six selected partial/tab-0 constructions. Its later v29 full native
run has 401 selected units: sixteen normal passes, **33 genuine normal metadata
REDs**, **25 receiving-premise failures**, 64 clean calibration passes, 224
blocked baselines and 39 complete repeatability passes. The 25 premise failures
are on-demand histories whose fixture incorrectly requires its setup claim to
match the receiving sync run's separate valid claim for the same cache generation.
They are false instrument claims, **not production metadata REDs**. Preserve
receiver/setup claim roles and generation qualification rather than dropping
claim checks. The actual metadata REDs still first fail at
`original named detail applied in its original transaction order`; metadata is
the first compared field even where a public-row error also exists.

V29 verifies frozen v27's 38 input and 338 production files before/after, but it
does not repair the named-detail owner. Early complete-X knowledge, certified
successor intent/order, earlier-cut failure fidelity, per-cut durability and
strong receiving controls remain open work. Later local claim-binding repairs
and the proposed known-prefix/unknown-suffix grammar have no execution credit
from v29. No new metadata production edit, allowance or closure follows.

The final metadata gate still requires the repaired named-detail receiving
instruments, the actual transient production mutant, actual named-N journal
selection, and lifecycle qualification across reset, cache generation/claim
replacement and new sync runs, including the guarded after-durable abort
boundary. Known metadata production REDs and their blocked calibrations remain
open. These records supply bounded evidence; the bug cluster is not closed.

## Canonical named-detail native evidence and open instrument gaps (v32)

Canonical frozen v32 runs all 1,121 native named-detail units: 309 pass and 812
fail. Normal campaigns have 24 passes and **74 genuine original-detail metadata
REDs**. Bound calibrations have **234 clean passes and 738 baseline-blocked
failures**. All **51 entire source-defined projected repeat pairs** agree.
Every normal RED first violates `source reads its row metadata
(metadata.row.get)` at `original named detail applied in its original
transaction order`; none is a receiving-premise, model, setup, timeout or
cleanup failure. A public-row error accompanies the metadata error in some
histories, but metadata is the first executed comparison.

The independent data audit covers **1,387 complete raw histories and 8,682
direct durable cuts**, with no body or cleanup diagnostics. Every one of the
48 constructed path/role/semantic profiles has actual qualifying receiving
facts in both fixed and random campaigns. The audit reconstructs the complete
expected public/durable observation independently and checks actual immutable
X submission/reply, receiver claim, exact-X atomic read, issued UPDATE N,
metadata omission or explicit write, adjacent successful N certificate and
fresh continuation. It preserves the distinction between a source update and
its normalized durable insert.

The two after-original neighbors have actual native receiving evidence:
187 known-prefix histories acknowledge X at original p=2 while reading current
q=3, and 201 unknown-suffix histories acknowledge X at p=2 while reading r=4
after an actually missed, successful metadata-only clear at r=q+1. The known
prefix supplies no new source metadata command. The suffix remains unseen
until real receiving information supplies its D15 effect. All currently
observed later receiving paths use actual atomic reads; no named-clear journal
selection is credited. The known-prefix law permits an optimized no-read
implementation. Its observed read count is not a product requirement.

The first original-detail RED still blocks the later-neighbor calibrations.
Their retained later observations and direct durable snapshots do not earn
clean later-neighbor kills past that earlier error. Passing repeatability may
faithfully repeat the same wrong metadata value. This is native-only evidence:
no v32 OPFS/Electron receiving, named-detail direct replay, production GREEN,
production-mutant kill or whole-cluster closure is claimed here.

The executed archive SHA-256 is
`190115986064e379cde6270ff0c83325caa3b2c01892a0dcb75bb14a54b76083`.
All **38** captured source files match equal before/after input manifests;
**338** production hashes remain unchanged before and after. Four package type
checks, focused lint, registration and changed-file lint pass, as do eight
ordinary model-law controls. The exact independent evidence is:

| Artifact | SHA-256 |
| --- | --- |
| `metadata-named-detail-native-review-v32.md` | `4ce655c91bdf5a0ed3e35088b09ca743b93f74cf241350a6f5e9605746198430` |
| `metadata-named-detail-native-review-v32.audit.json` | `ce3ffd4f0e023be57e43f8e39b43d1759cc5f70296c3c88f20c905a4f15d5294` |
| `metadata-named-detail-native-review-v32.sources.json` | `2a082477ae62cd0dc3f27fefdabd540694837c7be9f9404bdd05a11097579f03` |

These bounded native results do **not** close the source-review findings.
`metadata-named-detail-source-review-v32.md` records the following **OPEN
instrument gaps** at frozen v32:

- ND32-01: a failed diagnostic read can erase the actual pre-reconciliation
  source prefix and replace an already captured public error with a missing
  premise.
- ND32-02: the claimed unseen suffix prefix excludes named traffic but does
  not exclude an actual bound receiver read through the suffix position.
- ND32-03: the named-journal alternative is not bound to the raw successful
  response, exact delta and completed interval; raw early-X journal exclusion
  is also insufficient when derived receipt fields are absent.
- ND32-04: later reconciliation/effect work retains the preceding pre-R
  checkpoint label.

The separate `metadata-named-detail-source-review-v34.md` describes structural
repairs for those findings, but identifies **OPEN ND34-01**: a malformed suffix
receipt acquired at a later cut can replace an earlier valid R metadata
mismatch. The v34 source review supplies no executed control, reach or receiving
credit. Further v36 source/repair verification is in progress and receives no
borrowed closure from v32. Earlier report text and identities remain unchanged;
actual passing trace premises and completeness of the instrument's legal
history/error coverage are separate claims.

## Lifecycle inventory authority and receiving-route clarifications

The earlier lifecycle inventory remains a proposed coverage inventory. Its L5
claim that successful guarded durability alone makes subsequent cancellation
ineffective is **retracted** by
`metadata-guarded-abort-D21-authority-clarification.md`. Existing D21 places
persisted source acceptance at core handoff and contains no accepted guarded
exception. The after-durable/before-handoff guarded receipt and source-state
outcome is **pending an explicit human contract decision**. Compulsory
fulfillment, a new acceptance boundary, or a cancellation result copied from
current production must not enter an oracle as an accepted law. Either future
choice must account truthfully for the already committed durable/peer effects.
This clarification chooses neither outcome.

The inventory's L1 assumed a normal built-in route where an already running
V1 runtime receives a real reset message and continues with its old V1 adapter
against V2 storage. `metadata-reset-real-host-route-clarification.md`
**supersedes that route assumption**. Built-in providers perform actual schema
resets but publish no `collection:reset` message. Existing controlled reset-input
laws remain; their sender premise is not real built-in reset delivery.

The required shipped-host receiving evidence is instead an actual schema reset
through normal V2 resolution, a warmed stale V1 descriptor rejecting a later
data operation before changing current V2 durable state, and a newly resolved
current-schema V2 runtime starting in the new epoch and continuing correctly.
Compare the established current rows, row/collection metadata, source token,
position/epoch and committed-ID evidence before and after stale access. Preserve
receiver/setup/writer claim roles. Native SQLite, real OPFS factories and a
schema-aware Electron main-process resolver must supply their own actual
receiving facts; a fabricated reset envelope or renderer-only schema change
cannot replace them. No automatic V1 in-place schema rebinding is promised.

The source manifest identifies the inventory, both clarifications and the
v32/v34 source reports. These amendments are authority/route corrections and
open evidence obligations, not executed lifecycle tests or a new product law.
The actual StampJ-plus-repair-read production mutant, the coherent owner's
never-selected named-N journal branch, remaining lifecycle qualification,
known metadata production REDs and blocked calibrations remain open.
