# SQLite public guarantees mutation audit

The anchor IDs below refer to the SQLite mutation inventory at local commit
`794d17ce2`, relative to the reviewed head `6483d37b1`. They identify
operators within the three scanned source files at that revision. The stable
operator key, which includes the function and original expression, carries
the identity across edits.

The original list had 51 open changed-line anchors. A public counterexample
changes the exposed Collection rows, source metadata, a source receipt, or
the safe receipt of peer writes after reset. A witness can compare a read
while work is held when an actual consumer can make that read. The audit
does not require a particular private map entry or a particular order of
private edits.

## Reproduced public failures

These 28 original operators each fail an oracle that passes on the resolver.
The middle column describes the public difference under mutation.

| Original operators | Public difference | Receiving oracle |
| --- | --- | --- |
| `M1713`, `M1796`, `M1800`, `M1834` | A local metadata-free update settles an older gap. A later named reload would replace the retained seed metadata with older SQLite metadata. | `sqlite-reload-object-authority`, named reload after a local row write |
| `M1715` | A failed read would recover older metadata over a local clear. The source getter sees the wrong value at acceptance. | `sqlite-baseline-acceptance`, unobserved peer baseline after a local metadata clear |
| `M1770` | While an accepted delete is held, a reread for a different row would resurrect cached metadata over the local clear. | `persistence.known-reload-after-held-delete` |
| `M1771` | A later seed would replace the metadata of a row restored by reset. | `persistence.bounded-read-source-authority-during-hold`, reset read |
| `M1797` | A normal bounded cached read would replace still-held metadata while reading a changed row. | `persistence.accepted-row-validation`, bounded read keeps held metadata without a named write |
| `M1799` | An unseen row that enters an active filter would publish without the row's durable metadata. | `persistence.targeted-partial-transition`, active filter and enter |
| `M1844`, `M1863` | A bounded read on a host that omits optional metadata controls would fail to publish the durable row. | `persistence.accepted-row-validation`, bounded read without a metadata API |
| `M2165` | A late seed would replace an unseen durable row already accepted by a bounded read but held from consumers. | `persistence.bounded-read-source-authority-during-hold`, bounded read after unknown writes |
| `M2178`, `M2183` | Complete validation with retired demand would fail to remove a deleted row. The field-drop variant looks empty through iteration, while the exposed `Collection.base` still contains the key. | `persistence.accepted-row-validation`, retired demand confirms a durable deletion |
| `M2961` | A delayed same-term notice from before a reset would replace current public rows with old payload, or a current notice would be lost. | `persistence.same-term-notice-after-reset`, both notice orders |
| `M3046`, `M3072`, `M3083` | An old response or fallback would hide the next live row or its notice's metadata after storage resets across cleanup. | `persistence.restarted-receiver-accepts-current-notice`, three retirement cuts |
| `M3057` | A gap snapshot equal to the old exposed row would leave a different held source edit to publish. | `persistence.gap-snapshot-validates-held-row` |
| `M3077`, `M3079`, `M3082`, `M3084` | Rejecting a gap pull would lose either the missed durable rows or the triggering notice's metadata for an undemanded key. | `sqlite-reload-object-authority`, rejected gap pull |
| `M3269` | A targeted metadata notice would reject the next source commit on a host that omits optional metadata controls. | `persistence.accepted-row-validation`, targeted notice without a metadata API |
| `M3270`, `M3272`, `M3274` | A named metadata edit would undo an earlier completed row comparison. A later bounded read would take authority that belongs to a new seed. | `sqlite-reload-object-authority`, named metadata after a completed row comparison |
| `M3815` | A failed-read source transaction would reject when its caller omits the optional abort signal. | `sqlite-baseline-acceptance`, cached baseline without an abort signal |

The scoped 51-anchor run scored 15 reproducible assertion kills across six
owner files. The additional 13 listed above were checked by individual
stable operator replays. The `M2183` replay omits the property and its
separator so the mutated object remains valid TypeScript.

### Full peer reload without optional metadata controls

Two original anchors, `M2232` and `M2236`, belonged to a guard that made
optional metadata a prerequisite for row replacement. The original code
silently skipped durable rows on that route. Removing the metadata
prerequisite replaces both original operators. The row controls and the
metadata controls each have their own availability check.

- **Law** — A full peer reload publishes the rows covered by active demand.
  Row acceptance does not require the optional `SyncConfig.metadata` API.
  The upstream contract is the `SyncConfig` callback type. The applied row
  and the following source receipt are available to consumers.
- **Reach** — The declared `peer reload without a metadata API` state uses
  a real Collection and persisted wrapper with controlled storage and notices.
  The fixed and random constructed campaigns each ran five histories.
- **RED** — With `794d17ce2` production, both constructed campaigns failed at
  `after validation`. The expected durable row was missing.
- **GREEN** — Both campaigns pass after row replacement uses the row
  controls alone. The source receipt also reaches acceptance.
- **Mutant** — Restoring the metadata prerequisite is the old production
  behavior that both campaigns reject.
- **Limits** — This checks an active on-demand receiving path. The controlled
  host omits metadata controls on purpose. Native SQLite and Chromium
  receivers cover the usual host that supplies the API.

Run the RED and GREEN comparison with the same oracle test changes:

```sh
TANSTACK_DB_ORACLE_SEED=2220047 pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/persisted-oracle.test.ts -t 'peer reload without a metadata API' --coverage.enabled=false
```

### Named metadata survives a row reread

- **Law** — A peer's named metadata write for an absent key reaches the
  receiving source under D11 and D16. A subscriber reading the changed
  public row can read the metadata in the same publication.
- **Reach** — Both campaigns construct a set and a clear, with and without
  a same-notice row change, under active and retired demand.
- **RED** — Native SQLite showed that a metadata-only notice worked, while
  bundling the edit with a public row change left the old metadata visible
  in the subscriber and at settlement.
- **GREEN** — The reread uses durable metadata for the objects it sees and
  stages any remaining named edits within the same publication. All 29
  native cases and reach checks pass.
- **Mutant** — Dropping the remaining named edits from either replacement
  or retired-demand validation restores the missing metadata on that route.
- **Limits** — The native case uses one absent key and a different public
  row on two Node SQLite peers. It does not claim that an intermediate
  private map update is observable.

Run the native oracle at seed 2220047:

```sh
TANSTACK_DB_ORACLE_SEED=2220047 pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/sync-metadata-recovery-oracle.test.ts -t sqlite-named-metadata-alongside-row-reload --coverage.enabled=false
```

A delayed notice and a later durable write can name the same key. The
active- and retired-demand histories in
`persistence.covered-metadata-from-newer-read` compare the exposed row and
the source metadata. They reject restoring the older named value over the
value from the reread. Any key the read covers follows the resolver's
metadata decision. Only names outside the read's edits use the notice.

## Other original anchors

Five operators affect private representation on the paths checked. These
findings do not grant an allowance for a surviving anchor.

| Original operators | Reason |
| --- | --- |
| `M1740`, `M1858` | The recovery or reload stages an absent metadata value with a private map set where production stages a delete. The source getter and dehydrate agree at the observed cuts. The focused 57 recovery and 210 reload checks passed under these variants. |
| `M1836` | This records knowledge before an unknown peer write has occurred. No read uses those extra entries while peer authorship is known. The transition to unknown clears them first. |
| `M1861` | Removing the optional receiver from the metadata delete would matter if the receiver were absent. In that case its earlier read and the desired absence both equal `undefined`, so the function already returns. |
| `M3064` | Omitting a false flag on the private detailed-replay object leaves the consumer's truthiness checks unchanged. The object is constructed after receipt and is never sent. |

`M3070` is distinguishable by the existing bounded replay-work assertion.
The direct replay changed the number of pulls. The checked public maps had
the same keys and values, and the durability comparisons agreed. That run
does not demonstrate a public row or receipt violation.

## Disposition of the last 15 anchors

The follow-up started at `1e3ac890f`. Thirteen more original operators
change a public row, a source receipt, a provider promise, or the next
Collection preload. The reentrant metadata operators share a repair to the
retiring read. The other public cases retain the production guards and
add distinguishing histories.

| Original operators | Public distinction and executable witness |
| --- | --- |
| `M1721` | Reload during handoff from failed-read recovery changes the retired source receipt from `AbortError` to `TypeError`. The current-run neighbor still accepts and preserves the recovered row and metadata in `persistence.failed-read-recovery-during-reload`. |
| `M1849`, `M1850`, `M1853` | Cleanup inside a storage row's `getKey` lets these variants reject the old source baseline request with `TypeError`. `persistence.retirement-during-metadata-read` compares that request and the following run's source receipt. The parent also failed without mutation under reentrant reload. The repair binds each storage read to its own controls and transaction. |
| `M1854` | The old dynamic pending-transaction lookup read a preservation set that could belong to another phase. For a live storage transaction, `beginStorageRead` always initializes the set before applying a row. The repair removes the optional-set access and uses the initialized transaction directly. |
| `M2139`, `M2141` | A provider snapshot can reenter cleanup while the source certifies it. The exact mutants reject the retired source's baseline promise with `TypeError`; `persistence.resume-baseline-cleanup-settlement` checks that promise and the new run. |
| `M2144` | The changed OR operand would matter if Collection state were absent while the required row controls were installed, or the reverse. The wrapper installs and clears both together without a callback between those assignments. The exact mutant survived the witnessed cleanup cut. The repair removes the redundant control tests from the state guard. |
| `M2230` | Cleanup during the durable row comparison rejects the provider's hydration callback with `TypeError`. `persistence.reconciliation-scope-cleanup-settlement` reads the callback's settlement through the adapter and confirms the following preload. |
| `M2271` | An ordinary reread can accidentally classify a peer's named metadata as seed metadata. The next seed then overwrites it. The native `sqlite-named-metadata-alongside-row-reload` oracle checks both the subscriber's read at publication and the late seed's row and metadata afterward. |
| `M2292` | Reload retains an accepted delete under an optimistic hold. A later reset can try to write the absent seed row, crash the Collection, and reject a source receipt. `persistence.reset-after-reload-with-held-delete` checks the restored durable row and following receipt. |
| `M3036` | An old gap reply arriving after cache rotation starts can open retired storage and reject the next live source receipt. `persistence.gap-reply-during-cache-rotation` crosses detailed, full, and rejected replies and checks readiness, visible rows, and source settlement. |
| `M3078`, `M3300`, `M3301` | A rejected pull or a targeted reload can start old provider work after cleanup and keep the fresh preload waiting on it. `persistence.retired-peer-work-leaves-fresh-preload-unblocked` compares the actual preload's settlement before the retired provider gate is released. |

The follow-up checks observable receipts and publications. It does not
count a private map update, an extra operation alone, or a test timeout
as proof that a public guarantee broke.

### Retirement during a storage row write

- **Law** — Cleanup and reload invalidate the old sync run. A storage write
  that reenters either cannot use the next run's controls. Authority comes
  from the cleanup and reload entries in the project glossary.
- **Reach** — The controlled oracle crosses cleanup and reload with
  bounded demand and the source baseline capability. The Node SQLite
  receiver crosses cleanup and reload during the real SQLite scope and
  checks a peer reread carrying metadata with active and retired demand.
  Each constructed state reached five histories in both campaigns.
- **RED** — At `1e3ac890f`, reload from `getKey` rejected the original
  source baseline and the provider's hydration callback with
  `TransactionError` in the controlled and native receivers.
- **GREEN** — Capturing the read's controls and pending transaction lets
  both native and controlled retirement settle. The new run accepts its
  source row, and the ordinary read, held-seed, and reset neighbors pass.
- **Mutant** — Sending a retiring read's metadata to the new controls
  restores the rejection. The controlled and native comparators reject it
  at their settlement checkpoints. Removing the final control fence
  fails the matching active- or retired-demand peer reread.
- **Limits** — The exact provider scheduling and throwing scope in the
  retirement and cache-rotation comparisons are controlled. The existing
  Chromium OPFS witness checks normal receiving and generation rotation.

Run the affected properties with seed 2220047:

```sh
TANSTACK_DB_ORACLE_SEED=2220047 pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/persisted-oracle.test.ts tests/persisted-peer-read-authority-oracle.test.ts tests/persisted-retired-peer-work-oracle.test.ts tests/sync-metadata-recovery-oracle.test.ts -t 'retirement-during-metadata-read|failed-read-recovery-during-reload|reset-after-reload-with-held-delete|gap-reply-during-cache-rotation|retired-peer-work|resume-baseline-cleanup|reconciliation-scope-cleanup|named-metadata-alongside-row-reload' --coverage.enabled=false
```

## Broader sweep

The seed-2220047 fixed-route sweep completed all 1,087 candidates before
the named-metadata repair. Across six owner files it found 400 reproducible
assertion kills. The other results were 331 survivors, 248 unreached
mutants, 76 crashes, and 32 timeouts. These counts reflect this particular
test selection. A crash or timeout does not establish a public failure.

The frozen unfiltered run passed all 17 owner baselines. Its mutation phase
was stopped to free resources for the fixed-route sweep and Chromium
verification. An earlier run loaded new tests after baselining older
files and reported at least 250 false kills. Its results were excluded.

The follow-up sweep checked all 444 candidates in the functions
changed by the two repairs in `0c3ba6df8`. A narrower receiving run
supplied the four final hydration-context results. The sweep found 202
assertion kills, 165 survivors, 51 unreached mutants, 14 crashes, and 12
timeouts. The added covered-row witness rejects the surviving operator
that replayed older notice metadata over the reread. The repair also
removes the pending-transaction lookup for keys outside the read's edits.
The sweep of both changed functions ran all 41 candidates and found 16
assertion kills, including the covered-row mutant.

The full Chromium OPFS witness passed against the leaner repair. Earlier
full attempts had timed out during generation rotation. The isolated
generation-rotation history passed on the baseline and on repeats with
the repairs.


The follow-up at seed 2220047 ran all 198 candidates in the five
functions changed by the retirement repair. The first fixed-route pass
recorded 112 assertion kills, 66 survivors, 13 unreached mutants, three
crashes, and four timeouts. Targeted replays on the same production code
reject dropping the reset's truncate, writing an absent held seed,
dropping a missing row from the replacement's deletes, and marking
source metadata as seed metadata. The public anchor verdicts above use
the exact original edits or the retired guard's invariant, with direct
comparisons where a fixed-route sweep omitted a relevant state.

The final focused Node suites passed 591 and 615 cases. Chromium OPFS
passed on both the parent and the retirement repair. This includes the
existing real-host generation rotation history. The cache provider
suspension and fault-injected accessors remain controlled premises.

## Targeted peer metadata in SQLite CI

On `126524fb2`, the SQLite core job failed five existing
`persistence.targeted-seed-replacement` histories. The oracle expected
absent source metadata whenever the row left the public snapshot. All five
histories also contained a named metadata set in the same notice. The
expectation predated the repair that preserves a named write through a
reread. The settled row and notification comparisons agreed.

- **Law.** D11 and D16 give an explicit peer metadata set source authority
  even for a missing row. A plain row deletion clears older metadata. A
  metadata set after that delete supplies run-only metadata. A filter exit
  changes row visibility. The explicit metadata edit still reaches the
  receiving source.
- **Reach.** The recording adapter exercises 21 cells across active demand,
  active filtering and retired demand. The original set and clear histories
  stay in the matrix. Each route adds a plain row deletion. The check reads
  the source getter from the subscriber callback and after settlement.
- **RED and GREEN.** The unchanged production reproduced all five CI
  failures with the old oracle. The oracle repair passed 29 targeted cases,
  including the neighboring partial-transition property. The native
  named-metadata receiving property passed 41 cases.
- **Mutant.** Suppressing the named metadata writes for keys outside the
  reread made all five set histories fail at the source getter after
  settlement. The clear and plain-delete controls still passed.
- **Limits.** The targeted deletion and filter-exit matrix uses a recording
  adapter. The native witness checks the related same-notice publication
  for an absent key or a retained hydration seed. The oracle repair
  changes neither production code nor the earlier mutation results.

Replay the targeted cases from the repository root:

```sh
pnpm --filter @tanstack/db-sqlite-persistence-core exec vitest run tests/persisted-oracle.test.ts -t 'persistence.targeted-seed-replacement|persistence.targeted-partial-transition' --coverage.enabled=false --maxWorkers=2
```

ORC-001–003 and ORC-005 use the decision record, the separately authored
row and metadata results, and the production subscriber and settled
getter. ORC-006 and ORC-013 use the five failures under mutation and
the plain-delete controls. ORC-010 retains the fixture's cleanup and
original comparison on failure. ORC-012 binds this record to the CI
head. ORC-014 is bounded by the receiving paths above. This edit keeps the
existing enumerated registration and adds no unit test (ORC-016).
ORC-004, ORC-007 and ORC-015 do not apply to this finite enumeration.
The edit adds no model state or model-only terms (ORC-008–009). No
shared-fault hypothesis requires a second formulation (ORC-011).

## Independent review of the green CI head

The review targeted `533f0b6c0532bf1cc6f829e73bb1a54761634daa`.
Its eight items concern authority during validation and recovery, metadata
order in the leader RPC, and retained work and state.

| Review item | Disposition and test evidence |
| --- | --- |
| 1. Validation loses seed status | Fixed. D4, D11, and D15 distinguish a cache refresh from a source write. A complete subset read or a reload after an unrelated named notice accepted the changed cached row and then refused a later DbClient seed. Both campaigns fail at the later seed on the reviewed head. Named and unknown-author source writes still prevent a seed from replacing the row. Planning validation and subset edits before opening their transaction preserves each cached row's status. Suppressing the validation status alone reproduces six intended comparator failures. |
| 2. Baseline uses the last pending transaction | The lookup can reach an unrelated held transaction after reload. Its same-key metadata guard already protects a write the held transaction contains. The public test reaches the overlap and confirms that the held source write beats a late seed. Dropping the guard on the reviewed head makes the late seed overwrite it. The core now captures the open transaction when the wrapper begins it and stages recovery metadata only while that transaction remains writable. |
| 3. Explicit metadata set survives a delete | Accepted design under D11 and D16 when the set follows the delete. The native coordinator path observes the set in the current run and its absence in durable storage and after restart. Suppressing the explicit set fails both campaigns. The source wrapper already folds away a set that precedes a delete. Item 6 demonstrates the separate route that lost that order. |
| 4. Row resolution claims authority before application | Fixed. An accessor can reload during a storage comparison. The old comparison then marked the key in the replacement run. The next bounded read overwrote the replacement run's hydration seed. Both campaigns fail at the next read and pass with the write recorded only from the current transaction. Moving the side effect back into resolution restores the four failures. |
| 5. Private state writes cross ownership boundaries | Fixed at the two reviewed sites. The Collection exposes a query for bare metadata provenance. Core owns the provenance update and the bound baseline write, including the rule that an explicit source metadata edit takes precedence. The storage replacement transaction still uses its existing internal state interface. |
| 6. Leader RPC derives metadata a second time | Fixed. Native SQLite reproduces a set before delete that the leader turned into an explicit set after delete. The live publication, settled source metadata, notice, and detailed replay all expose the stale set. The durable and restarted rows correctly remain absent. The leader now keeps inline edits in order and uses the existing publisher. The original leader path fails both comparison campaigns when reintroduced. |
| 7. Reload materializes accepted rows twice | The work observation is confirmed. A 20-row retired-demand probe visits 40 accepted entries with the old pre-read array and 21 with the new existence check. Public rows agree in both runs. The read still takes a fresh accepted-row snapshot after the storage await, because that await can admit rows. |
| 8. Bare metadata provenance outlives its seed | Fixed. Run one applies a bare seed and deletes it, then reloads. Run two does not receive a peer's notice for a new durable row. Failed-read recovery accepts the partial update but loses its metadata at the receipt. The non-bare neighbor passes. Both native and controlled campaigns reproduce the failure. A replay of the dropped notice can later hide it, so the native observer reads the actual source receipt. Core retires bare provenance when source metadata supersedes it and when a newer seed supplies metadata. A row update without a metadata write keeps it. |

A sibling of item 2 failed independently. A source receipt correctly rejected
with `AbortError` after a reentrant reload, but its retired partial update
still marked the row as source-written in the new run. A new seed initially
published and then disappeared at the next bounded read. The wrapper now
records a source write only for its original sync run. This leaves the
normal acceptance and aborted-receipt paths under the same comparison.

**Reach and receiving cuts.** The controlled validation properties use
fixed and random campaigns for complete subset reads, retired demand
with unrelated, named, and unnamed peer notices, and reload during a
comparison. The row is read immediately after validation and after the
late hydration chunk. The recovery property compares the old source
receipt and new source reads through the bounded reread. The native
ordered-peer property constructs five cells in both campaigns. It observes
the real coordinator notice, detailed SQLite replay, subscriber callback,
settled receiver, direct durable reads, and a fresh sync run. The native
baseline property uses two real coordinators and withholds the notice until
the source receipt identifies what the failed-read recovery supplied.

**Limits.** The reentrant value and key callbacks use controlled storage.
The native receiver runs in one process. Chromium OPFS covers real browser
reload and source handoff through its existing witnesses. The run-order
probe for accepted rows measures visits in the retired-demand case.
It supplies no general latency or table-scan bound.

## Targeted review of `cb7a23a23`

The review confirmed three violations of the existing guarantees and two
ways an oracle could pass while those guarantees failed. The sixth finding
identified an untested crossing that the reviewed implementation handles.

**Law.** A named peer write takes precedence over a later hydration seed,
even if the write leaves the value equal (D4, D11, D15 and D18). A named
metadata set can also have meaning for the current run when SQLite has no
row to store it on (D16). A newer durable write or delete takes precedence.
Cleanup and reload retire a sync run and its cache claim. A buffered source
transaction's public row and applied receipt wait for handoff. An ordinary
baseline resume fulfills its provider promise. These checks follow the
[metadata decisions](2026-10-22-sync-metadata-session.md), the glossary's
sync-run and claim boundaries, and `SyncConfig.commit`.

**Reach and experiment.** The native keys-only campaign constructs 22
states. It crosses active and retired demand with the successful keys-only,
detailed, and rejected pulls. It tests a later write and delete on either
side of a keys-only reply. The detailed and rejected controls observe the
earlier missed row in a subscriber before the later metadata-only notice
takes effect. The keys-only path can publish a single recovered snapshot.
The named metadata campaign constructs 28 states. It crosses set and clear
with direct delivery, rereads, and equality to earlier seed metadata. The
retired-work campaign constructs 17 states for managed and unmanaged
claims and cleanup, reload, or continuation of the same run. It also
retires a run during claim renewal and during the durable position read.
The buffered source campaign crosses a silent durable peer set or clear
with source apply or abandonment. Every constructed state in these four
properties reaches five generated histories in each fixed and random
campaign.

| Finding | Disposition | RED and hostile check |
| --- | --- | --- |
| A1. Keys-only gap replay discards the triggering notice | Fixed. A same-position read keeps the delivered names while using durable values for rows it covers. The receiver preserves a newer durable row or deletion. | The reviewed production fails 10 of 65 tests in the original matrix at settlement or after a late seed. It also fails all four later controls for a real peer set over local rowless metadata. Dropping either the recovered names or the metadata payload reproduces the corresponding failure. |
| A2. A retired pull can renew the replacement claim | Fixed. The reply checks its lifetime before touching the claim. It checks again after renewal and after the newer durable position read. The ordinary live-run control can still await its own provider. | Removing the first check reproduces the public acceptance failures. Removing either later check also delays fresh acceptance in its distinct schedule. A detached renewal calibration passes when fresh source work proceeds while the obsolete provider is held. |
| A3. A covered equal metadata value loses named authority | Fixed. A reread records authorship of a named set or clear even when its durable value already agrees. | All four constructed set and clear cases under active and retired demand fail in both campaigns. The two generated units fail too. Restoring the unconditional equality exit reproduces all 10 failures. |
| A4. A final-only comparison can miss early publication and receipt fulfillment | Fixed in the oracle. The native buffered history observes the public base, subscribers, and applied receipt while the read holds the source edit. | The earlier comparison accepted separate corruptions that published a row or fulfilled the receipt while held. The new comparisons reject both. |
| A5. Ordinary baseline resume can falsely reject after publishing | Fixed in the oracle. It now judges the provider promise separately from the public baseline and allows cancellation on retirement. | A forced ordinary `AbortError` leaves the row checks green. The tightened receipt comparison rejects it in four fixed and random units. |
| A6. The grammar misses a durable same-key peer edit before failed-read handoff | Fixed in the oracle. All four combinations pass on the reviewed implementation. It checks durable metadata and the full row at the actual source receipt and in every subscriber callback. | Removing the recovered baseline write fails at the receipt. Removing the failed-read event or changing the first subscriber's metadata also fails. |

**Sibling found by A1.** The first repair could restore a metadata set
after a durable row deletion. The later peer delete commits after the
keys-only reply returns and before the recovery snapshot starts. The
reply still has the trigger's position. The newer SQLite read has no row
or metadata. Both demand modes exposed the old metadata in the receiving
source. The repair guards the durable cut as well as the reply. An
off-by-one in the read-position guard reproduces the four constructed
failures.

**Source echo found by SQLite CI.** The keys-only repair initially gave
peer authority to a local source transaction that the leader had forwarded
back to its source. The source had committed a delete and a metadata set
for the same key. The later local update recreated the row without naming
metadata. An unrelated peer notice then cleared that live-only metadata
when it reread SQLite. The existing missing-row campaign reproduced the
loss at seed 2220037. Source transaction IDs now let the originating
Collection recognize its forwarded commit while still recovering the gap.
Removing the echo check reproduces the local metadata loss. Clearing the
identity at cleanup lets an earlier forwarded notice restore retired
metadata. The real peer control replaces the local value for the same key.
It sends two distinct accepted source commits and checks their IDs at the
provider boundary. Sharing an origin across Collections or reusing an ID
within one origin fails the control.

**Named read controls.** The covered-reread property now crosses a legacy
notice and a row deletion with an older local metadata writer. An older
delete can trigger a reread by also changing a different row. The newer
durable value wins in both routes. Removing the record of either kind of
peer write fails six comparisons under active and retired demand.
The replacement-epoch property also checks run-only metadata from a detailed
replay. Bypassing the guard that admits a delta can restore that metadata.
Bypassing the later watermark guard can hide the next commit. Each mutant
fails four comparisons.

**GREEN.** The combined focused run passed 304 tests. The native
buffered recovery property passed 24 tests on the reviewed commit and after
the repair. Its neighboring native session and calibration suites passed
152 tests combined. The full SQLite core CI group passed, including 5,865
tests in the main package job and each separate campaign job. The existing
Chromium OPFS witnesses passed 26 cases on both the parent and the repair.
The registered Chromium claim test passed the four selected units. The
focused reproduction uses this command.

```sh
TANSTACK_DB_ORACLE_SEED=2220047 pnpm --filter @tanstack/db-sqlite-persistence-core exec \
  vitest run --coverage.enabled=false --maxWorkers=2 \
  tests/sync-metadata-recovery-oracle.test.ts tests/sync-metadata-buffered-recovery-oracle.test.ts \
  tests/persisted-retired-peer-work-oracle.test.ts tests/persisted-peer-read-authority-oracle.test.ts \
  tests/sync-metadata-missing-row-oracle.test.ts \
  -t 'named-gap-trigger|sqlite-notice-across-restart|sqlite-named-metadata-alongside-row-reload|covered-metadata-from-newer-read|retired-replay-cannot-hold-fresh-source-commit|resume-baseline-cleanup|sqlite-buffered-source-after-silent-peer|sqlite-missing-row-metadata'
```

**Inference and limits.** The tests judge public source reads, subscriber
callbacks, durable SQLite values, and applied receipts. They permit different
callback grouping when the keys-only response supplies no transaction
boundaries. The real SQLite driver exercises the native coordinator in one
process. The claim-delay schedule uses controlled storage. The Chromium OPFS
receiving witnesses retain their browser scheduling checks. The new tests
cover a delivered trigger and a dropped predecessor, including observed
newer durable writes. They have no way to recover rowless metadata from
an entirely missing notice when the provider supplies only changed keys.

**Anchored mutation scan.** The fixed-route scan at seed 2220047 judged all
105 candidates on changed lines before the final lint cleanup. It recorded
59 assertion kills, 16 crashes, 7 unreached candidates, and 23 survivors.
Direct replays of the surviving
identity, retired replay, equality, and row-deletion variants add evidence
the fixed selection missed. The automated report includes open candidates
such as the fallback snapshot with a provider that omits stream position
and the next notice after an earlier recovery advances the stream. The
targeted public comparisons resolve the six reviewed findings. The complete
changed-function mutation closure remains open.

## Public guarantees in the 46 remaining results

The original fixed-route report used the source before the lint cleanup in
`9825f26eb`. The numbers below identify anchors in that report. Focused
replays include earlier direct kills the fixed selection missed. Each of the
41 operator changes in the table can alter a public observation.

| Anchors | Public observation that fails |
| --- | --- |
| M2593, M2595, M2596, M3064–M3067 | A source commit loses its applied receipt or exact identity. A distinct peer is treated as the source itself, or an old echo gains peer authority. |
| M3002, M3059, M3073, M3074, M3091, M3092 | A gap drops named metadata, loses a named row to hydration, or delays a contiguous notice. An extra hydration cycle breaks reservation ordering. The two return variants lose the live notice after a coordinator certifies an older replay prefix. |
| M3055, M3057, M3061, M3062, M3185, M3206, M3324 | A legal pull failure, full reload, keys-only response, or legacy notice leaves a stale public row or rejects a fresh source receipt. |
| M3082, M3083, M3085 | Detailed replay loses a row update, row deletion, or collection metadata write. |
| M3077, M3087–M3089, M3427–M3430 | A retired replay publishes metadata, corrupts the next run's watermark, or delays its source. An active read failure is swallowed, or a retired read failure reaches the new run. |
| M1846, M1847, M3176, M3180 | A source write gains or loses metadata authority incorrectly. A named deletion fails to displace a seed. |
| M3411, M3413–M3416, M3418 | A supported provider crashes or returns stale source metadata when the durable cut requires a valid storage target, the optional resume fallback, or the later position of a filtered read. |

Five changes preserve the public results in the audited routes. M3080
omits an internal discriminator that downstream code reads by truthiness.
M3412 removes the duplicate claim in the options. The managed target still
supplies the required claim. M3417 uses the supported snapshot capability
for the position. M3419 and M3420 can materialize extra rows that the
position fallback discards. The latter three have a provider-work cost.
The [follow-up](#five-outstanding-anchors) removes the two redundant
expressions and adds a provider-work comparison for the three read variants.

**Law.** D11 and D16 preserve a named metadata write across an unrelated
write. A later set, clear, or delete of the same key takes precedence.
Metadata written while its row was absent remains live after a
metadata-free creation or an unrelated reread. The source's receipt and
the reconstructed public snapshot must agree.

**Reach and RED.** The native campaign constructs 44 states, including a
later write before the pull replies or after the reply and before the
SQLite read. The original head loses both the earlier unrelated-key
value and the later same-key set in the fixed and random campaigns. The
first suffix-based repair still loses a live set when active demand
covers a newly created row with no durable metadata. The first live-set
repair loses it on the next unrelated reread. Each control also reads
SQLite to establish which values were ever durable.

**GREEN and mutants.** The repair recovers the latest named edit for
each affected key through the read position when the adapter supplies
complete replay. It retains that set in the live run where the durable
row stores no metadata. The fallback for an incomplete suffix stays
conservative. Removing the suffix read, applying an edit beyond the
observed read, accepting a short replay, suppressing the live set, or
removing its retained authority fails a public comparison. The
controlled lifetime oracle holds the extra replay across cleanup and
reload and rejects a stale callback that renews the replacement claim.

**Limits.** The earlier-prefix case injects a genuine, certified SQLite
reply into a controlled coordinator call. The default browser coordinator
normally replies from the current durable stream. The native SQLite
cases use one process. The controlled provider cases vary the two
capabilities, active or retired demand, cache claims, and the replay
cut. A keys-only or pruned suffix can leave the exact rowless value
unknown.

## Five outstanding anchors

| Earlier anchor | Follow-up |
| --- | --- |
| M3080 | Detailed replay sends the delta directly to the targeted handler. Only a live notice needs the wire discriminator. |
| M3412 | Position and suffix replay use the explicit storage target, which already carries the managed claim. |
| M3417 | The provider-work comparison rejects a resume snapshot when the provider offers a stream-position read. |
| M3419, M3420 | The same comparison rejects a fallback that materializes rows to obtain the position. |

**Law and reach.** The reload work contract excludes avoidable work ahead of
reads. The controlled receiver observes provider requests during a keys-only
gap as well as source metadata, rows, status, and the next applied receipt.
The grammar constructs 28 states spanning the two provider capabilities,
active filters or retired demand, managed or unmanaged storage, a later
delete, and replay coverage. The same read-work comparison runs in the
fixed and random campaigns.

**RED and GREEN.** With the new comparison, the parent passed all 89
provider-position tests. Bypassing the stream-position read failed 26
comparisons. Omitting or reversing the option to omit rows each failed 18.
The refactor removes the other two mutation sites from production.

**Neighboring paths.** Named and full notices during scoped recovery refresh
the retained demand and release the refresh's lease. They do not publish
the notice's metadata or open a storage scope. Both constructed states
reach the comparison five times in each campaign. Skipping either
quarantine check or dropping the targeted refresh fails four comparisons
per mutant. A notice handled this way supplies no new row authority, so
the full-notice path no longer sets the unnamed-write flag.

A contiguous targeted read now crosses a reservation opened while storage
admits the read. The receiver shows the cached row while the reservation
is open and the peer's row after the source commits. The existing
reservation matrix rejects restarting the hydration cycle inside detailed
replay in eight comparisons. Native SQLite also rejects dropping the
later replay read in four comparisons where it loses a named value after
an unrelated durable write.

**Focused sweep.** At seed 2220047, `oracle-gaps` rejected all 31
candidates on the altered lines and the adjacent position, replay, and
dispatch branches. The selected routes include the timed reservation
cases and the native SQLite later-write history. The four affected SQLite
suites passed 970 tests, and the Chromium OPFS reload, hydration, and
leader-close witnesses passed 31 tests.

**Wider sweep.** The same seed evaluated all 337 candidates in the four
edited production functions. The first selection yielded 197 assertion
kills, 117 survivors, 17 unreached candidates, and six timeouts. The
follow-up distinguishes an early gap request while a reservation is open
from a legal request after it settles. It also checks the public row and
metadata outside the active filter after the reload. A durable delete
removes that row. If it moves into the filter between the two reads, the
active read supplies its later row.

The second 337-candidate sweep kept every earlier assertion kill and
added 21. It reported 218 assertion kills, 96 survivors, 16 unreached
candidates, two crashes, and five timeouts. A subsequent targeted
comparison distinguishes no replay capability from a failed replay
request, preserves the live notice after an earlier certified prefix,
and checks that a contiguous notice needs no second replay. The
held-reply history also rejects publication from an expired claim.
It observes the source getter before a later source commit can renew
or replace that claim.

The final focused scan rejected all 56 selected candidates, including
seven that remained open in the second function-wide sweep. The
combined reports leave 112 candidates unresolved. The four affected
SQLite suites passed 1,001 tests. Both Chromium OPFS cache-claim
witnesses passed in addition to the 31 earlier Chromium tests.

**Limits.** The controlled fixture judges provider requests. The real
Chromium OPFS witnesses exercise the receiving path and its scheduling.
The check makes no claim about elapsed time or work inside third-party
providers.

## Follow-up after the first push

- Reconciliation with equal durable rows preserves live rowless metadata and
  emits no row batch. A separate cleanup history holds collection metadata
  or the first of two subset reads. Once the old callback returns, it starts
  no further reads, and the replacement run loads its own row.
- Filtered validation reads a full snapshot only when a previously accepted
  row needs validation outside the active filter. An active filter covering
  every accepted row needs only its subset rows and a stream position.
- Replay of a complete deletion clears the triggering key's metadata even
  if the row was never present and a previous notice already supplied
  metadata. The native later-write histories independently reject ignoring
  newer sets and clears or dropping replay-confirmed metadata on an insert.
- A targeted notice with no order for a delete and a creation uses the
  durable row. An equal payload for a cached row also reads the durable row
  when a later write has changed it.
- A repeated notice after failed replay and storage fallback starts no new
  pull. The checkpoint counts coordinator requests and failure diagnostics.

At seed 2220047, a 74-candidate run kept all 56 previous focused kills and
rejected another 14. Four candidates in that selection remain open.
The five targeted notice routing mutants failed in a separate run with
the new notice histories, and a final run also rejected dropping the
fallback watermark. The combined reports close 20 of the 112 earlier
results and leave 92 unresolved. All 1,045 tests in the four affected
SQLite suites passed.

### Paginated peer notices

Each fixed and random campaign constructs six states. It crosses limit,
offset, and cursor demands with a row deletion or a metadata-only notice.
Deleting the first durable row refills a limited page and moves the offset
boundary. The cursor case also checks the provider request. Metadata-only
notices preserve the page and publish their named metadata without a page
read.

The focused run at seed 2220047 rejected seven more open variants at the
row, metadata, or provider-read comparison. A subsequent seed for the
unchanged sibling in the offset or cursor page must still replace that
cached row. Treating its reread as a reset instead makes the row refuse
the seed. The rerun rejects M3206 at that comparison and retains the
seven earlier kills. The combined reports leave 84 unresolved candidates.

### Explicit reload arguments

All three reload call sites already supply the four Boolean arguments.
Remove the unused defaults and require those arguments in the private
signature. The instrumented function now has 193 candidates instead of
197. The four former default operators, M3329 through M3332, are gone.

The seed-2220047 rerun retained all 84 focused kills by stable key.
The 1,068 SQLite tests passed. The 12 registered Chromium OPFS peer
tests passed before and after the change. Both Chromium cache-claim
witnesses also passed after the change. The combined record leaves 80
candidates unresolved.

### Paginated demand reacquisition

For a page that can load locally, the oracle observes the return from a
second acquisition and counts the provider's reads. A retained page
settles synchronously without reading storage again. Retiring the only
acquisition while its peer reload is held requires the next acquisition
to reread the page. Sources that own remote demand still run through the
original page checks.

Each fixed and random campaign constructs 15 states, with five histories
per state. The seed-2220047 mutation run rejected 23 of its 34 candidates
and retained all eight earlier page kills by stable key. Omitting the
mark for a retained demand (M3520) forces an extra read. Marking a demand
that retired (M3515) falsely settles its next acquisition synchronously.
This closes 15 more of the open anchors and leaves 65 unresolved.

The separate Chromium reload-class Playwright witness timed out waiting
for the page's result in two runs, including an isolated retry. Those
runs produced no law verdict. The registered Chromium peer tests and
the cache-claim witnesses passed as recorded above.

### Demand after a gap without replay

A controlled coordinator drops replay support and delivers a notice after
a sequence gap. The receiver must preserve any active demand when its
owner changes. The new owner supplies a later durable row only when it
receives that demand. The model checks both the public row and the
coordinator's received demand. A locally retained or retired demand owes
no remote acquisition in this fixture.

The fixed and random campaigns reached five histories in each of the
three constructed states. All 14 tests passed. At seed 2220047 the oracle
rejected M3107, M3108, and M3110. Each suppresses reacquisition and leaves
the receiver at the earlier row. The combined audit leaves 62 open anchors.

The focused native SQLite restart-echo cell at seed 2220047 also rejected
M3074 through M3077 at the source metadata comparison. An echoed notice
covered by a keys-only gap reply cannot restore rowless metadata from a
prior run. This cell already existed and was absent from the earlier
narrow selection. The combined audit leaves 58 open anchors.

### Targeted notices for held and unseen rows

The fixed and random campaigns each reach five histories in four states.
A differing hint for an accepted row behind a core hold reads the durable
row. An equal hint keeps the accepted row and starts no read. Active
demand receives the complete durable row when an unseen key arrives as a
sparse hint. An unseen key after retirement causes no read or publication.

All 17 tests passed. At seed 2220047 the focused check rejected seven of
nine variants at the public row or provider-read comparison. The combined
record leaves 51 anchors open.

### Reloads across cache-claim expiry and rotation

An expired peer read has lost authority over the Collection. Returned
rows cannot publish. A read error after expiry triggers claim recovery.
An equivalent error from a live managed or unmanaged read crashes the
Collection. A rotation started while renewal is held also withdraws the
read's authority. The subscriber comparison rejects even a temporary
publication of the retired row. The replacement source admits a new
commit.

Both campaigns reached five histories in each of five constructed
states. All 20 tests passed. At seed 2220047 the oracle rejected 11
of 13 variants, including M3474 through the rotation-during-renewal
case. The combined audit leaves 40 anchors open.

### Source receipts after a held peer read

The broader fixed-seed rerun checked 65 anchors with 546 baseline tests.
Eight variants failed law comparisons already covered in the focused
runs above. One variant timed out when it skipped the buffered source
drain. The timeout supplied a lead.

The paginated oracle now commits an unrelated source insert while a peer
read is held. A source receipt must fulfill and publish its row after
that read finishes. The driver checks the receipt before any later
notice or load can unblock it. The fixed and random campaigns each
reached the three new states five times. The focused sweep rejected M3509
because the source receipt stayed pending. It retained all 23 prior page
kills. The combined record leaves 39 open anchors.

### One decision for changed rows

An active on-demand request already reads the durable result for every
changed row. A row in the public base triggered the earlier first scan.
The later scan triggered the same read for an unseen row. The combined
condition handles the active demand without either scan. Eager receivers
still apply an unseen complete insert without another read. Receivers
also check for a different accepted row behind a hold.

A read can check its claim once through renewal and again at publication.
Renewal already skips a claim when scoped recovery is pending. The
publication guard remains necessary when recovery starts during renewal.

The instrumented notice and reload methods each have three fewer
candidates. The refactor eliminates four previously open anchors,
including both from the redundant recovery check. At seed 2220047
all 16 new or rewritten mutants and all 34 retained mutants in the
focused selection failed law comparisons. All 3,022 SQLite tests and
12 registered Chromium OPFS tests passed. The combined record leaves 35
open anchors.

### Bounded validation and scope admission

At `5676ad7df`, the position oracle adds filtered limit, offset, and
cursor reads with a previously accepted out-of-filter row. It also adds
an unconfirmed seed outside an unbounded filter. Each history checks
that the provider skips a full validation read. The suffix comparison
also checks that a later set for a rowless key outside the delivered
notice stays private.

The scoped notice oracle now starts recovery while the notice waits to
enter SQLite's scope. It observes the notice before recovery can
reacquire demand. The receiver refreshes the existing demand without
reading the retired cache.

Each new declared state reached five constructed histories in each
campaign. The seed-2220047 run rejected all nine selected variants at
the provider request or source metadata comparison. The mutation
inventory is unchanged. The combined audit leaves 26 open anchors.

### A second notice during a read

While a page reread is held, the next notice deletes the first row of
the replacement page. Hold the next notice at storage admission. A new
acquisition must wait for that notice and see the newer page. The
fixed and random campaigns construct this history for limit, offset,
and cursor demands.

The validation oracle also checks the provider's required index context
against two indexes declared on the Collection. The unrelated delete
history checks earlier delivered metadata for a rowless key outside the
read and the delivered notice.

At `f11ab6619`, the seed-2220047 run rejected M3366, M3504, and
M3506 at acquisition, M3370 and M3371 at the provider's read context,
and M3435 at the unrelated metadata comparison. All 449 tests in the
four affected authority suites passed. Twenty anchors remain open.

### Overlapping baseline reads

An unscheduled reader can begin a baseline before an older peer read
returns. An older callback cannot unblock a source commit while the
current baseline is still reading. The new histories hold the current
baseline both during initial startup and across a reload. A commit
during the baseline waits for its read, and a later commit completes
without another notice.

Both campaigns reach five constructed histories per overlap. At
`059e10b26`, the focused run at seed 2220047 rejected M3492, M3494,
M3497, and M3499 at the receipt comparison. Eleven focused tests
passed. Sixteen anchors remain open on this inventory.

### Validation asks the managed provider for rows

The position oracle lets its managed provider return metadata alone when a
resume read omits the row request. An active filter still owes validation of
an accepted outside row, including that row's metadata. The fixed and random
campaigns reach the managed filtered validation with five constructed
histories each. All 149 position checks passed at seed 2220047. Dropping the
explicit row request (M3372) failed the receiver comparison because the
outside row disappeared. Fifteen anchors remain open on this inventory.

### An eager reset overtakes startup metadata

An unscheduled provider can return a pre-reset startup snapshot after the
receiver has already applied the new epoch. D15, D19, and D20 bind the
startup source to the current persisted rows and metadata. Startup now
discards a snapshot across a reset and retries through its existing
admission path.

The startup oracle places the reset both during and after the first
metadata read. Each campaign reaches each cut with five constructed
histories. It compares the baseline rows, the source's cursor and source
progress evidence when the source enters, and the live cursor after the
reset. It records rejected startup and repeated reads of stable storage.
The pre-fix `76b605354` fails four comparisons at the overlapping cut.
After the fix, 22 focused tests and 2,517 tests in the affected SQLite
suites passed. The fixed-seed Chromium OPFS FIFO receiver passed six tests
both before and after the fix. The broader Playwright startup witness
passed its first profile on the parent and reached its 600-second deadline
while repeating the composition in that profile.

At seed 2220047 the oracle rejects dropping the reset fence, accepting a
stale read, and both variants that skip restoring the eager baseline
(M3341 and M3344 on the earlier inventory). The separate function-wide
audit judges 53 startup metadata candidates. The main run rejected 27;
the initial-baseline comparison then rejected one more. Twenty-five
anchors in the startup function remain open. Thirteen anchors remain
open from the original inventory.

### Metadata-only startup observes the durable stream position

An on-demand source starts after its metadata read with no active row
demand. A delayed earlier-term notice names a rowless value that a
later durable delete cleared. The receiver leaves the metadata absent.
The neighboring history delivers the next current notice and checks
that its named value appears. The fixed and random campaigns construct
five histories per cut.

At seed 2220047 the two focused startup properties passed 22 tests.
Dropping the startup stream observation (M1196) failed the comparison
on the delayed value. Twenty-four anchors in that function remain open.

### Remove duplicate checks from peer reload

Gap recovery already enters through a current-lifecycle check. It also
checks the lifecycle after the replay and its claim renewal. The fallback
now uses those checks and sends active acquisitions through the remote
ensure function that owns source admission.

A validation read uses its claim-bound storage target. The managed
provider checks that target and accepts the same required row and index
request without a second copy of the claim. Active demand merges rows
outside its predicate only when the validation read ran. Retired demand
applies validation to accepted rows through its separate path.

These changes account for six original open anchors. At seed 2220047
the remaining request and merge variants fail at the provider or
receiver comparisons. The registered Chromium oracle passed its 30
reload histories before and after the change. The retained Playwright
reload and cache-claim witnesses passed three checks. The SQLite
affected suites passed 2,551 tests during this refactor. Seven original
anchors remain open.

### A reset callback starts scoped recovery

An eager reset can publish its truncate before it reads new rows. When
that publication starts scoped recovery, the reset leaves the read
to recovery. The source must be able to commit its authoritative rebuild
after recovery settles. A context left over from an earlier peer reload
would strand that receipt.

The fixed and random campaigns construct the callback and after-read cuts
five times each. All 11 checks passed. At seed 2220047 the new property
rejected M3488, which skips retiring the previous read context, and M3483
and M3486, which can strand the next reset. The comparison observes the
source receipt and row. Six anchors remain from the original inventory.

### A complete delete notice at capacity

The sender's targeted envelope can name 128 deletes. Those names supply
all the row evidence for a contiguous delete-only notice. A receiver
applies the deletes while an unrelated provider read would block. The
full-reload control waits for its provider read.

Both campaigns construct the 127-key, 128-key, and full-reload cuts five
times each. The oracle rejects treating a 128-key targeted notice as a
full reload (M3211 in the earlier inventory, M3204 in the current one).
The targeted and reset-recovery suites passed 45 checks at seed 2220047.
Five anchors remain open from the original inventory.

### A managed startup read outlives its claim

A managed provider can return a cursor after its read's claim expires.
The Collection must use the replacement cache before entering the source.
The provider must also receive no index request under the expired claim.
That boundary matters even if later recovery would give the source the
right cursor.

The fixed and random campaigns construct the live and expired cuts five
times each. At seed 2220047 all three startup properties passed 33 tests.
The claim property rejected five variants of the startup renewal check,
including skipping renewal and treating a failed renewal as admission.
The startup inventory now has 19 open anchors.

### One admission check around startup metadata

Startup now uses one admission test at the provider read and at claim
renewal. The test binds the read to its sync run, cache claim, storage
ID, and reset epoch. The storage target carries the claim. Core accepts
the metadata-only commit synchronously, so startup can enter the source
while publication is held.

The lifetime property holds a metadata read across cleanup and starts
the replacement run before it releases the old read. Both campaigns
construct that cut and the current-read control five times each. The
comparison rejects stale cursors at source entry and after readiness.

The earlier startup implementation had 53 generated mutants. The
refactor leaves 26. The seed-2220047 run `fbb4b8a15eb2` rejected all 26
at the startup model's comparisons. There are no open startup anchors.

The peer functions have 315 candidates at this checkpoint. The matched
run `a411cef4a026` rejected 295. The companion `da990ec8f305` reran the
15 previously rejected variants through the targeted, restart, and
native replay comparisons and rejected all 15. Five peer variants are
still open.

### Replay carries an explicit metadata deletion

SQLite replay and the receiving resolver use the same constructor for a
metadata delete. The constructor serves an inline metadata clear on a
retained row and a later row deletion that supersedes a named write.
The native test reads the precise delete operation from replay while the
row stays present. The transport model reads each typed key's last
applicable command and compares the returned operations.

At seed 2220047 the native comparison rejected dropping the delete tag
or key before the refactor. The transport model constructs six shapes
in both campaigns, including numeric and string keys with the same
spelling and explicit writes that override inline writes. All 46
transport and native receiving checks passed. Sweep `0c71a9d1e984`
rejected all 33 candidates in the transport functions and the resolver
call. Four peer anchors remain open from the original inventory.

### Preserve startup acceptance before cache rotation

The initial admission refactor dropped the startup metadata acceptance
wait. The real Chromium generation-rotation history hit its deadline
twice. Restoring the wait completed the same history in 4.5 seconds.
Startup uses the accepted receipt before the source can rotate the
managed cache. The inline acceptance call keeps its row-visibility
contract.

The final startup sweep `003a65d75569` rejected all 27 candidates.

### A hydration chunk during a peer replacement

A peer replacement can name whole rows the source already owns. A
DbClient chunk for an unrelated key can commit between two writes in
that replacement. The chunk must leave the pending whole-row writes
intact. An ordinary partial write still merges, and an open source
insert still rejects if a nested source write claims its key with a
different row. The sync metadata decisions on row intent and seed
authority, and the Collection contract on duplicate source inserts,
govern these cases.

The SQLite property constructs the during-replacement and after-replacement
cuts five times each in each campaign. On the parent production code,
both campaigns produced a crashed Collection where the model expected
ready status and two updated rows. Four checks failed. The direct
Collection model constructs whole-row updates, partial updates, and
source inserts five times each in each campaign. It compares the
receipt, row, and hydration seed after the open transaction settles.

The repair retains the original intent through core's projection rebuild.
All 1,092 tests in five SQLite suites and 249 tests in three Collection
suites passed. The 30 registered real Chromium reload cases passed.
The seed-2220047 sweep c0d67efd2f62 rejected all seven
variants in the whole-row merge decision. Run 1c99b7bbd26e rejected
an authored mutant that restored the old insert classification. The
surrounding sync write callback has a separate mutation inventory.

### One acceptance step for peer reads

Active replacement and retired-demand validation reach one acceptance
step. An unchanged active read still skips publication. A retired read
still uses only complete validation to prove row absence. This removes
the separate active replacement receipt path from the original inventory.

The seed-2220047 sweep 4c5139efcfc5 rejected all 16 variants around the
shared step. The three targeted SQLite suites passed 1,035 tests. All
30 registered Chromium OPFS reload cases passed. Three original peer
anchors remain open. They cover two detached-Collection accesses and the
lifetime fence before the post-read queue drains.

### A reentrant source commit still reaches storage

An upstream source can submit a write from a key callback while SQLite
applies a peer replacement. The source receipt owes durable storage
under the same contract as a later commit. Under the old classification,
the reentrant source receipt resolved and the row became visible while
durable storage had no row.

Both campaigns construct the during-replacement and after-replacement
cuts five times each. The parent code failed both generated campaigns
and the fixed replay, for five failures. Removing the internal flag
from upstream transactions passes all 26 checks for source and hydration
reentry. The seed-2220047 authored mutant run 46769da9683c recreates the
missing durable write by skipping persistence for a read-bound source
commit. The new comparison rejects it at the provider's settled row.

### Source write admission in Collection core

The Collection oracle crosses retired controls, invalidated transactions,
invalid keys, conflicting inserts, equal inserts, an explicit metadata
set followed by an unnamed update, and row reuse in development and
production. Both campaigns construct each cut five times. Its public
observations include key extraction, write errors, sync receipts, row
metadata during the transaction, and committed rows.

The admission run f89d8f0a2312 rejected 11 of the 14 variants left by the
companion composition sweep. One development-mode check suffices at the write callback. The five changed variants all failed the oracle in run
795a4a6cf3d4. Across the matched inventories the checks reject 35 of the
36 current write variants through the Collection runner.

The remaining variant loses seed authority in the pending projection.
The SQLite receiving property accepts a stored seed in the first peer
replacement. A second peer read starts before the source re-inserts
the same row. Both campaigns construct visible and held first reads
five times each. The exact core mutant leaves the seed metadata visible
to the source and in the provider on the held path. It fails four
checks, including the constructed and generated histories in both
campaigns. The two reentry properties and the held-seed property pass
all 37 checks on production. Together these observations reject all
36 current Collection write variants.

### Subscription delivery and the retired reload tail

A notice belongs to the sync run that subscribed. A transport can retain
an in-flight delivery across cleanup and reattachment. Processing a
synchronous delivery also waits until the subscription succeeds. An
unsuccessful setup never starts provider replay.

The old receiver started replay after cleanup, after reattachment, and
during failed subscription setup. Its generated comparison failed
eight checks. Both campaigns now construct all five delivery cuts five
times each. The active delivery and successful setup controls still
start replay. The replacement subscription keeps receiving notices.
Capturing the admitted Collection removes the two optional accesses
from the targeted receiver.

A retired local-only reload can also warm a fresh acquisition that
reuses its exact request object. The original lifetime mutant made it
settle synchronously before its new storage scope opened. The oracle
gates that scope, compares the acquisition's return value, then checks
the settled row. Both campaigns construct reload from the key callback
and after peer publication five times each.

The two receiving suites pass all 184 checks. The main seed-2220047
sweep 304b0f84210c rejected 17 of 19 variants. The complementary
4c7c57b14a43 run rejected both remaining targeted row variants and
confirmed the retired reload fence. All 112 anchors in the original
inventory are closed. The separate upstream source audit stays open.

### List depends on the metadata it returns

A source transaction can overwrite a queued collection metadata value
before it reads the list. That read must depend on the open write.
Aborting the queued writer still rejects a transaction that read its
value or its deletion. A passive or excluded-prefix read creates no
dependency.

Both campaigns construct these cuts five times each. The old list
marked the hidden queued write. The generated oracle failed six checks
for a set or delete in the open transaction. The get and passive-read
controls passed. The fixed implementation passes 31 tests, including
the neighboring ordinary abort and supersession cases. The
seed-2220047 sweep c1b5b4a8d6a6 rejected all 24 variants of the list and
dependency check.

### Isolate Chromium receiving histories

The full reload suite timed out at generation rotation when histories
shared a Chromium context. Fresh standalone Chromium runs reproduced
the law at both published revisions 7c1b62c89 and 4073e50f1 in under four
seconds. The receiving runner now closes each context before starting
the next history. It preserves the real worker, OPFS database, and
shared comparison. All 30 Vitest reload checks passed in isolated
contexts, including the generation-rotation and determinism checks.

The Playwright witness registers every original fixed history as its own
test with the same page driver. All 29 Playwright histories passed.
Chromium source receiving properties
also retain context cleanup errors in their public comparisons. The
refused-renewal history runs against the recording provider, native SQLite,
and Chromium Worker OPFS. The driver has the provider refuse renewal while
the wrapper's local clock still sees a live claim. It checks the rejected
receipt and the next durable write in the replacement generation.

### Separate source receipts from replacement startup errors

The sync run lifetime assigns each receipt to its own run. The new
history reloads a Collection while an ordinary source write is waiting
for claim renewal. The replacement's cache claim fails before it enters
the apply queue. The same comparison checks the caller of reload and the
retired source receipt.

Each campaign constructs the failed replacement at two cuts, five
times per cut on each host. Before the repair, eight generated checks
across the recording and native SQLite providers returned the replacement
error for the retired receipt. The successful reload control still
rejects the old receipt and admits a fresh durable write. Checking the
lifetime before the current run's terminal state preserves both results.
The source admission tests pass on both Node providers. Chromium OPFS
passes all eight focused failed-replacement checks.

The same audit checks source declarations at durability and the subset
load's settlement after a buffered abort. Seed 2220047 run e39266d470e4
rejected all five selected variants. They drop the reservation capability,
the hydration sequence, the expected resume generation, the predecessor
cursor, or the abort signal. The held-seed native oracle also rejected
both variants that claim source authority after a canceled handoff.

The retirement and first durability failure cases rejected both omitted
run checks. The tests also rejected failing to settle an expired source
receipt (a2d35c2a687b) and making the queued receipt wait for renewal of
an expired claim (6587514f55ef). The latter holds the provider's renewal
until the driver has observed which operation the source waits for.

### Close the source-write inventory

All 60 variants in the updated source-admission and transaction-field
inventory were rejected at seed 2220047. The first 35-variant pass
430a9200f0fd rejected 21. Focused runs then distinguished all 14 remaining
variants. The snapshot route rejected missing snapshot flags and begin
options (6d5e775a2e34) and a missing buffered truncate (22662670b6e4).
Other runs rejected missing collection metadata state (0d7fd1dce345),
run identity (87d3d5c2ade4), and buffered operation and metadata fields
(1f66729dd688). The FIFO run e39266d470e4 covered the hydration sequence.

The subset handoff property now buffers a partial update with and without
a DbClient seed. With a seed, the model expects the source's title and the
seed's untouched field in the public row and in storage. Without a seed
only the source's fields exist. Both campaigns construct each state five
times, and all 17 handoff checks pass. Exact mutant d8abc550be5b drops
the seed base while packaging the commit and loses the durable field.
This leaves no open anchor in the original 112 or the follow-up source
write inventory. These are scoped mutation runs.
