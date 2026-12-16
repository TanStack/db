# Solid 2 row view receiving evidence, 2026-11-24

This record covers `@tanstack/solid-db` on Solid 2.0 in
[PR #1728](https://github.com/TanStack/db/pull/1728): the row view that
replaces the Solid 1 read view, the adapter's bridge to the host, and the
receiving oracle that judges both. It records bounded observations, not merge
readiness. The eight properties of the Solid row-materialization owner keep
their laws, statements, histories and budgets; the shared-graph checker's
calibration is one of their `calibrations` entries.

## Reviewed revision and environment

**Production commit: `6769c5b2d`.** The fingerprints below identify
the implementation in that commit. Do not substitute a later head without
checking them. `f9bd517e3` served rows as views; `0681cdf3b` removed the two
`set` traps (below, under writes), a change no example observes; `2e2f1adde`
changed one doc comment of `useLiveQuery.ts` and no code; `6769c5b2d` removed
a return value no caller read. On 2026-12-16 `61f927ac3` changed one doc comment of `useLiveQuery.ts` again and no code; that file's fingerprint is now `297f137644d8e9f505a4a2cbb33d5ef8355d45595d88dbadd019bc6ac257aa59`, and the table below keeps the 2026-12-02 one. The gap report's final scan is of `2e2f1adde`. Three of the
examples the mutant table names were added in `07bb3392f`, which changes no
production source; the branch was rebased onto `main` on 2026-12-02 without a
change to either file until `0681cdf3b`.

| Reviewed source | SHA-256 |
| --- | --- |
| `packages/solid-db/src/row-view.ts` | `9ddd977cd954f80c61ecd95d704eb9ec94bfd407a7532c8677be7a5adcc7af14` |
| `packages/solid-db/src/useLiveQuery.ts` | `40461a930a04e3acff536a2c6eb5e1c65e08ea51fe42172a54b410f1fa00fc8e` |

The host at the time of those reports is `solid-js` 2.0.4 with
`@solidjs/signals` 2.0.4, on `main` `eac952d18`, with Vitest 5.1.0,
`oracleProperty` and `oracle-gaps` from `@tanstack/oracles` `b3dbde0`. The
[rebase of 2026-12-16](#rebase-of-2026-12-16) below moved it to `solid-js`
2.0.5 on `main` `876fb8772`, with Vitest 5.1.2 and `@tanstack/oracles` 0.0.7,
with no change to the code of either source (`useLiveQuery.ts` differs in doc comments alone). The reports below were made on 2026-12-02 with
seed `20261202` and eight contexts: `main`'s own adapter at `eac952d18`, this
branch before the cost law (`b306fd33a`) and after it. Scratch logs are under
`/tmp/opencode`; the verdict-critical results are kept here.

```sh
pnpm --filter @tanstack/solid-db test
pnpm gap-report --package packages/solid-db \
  --source src/row-view.ts,src/useLiveQuery.ts \
  --seed 20261202 --contexts 8 --ordinary --out <dir>
pnpm size:compare --packages solid-db --files
```

## Law and authority

The laws are the eight properties of
[`row-materialization-oracle.test.tsx`](../../../packages/solid-db/tests/row-materialization-oracle.test.tsx):
nested identity, binding lifetime and current array membership
(`solid.row-materialization`), native parents, descriptor visibility, live
getters, shared graphs, callable fields, reserved fields and array methods. Their authority is the maintainer decisions of
2026-10-30 recorded under [Framework row snapshot isolation](../oracle-coverage.md#framework-row-snapshot-isolation).
Borrowed rows are the shared
[`row-snapshot-oracle.ts`](../../../packages/db/tests/conformance/row-snapshot-oracle.ts)
law: framework materialization borrows Collection rows and cannot edit them.
No law, statement, history or budget changed in this migration. Each
property's `owns` names `src/useLiveQuery.ts#useLiveQuery` and
`src/row-view.ts#createRowView`. One bound was added on 2026-12-02:
`solid.descriptor-visibility` declares `work: { ratio: 1.03 }`, the cost law
its `extra-work` gaps asked for (maintainer decision, 2026-11-12).

## What changed in production

`row-view.ts` serves the Collection's own row through one stable view per
result row and copies nothing, as the React, Vue and Svelte adapters serve
their rows. The view is a Proxy whose target is a small state object carrying
the row's prototype; one handler serves every row, and each trap is a named
function the handler refers to, so the reference tree of `createRowView`
reaches all of them. A field read outside a tracking scope is served from the
row. A field read in one gets a signal for that field, made by the first such
read; membership and enumeration are followed through lazily made key-list
signals. A publication reads every tracked field of a changed row, then
switches the view and writes each field's signal; the signal's own comparison
keeps an equal value from notifying anybody. An unchanged row costs one
identity comparison.

`useLiveQuery.ts` walks each publication beside the previous one and looks a
key up only when the order shifted. The result array is one Proxy for the
life of the query: a read of a slot, of the length, or an enumeration of the
array follows one signal, turned only when membership or order changes,
because a view keeps its identity while its key is in the result. The public
keyed view `state` is created by its first read.

`vite.config.ts` inlines `@solid-primitives` into the test module graph. The
Solid plugin inlines Solid's runtime there and leaves the primitives to Node,
which loads a second copy, so a `ReactiveMap` notified no computation of the
first: in tests `state` was inert to every tracked reader, and no test read
it that way. Inlined, it is reactive in tests as it is in an application.

## Facts about the host that the design rests on

Each was read from the source or measured here.

- `createSignal(fn)` makes a computed value, not a signal holding a function,
  and the setter takes a function as an updater.
- A signal write is staged and commits at the next flush. A setter given an
  equal value returns before staging anything.
- A reactive write throws inside an owned scope, a component body or a
  computation, except in an effect's writable phase.
- A memo made inside a scope is that scope's child and dies with it; a later
  read of it is stale.
- A read is tracked if and only if `getObserver()` is not `null`.
- In a development build Solid wraps each event-handler expression in a
  strict-read window: a reactive value read untracked while an event is being
  handled is reported (`STRICT_READ_UNTRACKED`).
- Core publishes to its subscribers synchronously at `commit()`; the
  adapter's work lands one microtask later.
- Core admits every root row as a plain object: the reserved-fields law
  pins `Object.prototype` on the row for all three public inputs, and the
  correctness review's probe found a Solid store given as a row served back as
  a plain copy.
- A proxy may report a field its target does not hold only as configurable;
  an array target's `length` must keep the target's shape; and once the target
  is not extensible, `ownKeys` must report exactly the target's keys. The view
  therefore reports a fixed field as configurable and refuses a freeze.

## Design decisions that no law required

- **A function field** takes the function form of `createSignal`, a read-only
  signal that a setter may still write, with a function that reads the field
  from the row the view serves. Its first value is then the row's own.
- **An own accessor** is refused where a signal would hold its value, at the
  first tracked read and on a publication to a tracked field, and is served
  live to every other read. Core evaluates a row's own accessors before it
  admits it, so one can only be a contract breach.
- **Writes** through a view, a freeze and a new prototype are refused: a trap
  that returns `false` is a `TypeError` in strict mode and ignored otherwise,
  as for a frozen object. An assignment has no `set` trap: the engine sets
  the property on the receiver, the view, and so reaches `defineProperty`.
  The gap report classes a dropped `set` trap, on the view and on the result
  array, as not distinguished, and the refusal examples pass without it, so
  `0681cdf3b` removed both. A nested object is the Collection's own.
- **The array's readers** follow membership and order together rather than
  slot by slot: a reader of `query()[i]` re-runs when any row joins, leaves or
  moves.
- **A publication does not read a signal.** It writes each field and lets the
  signal's comparison decide. Reading first gave the same result and was one
  line shorter, and in a development build it drew the strict-read report
  from every event that published.
- **Each update keeps its own values.** A read of a tracked field can run the
  code of an inherited getter, and that can update another row; one shared
  buffer across rows let the inner update's values be written into the outer
  row's signals.

## Limits of the design

Two follow from the view's shape. Neither is reachable through the hook,
where every root row is a plain object with `Object.prototype`.

- The view keeps the prototype of the row it was made from.
- Membership follows the row's own names. A name a later row inherits is read
  as it is, but a reader of it in a tracking scope is not woken while the own
  names stay the same.

## Reach

The owner's histories are enumerated and unchanged. The five
`framework.solid.*` properties of the shared conformance suite, run through
the Solid driver, print a fixed-seed reach report. Under the oracle build of
2026-11-24 all thirteen lines were byte-identical to `main`'s; under
`b3dbde0`, on 2026-12-02, ten are identical and the three lines of
`framework.solid.result-shape` differ only in how many histories entered a
state. Both drivers pass their reach checks, 208 tests each. That compares
histories walked, not adapter internals.

## RED, GREEN and mutants

| Execution | Result and classification |
| --- | --- |
| Receiving checks on the branch's earlier `createProjection` adapter | 100 failed, 178 passed: live-getters 24, callable-fields 12, reserved-fields 39, descriptor-visibility 25. Its reconcile copied plain data and lost or froze what the laws protect. |
| A first draft of the row view: a function made a plain signal's first value | Rejected by the full suite: `solid.callable-fields` at the root, `current.format is not a function`. Solid made the function a computed value. |
| A second draft: the value set inside the reading scope | Rejected by the full suite: `[REACTIVE_WRITE_IN_OWNED_SCOPE]` halted four test files. |
| A third draft: the value set with no owner | Rejected by `solid.callable-fields` at its initial checkpoint: the staged write had not committed, so the first read was `undefined`. |
| The candidate before review, in a browser | The example worked, and its console carried `STRICT_READ_UNTRACKED` four to seven times a route: the publication read a signal. |
| An enumeration of the result array, before review | A reader of `Object.keys(query())` stayed at its first value after rows joined and left. |
| A re-entrant update, before review | A getter that updated a second row mid-read wrote that row's value into the first row's signal: `x` held 999. |
| Final package, typecheck on | 575 passed in 11 files on 2026-12-02 (`2e2f1adde`); 578 before the calibration became an entry of `solid.shared-graphs` and one campaign fewer ran. |
| Coverage of the two production files | `row-view.ts`: 69 of 69 statements, 38 of 38 branches, 21 of 21 functions. `useLiveQuery.ts`: 141, 66 and 33 of each. |

Each of the three reviewed defects is closed by its reviewer's probe. The
review reports those probes failing on the code it reviewed; the same twenty
tests across six files were re-run here on the reviewed sources and pass.

Thirty hand-written mutants, eighteen of the row view and twelve of the
adapter, each applied to the reviewed sources and run against the smallest
test that should reject it. All were rejected; none survived. Two were added
on 2026-12-02, from the reviews below.

| Mutant | Rejected by |
| --- | --- |
| A read in a tracking scope never tracked | `row-view.test.tsx`: 7 examples, at `expected 'b' to be 'B'` |
| The two zeros compared equal | `solid.reserved-fields`: 6 histories, at `tracked own data follows its admitted stage` |
| Membership untracked; an own-key change untracked | `row-view.test.tsx`, at `expected false to be true` |
| Enumeration untracked; enumerable keys never written | `row-view.test.tsx`: 2 examples each, at `expected ['id'] to deeply equal ['id', 'secret']` |
| Own keys never written | `row-view.test.tsx`: 2 examples, at `expected false to be true` |
| An array's `length` reported configurable | V8: `'getOwnPropertyDescriptor' on proxy: trap returned descriptor for property 'length' that is incompatible with the existing property` |
| A fixed field reported fixed | V8: `trap reported non-configurability for property 'fixed'` |
| A write accepted; a freeze allowed | `row-view.test.tsx`: `expected function to throw an error, but it didn't`. Dropping `defineProperty` is the write this rejects: a dropped `set` trap changed nothing, which is why neither handler has one since `0681cdf3b`. |
| A `preventExtensions` trap answering `true` on the result array | `result-array.test.tsx`, at the reflecting form: `'preventExtensions' on proxy: trap returned truish but the proxy target is extensible` (added 2026-12-02) |
| A key-list signal compared by reference | `solid.row-materialization`: 12 identity histories, at `a publication that keeps the keys wakes no enumeration consumer: expected 2 to be 1` (observed 2026-12-02) |
| A row released before its fields are validated | `row-view.test.tsx`, at `expected 'never' to be 'a'`: the refused row leaked |
| A function made a plain signal's first value | `solid.callable-fields`: 34 histories |
| A function written without an updater | `solid.callable-fields`: 33 histories |
| An accessor held | `row-view.test.tsx`: `expected [Function trackTitle] to throw an error` |
| No identity guard in `update` | `result-array.test.tsx`, at `expected 2 to be +0`: two descriptor reads for an untouched row |
| The prototype not kept | `row-view.test.tsx`, at `expected { …(12) } to be null` |
| The array's readers unfollowed | `result-array.test.tsx`, at `expected 2 to be 3` |
| The array always relaid | `result-array.test.tsx`: 2 examples, at `expected { length: 2, first: 2 } to deeply equal { length: 1, first: 1 }` |
| Order not followed | `result-array.test.tsx`, at `expected { id: 'b', … } to be { id: 'c', … }` |
| The keyed view recreated on each read; never kept | `result-array.test.tsx`, at `expected 2 to be 3` |
| A departed row retained | `result-array.test.tsx`: 2 examples, at `expected true to be false` |
| The array's enumeration untracked | `result-array.test.tsx`, at `expected [3, '012', 3, 3, true] to deeply equal [3, '012', 3, 4, true]` |
| A slot's descriptor untracked | `result-array.test.tsx`, at `expected true to be false` |
| A replaced Collection's views not reset | `result-array.test.tsx`, at `expected { id: 'b', … } not to be { id: 'b', … }`: the view of a key present in both Collections was reused |
| The keyed view not cleared for a replaced Collection | `result-array.test.tsx`, at `expected ['a', 'b', 'd'] to deeply equal ['b', 'd']` |
| A move that keeps the row count not laid out | `result-array.test.tsx`: 2 examples, at `expected 'abc' to be 'bca'` |

Two of these changed no example until one was written for them. The
identity guard exists for its cost: it survived every example until one
counted the descriptor reads of a row a publication left untouched. The
array's `ownKeys` trap overlaps with its descriptor trap for every
enumeration of an array, whose own keys always include `length`; it is
load-bearing for `Reflect.ownKeys` alone, and an example reads it that way.
A `preventExtensions` trap that answers `true` threw for every form but the
reflecting one; since 2026-12-02 the result array's example asserts that
`Reflect.preventExtensions` answers `false`, as the row view's always did.

Supplemental examples live in two ordinary files. `row-view.test.tsx` pins
the view's own boundary: the reserved name and a null prototype, the accessor
rule, an Array row, a hidden field, an own `undefined`, a fixed field, a
re-entrant update and the refusals. `result-array.test.tsx` pins the two
public surfaces the laws read but do not judge: the array indexed, reordered,
replaced and enumerated, and the keyed view.

## Gap report

Same tool, harness and seed on all three. The owner is the only oracle file
that names these functions; ordinary tests are not credited as kills. The two
scans of the branch passed their baseline and are not provisional; the first
could not run `solid.shared-graphs` (below), so its figures leave that law
out. No function is unowned. The branch's earlier row store was last scanned
under the earlier tool build and seed, with 446 mutants, 193 killed by a law
and 253 gaps; those figures are kept for orientation only.

| | `main` | before the cost law | final |
| --- | ---: | ---: | ---: |
| Mutants | 481 | 359 | 356 |
| Killed by a law | 169 | 107 | 115 |
| Survived | 139 | 124 | 114 |
| Crashed production | 99 | 35 | 35 |
| Unreached | 56 | 84 | 83 |
| Timed out | 18 | 9 | 9 |
| Gaps | 312 | 252 | 241 |

| Law | Kills on `main` | before | final |
| --- | ---: | ---: | ---: |
| `solid.callable-fields` | 2 | 9 | 9 |
| `solid.descriptor-visibility` | 45 | 15 | 18 |
| `solid.live-getters` | 10 | 18 | 2 |
| `solid.native-parent-materialization` | 12 | 0 | 0 |
| `solid.reserved-fields` | 14 | 5 | 6 |
| `solid.row-materialization` | 76 | 59 | 80 |
| `solid.shared-graphs` | 2 | not judged | 0 |

"Before" is `b306fd33a` (run `df9a789d6d46`) and "final" is `2e2f1adde`
(run `91b4a1df1400`), on 2026-12-02. In the final scan `row-view.ts` has 135
mutants, 86 killed and 49 gaps (20 survived, 8 crashed, 21 unreached);
`useLiveQuery.ts` has 221, 29 killed and 192 gaps (94, 27, 62 and 9).

**No kill was lost where the code is shared, except one that the first scan
miscredited.** Mutants are paired by stable key. Between the two scans of
the branch 342 keys pair: 103 killed on both sides, 9 gained and 1 lost;
against `main` 13 pair: 6 killed on both sides, 3 gained and none lost. The
nine gained are the eight shortcuts the cost law now judges (`sameKeys`,
`readField` and `describeField`, under `work bound`) and a key-list signal
compared by reference, which the identity law's enumeration consumer
rejects. The sixteen kills that moved from `solid.live-getters` to
`solid.row-materialization` are the same mutants, rejected first by that
consumer now. The one lost is `trackEnumerableKeys` returning `undefined`:
the first scan credited it to a descriptor-visibility history, and the final
scan and a partial rerun (`7eeacd00ebbb`) find no observation it changes,
because no caller read that value. The function returns nothing since
`6769c5b2d`, after the final scan, so the mutant no longer exists; a hand
mutation that also skips the read fails 24 visibility histories, which is
the law the read serves.

**Kills per law fell for three laws against `main`, because there is less
code to kill.** The materializer has 135 mutants against 287 on `main`: the
copying machinery that `descriptor-visibility`, `reserved-fields` and
`row-materialization` killed there does not exist. Of its own mutants the
row view has 64% killed by a law, against 48% on `main`.

### The tool credits laws only

A mutant that an ordinary example rejects still counts as a gap here. So
that the report can be read, the final scan also ran each mutant the laws
reached against the example files (`--ordinary`); a mutant no law reaches
was run by hand.

**Of the row view's 49 gaps, 30 are rejected by examples** (14 that the tool
calls survived and 16 unreached) **and 8 crash production under the laws.**
Eleven are rejected by neither. Each is dispatched by the tool's own
directive, never as an equivalent change:

- `trackEnumerableKeys` returning `undefined`: removed with its return value
  (`6769c5b2d`, above).
- Three fields pre-declared on a row's state (`fields`, `ownKeys` and
  `enumerableKeys` dropped from the object literal): they give every row's
  state one shape while its signals are made on first read. No observation
  and no count of site evaluations sees a shape; an allowance is a
  maintainer decision (`row-view.ts#stateOf:field-drop`, keys ending `~2`,
  `~3` and `~4`).
- A read that tracks even outside a tracking scope (`getObserver()` made
  `undefined` in `listOwnKeys`, and `hasMember` made to track always, two
  mutants): each allocates and changes no observation, and the branch exists
  so that an untracked read creates nothing; an allowance is a maintainer
  decision (`row-view.ts#listOwnKeys:value-undefined`,
  `row-view.ts#hasMember:if-true` and `:value-undefined`).
- The updater form used for every value (`typeof value === "function"`
  forced true): for every input the setter receives the same value, the
  branch spares a closure per publication, and a closure is not a site
  evaluation (`row-view.ts#writeField:if-true`); an allowance is a
  maintainer decision.
- Three mutants no history can distinguish, to be reported to the tool's
  maintainers as invalid: `refuse` returning `undefined` where it returns
  `false`, which a proxy trap reads alike
  (`row-view.ts#refuse:return-undefined`), and `enumerable: false` and
  `configurable: false` dropped from an Array row's `length` descriptor, where
  the language's defaults are the same values
  (`row-view.ts#describeField:field-drop`, keys ending `~2` and `~3`).

**Of the adapter's 192 gaps, 114 are rejected by examples** (65 survived and
49 unreached) **and 27 crash production under the laws.** Fifty-one are
rejected by neither: 29 survivors, 13 unreached and 9 timeouts, 36 of them in
the body of the hook (its status flags, the `loaded` gate and its error
paths), 5 in `resolveRows`, 4 in `getData`, 3 in `flag` and 3 in
`throwFailure`. No law of this owner judges the hook's body; the shared
`framework.solid.*` conformance laws run through it, and the ordinary files
cover its surfaces, but these mutants change nothing they assert.

The sites that only examples reach are four: an Array as the row itself, `in`
on a root row view outside a tracking scope, the read-only view, whose traps
the refusal examples reach alone, and an own accessor refused where a signal
would hold its value. To close them by the tool's count needs laws for those
sites, or a maintainer's allowance.

### The capture and `solid.shared-graphs`

The gap tool's capture renders every value a matcher receives, and its
rendering forgets a shared node on the way back up, so a shared graph renders
as a tree. The law's first wait handed it the result array, which held the row
and its graph: at shared depth 8 a tree has 511 nodes against 9 containers and
a budget of 288, and the count reached 508 where a plain Vitest run passes.
The first scan below could not baseline the property and judged none of its
mutants. Since `5410b6845` the wait asserts the length, never the array, and
the scan judges the property like the others.

### A nested copy and a nested reference are not told apart

No law of this owner distinguishes them: the branch's row store, which copied
every admitted container, and this row view, which serves the Collection's
container itself, both pass every law. The view follows the sibling adapters
and costs less; that is a design decision, not a law. A law for one design or
an allowance for the other is a maintainer decision.

## Independent reviews

Two reviews ran on isolated copies of the candidate before the last three
repairs, each told the design and the verified facts about the host.

The correctness review reported four findings, each with a failing probe. The
keyed view inert in tests, the untracked enumeration of the array and the
re-entrant update are repaired above. The fourth is the two limits stated
above: confirmed, unreachable through the hook, and now stated in the source.
It cleared, with probes, the order-tracking loop under insert, delete, reorder,
a replaced Collection, a single result and a disabled query; two readers of one
field across the first one's disposal; symbol and numeric keys; frozen rows;
and a row view held after its row left.

The performance review reproduced the shape of the cost on a more loaded
machine: the adapter's overhead over Solid's floor was 22 to 38 ms at 10,000
rows, its share of a publication at most about 1 ms with Core and the DOM
dominating, and retention bounded at 363 bytes per field signal with a flat
heap across 240,000 rows of churn. It tried two further optimisations: one
had no measurable effect, and one saves about 0.17 ms per 10,000 rows at a
cost in legibility, so neither was taken. It proved no correctness defect.

### Reviews of 2026-12-02

Three reviews ran in parallel on `5410b6845`, each in its own worktree.

**Behaviour alignment.** Twenty-nine probes through the public hook, each
predicted from the contract before it was written, held: rows before
readiness, the gate, an opaque failure, a crash, a sync problem after the
first ready, each flag on its own, a disabled, a single-result and an invalid
input, a replaced Collection with a key in both, row identity, the read-only
view, the array's readers, the keyed view, disposal and a re-mount, and a
re-entrant publication. Every blocking item of the maintainer's October
review was checked against this state and holds. One defect was found at the
boundary between the gate and the host: a read of `loaded()`, directly or
through `isPending`, in the body of a component under `<Loading>` never
settles. The body runs once, so the boundary re-runs the component to retry
the read, and in Solid 2.0.4 that loop never lets the load finish: a witness
ran the body 2,001 times without mounting the JSX once, each run making a
fresh binding, and the same loop follows a native `createResource` read in a
body. The loop is the host's; what the adapter added was the read and no
word about where to put it. The overview, the changeset and the `loaded`
doc comment now say that the gate is read in JSX, a memo, an effect or an
event handler, never in a component body (`2e2f1adde`). The review also
raised a design question: while a changed input's new Collection loads, the
gate preloads the source Collection itself, so an on-demand source that is
slow to `markReady` holds the rows from before the change longer than a
settled subset request would require; nothing hangs in legitimate use. It is
an open question below.

**Oracle review.** Five hand mutants, one decision each, ran against the
oracle file. Two were killed: a dropped move check in the publication effect,
at the predicted checkpoint, and a publication of the previous row's values,
by 207 histories. Three survived the oracle file and are the findings: an own
accessor served where a signal would hold its value, an identity guard
removed from `update`, and a key-list signal compared by reference. The first
two are reached by ordinary examples alone (below); the third is now a kill
of the identity law, which counts a consumer that enumerates the row
(`2e2f1adde`). The review also found that `solid.shared-graph-calibration`
judged no production while owning both functions; it is now a `calibrations`
entry of `solid.shared-graphs`, a mutant driver on the production path. It
confirmed the model independence of the drivers, the TypeScript, the oracle
lint, the fingerprints and the gap numbers of the first scan, and that the
laws reject the wrong designs the record names.

**Performance and code weight.** A CPU profile of a 10,000-row mount,
segmented by marks, puts 41% of the sampled time in Core's per-mount snapshot
work, which every adapter pays, 26% in Solid's own list rendering, 19% in
native work and collection, 6.5% in the row view and 2.1% in the hook; of an
update of 1,000 rows the row view and the publication loop take about 13%
and Core most of the rest. Five candidates were applied, each with the suite
green, and measured in alternating pairs at thirty rounds: folding the
holder and its closure into the row state, reusing the publication's arrays,
skipping `setPrototypeOf` for a row already on the right prototype, lazy
status-flag memos, and the snapshot's layout revision in place of the
identity compare. None moved the minima beyond the noise floor of adjacent
runs (4 to 5 ms at 10,000 rows on a loaded machine), and none is taken. In
development the plain list's 400 ms floor is Solid's development
instrumentation: about half of the samples sit in the web runtime's
performance tracks and in the owner attribution of each component and
expression. It found no defect.

## Size and cost

Against `main` `eac952d18`, for the whole migration, production bundle with
dependencies external: 266 fewer gzip bytes (10%) and 251 fewer Brotli bytes.
`row-view.js` is 2,023 minified bytes where the row store's
`store-materialization.js` was 3,359; the adapter's own module grew by 239.
The two `set` traps of `f9bd517e3` cost 5 gzip bytes.
Naming the traps so that the laws own them cost 37 gzip bytes.

Five apps ran one after another in headless Chromium 1223, cross-origin
isolated so that the clock reads to five microseconds: the row view, the
branch's earlier row store, React 19.3, Vue 3.5 and Svelte 5.57, each from a
production and from a development build (`solid.dev.js` with the signals
development runtime, `react-dom-client.development`). A round mounts a list of
one `div` per row, each reading the row's id and text through a live query
over a Collection synced by hand, and is timed until every row is in the
document. An update round marks 1, 100 or 1,000 rows in one publication and is
timed until the last marked row shows its text; the count of marked rows is
checked after the clock. The floor is the same list rendered from a plain
array with no live query. Thirty rounds after three warm-ups, on a 16-core
Linux box under Node 22 with no other work, on the sources of `f9bd517e3`:
`0681cdf3b` touches no path a round runs. All figures are min / median in
milliseconds.

**Production builds**:

| | row store | row view | React 19.3 | Vue 3.5 | Svelte 5.57 |
| --- | ---: | ---: | ---: | ---: | ---: |
| mount 1,000 | 7.66 / 12.16 | 3.92 / 6.00 | 3.46 / 5.16 | 3.90 / 7.11 | 11.12 / 16.15 |
| floor, mount 1,000 | 1.33 / 2.02 | 1.13 / 1.92 | 1.03 / 1.48 | 0.89 / 1.09 | 2.02 / 3.39 |
| cost above the floor, per row | 6.33 µs | 2.79 µs | 2.43 µs | 3.01 µs | 9.10 µs |
| mount 10,000 | 76.83 / 89.04 | 38.51 / 51.41 | 25.81 / 31.68 | 38.86 / 56.00 | 349.09 / 420.47 |
| floor, mount 10,000 | 11.25 / 16.70 | 10.53 / 13.58 | 8.61 / 11.14 | 8.76 / 10.95 | 21.96 / 27.63 |
| cost above the floor, per row | 6.56 µs | 2.80 µs | 1.72 µs | 3.01 µs | 32.71 µs |
| update 1 of 1,000 | 0.05 / 0.06 | 0.03 / 0.05 | 0.02 / 0.05 | 0.04 / 0.05 | 0.06 / 0.07 |
| update 1 of 10,000 | 0.05 / 0.07 | 0.05 / 0.06 | 0.06 / 0.08 | 0.06 / 0.08 | 0.07 / 0.08 |
| update 100 of 1,000 | 0.11 / 0.13 | 0.09 / 0.14 | 0.09 / 0.12 | 0.10 / 0.12 | 0.13 / 0.16 |
| update 100 of 10,000 | 0.18 / 0.26 | 0.18 / 0.25 | 0.21 / 0.27 | 0.25 / 0.30 | 0.28 / 0.34 |
| update 1,000 of 1,000 | 0.62 / 0.66 | 0.59 / 0.65 | 0.62 / 0.69 | 0.62 / 0.68 | 0.73 / 0.80 |
| update 1,000 of 10,000 | 0.75 / 0.89 | 0.72 / 0.88 | 0.80 / 1.09 | 0.80 / 0.89 | 0.83 / 0.96 |

Every mount builds a new live query over the synced Collection, so the cost
above a floor is the live query's first result and the adapter's own work
together. React's adapter does nothing per row, so its cost is the live
query's share: 1.72 µs at 10,000 rows. The row view's own cost is the
difference, about 1.1 µs a row at 10,000 and 0.4 µs at 1,000, where the row
store's was 4.8 µs and 3.9 µs. Mounting 10,000 rows takes the row view 1.49
times React's time by the minimum and 1.62 by the median; over three runs the
medians were 1.57 to 1.62 and the minima 1.37 to 1.76, the minimum being the
less stable figure. At 1,000 rows the ratio is 1.13 by the minimum and 1.16 by
the median. The row store took 2.98 and 2.21 times React's time. On every
update the five adapters are within 0.01 ms of each other at one row, 0.07 ms
at 100 rows and 0.11 ms at 1,000 rows of 10,000, the text of the marked rows
dominating: the row view's one signal per field costs a publication nothing
it can show.

**Development builds**:

| | row store | row view | React 19.3 | Vue 3.5 | Svelte 5.57 |
| --- | ---: | ---: | ---: | ---: | ---: |
| mount 1,000 | 54.98 / 70.30 | 54.02 / 81.93 | 8.39 / 25.00 | 6.18 / 10.27 | 129.32 / 138.45 |
| floor, mount 1,000 | 35.55 / 41.37 | 36.21 / 45.94 | 5.04 / 6.41 | 1.43 / 2.92 | 2.24 / 3.19 |
| cost above the floor, per row | 19.43 µs | 17.81 µs | 3.35 µs | 4.76 µs | 127.08 µs |
| mount 10,000 | 582.05 / 635.57 | 458.77 / 492.70 | 115.85 / 167.16 | 62.73 / 97.04 | 1565.50 / 1707.14 |
| floor, mount 10,000 | 448.26 / 524.71 | 399.23 / 439.46 | 90.50 / 102.36 | 13.93 / 21.06 | 21.73 / 29.88 |
| cost above the floor, per row | 13.38 µs | 5.95 µs | 2.53 µs | 4.88 µs | 154.38 µs |
| update 1 of 1,000 | 0.05 / 0.07 | 0.05 / 0.07 | 0.05 / 0.08 | 0.05 / 0.09 | 0.07 / 0.08 |
| update 1 of 10,000 | 0.06 / 0.09 | 0.05 / 0.06 | 0.06 / 0.09 | 0.06 / 0.10 | 0.07 / 0.11 |
| update 100 of 1,000 | 0.14 / 0.20 | 0.15 / 0.21 | 0.14 / 0.27 | 0.15 / 0.20 | 0.16 / 0.19 |
| update 100 of 10,000 | 0.39 / 0.69 | 0.30 / 0.55 | 0.24 / 0.39 | 0.25 / 0.34 | 0.33 / 0.38 |
| update 1,000 of 1,000 | 0.94 / 1.14 | 0.91 / 1.23 | 0.87 / 1.41 | 0.90 / 1.38 | 1.02 / 1.33 |
| update 1,000 of 10,000 | 1.25 / 1.88 | 1.12 / 1.63 | 1.01 / 1.32 | 1.03 / 1.29 | 1.02 / 1.25 |

Development builds are not comparable across frameworks: React's development
build does far more work than its production build, and Solid's own
development runtime is the slowest of the five here. Its floor is 36 ms at
1,000 rows and 399 ms at 10,000, thirty-two and thirty-eight times its
production floor, where React's is five and ten times and Vue's under two. The
row view adds 17.8 µs a row at 1,000 rows and 6.0 µs at 10,000 in development,
against the row store's 19.4 and 13.4. On updates the five are within 0.02 ms
of each other at one row.

**Why the array is not a store.** Before the redesign each mechanism was
added to the one above it, 10,000 rows rendered through `<For>`, production,
minimum of twenty interleaved rounds:

| Stage | Added per row |
| --- | ---: |
| a plain proxy per row | 0.06 µs |
| a signal per field, made on first tracked read | 0.57 µs |
| `markRaw` per row | 0.36 µs |
| held in a Solid store array | 0.50 µs |
| a keyed map entry per row | 0.10 µs |

The result array of a Solid store costs a raw mark and a store slot per row
before any field is read. One signal for the array removes both. What is left
per row is one object, one proxy and a signal per field read; the signals are
the reactivity itself, and the update figures are what they pay back.

Svelte 5.57 ran in the same runs: in production it mounted 1,000 rows in
11.1 ms and 10,000 in 349 ms, 32.7 µs a row above its floor, and updated with
the others. That is an observation about that adapter, outside this change.

## Example

The todo example was driven in a real browser against a Postgres-backed API,
Electric and TrailBase on the reviewed sources: reveal, add two, toggle,
delete, and client navigation away and back on each route; a config row's
colour change reaching the screen and changing back; and rows shown at once on
return. No page errors. The console carried one message, Electric's own
advisory about HTTP, which the row store's run carried too. On 2026-12-02
the same eighteen steps were repeated on `0681cdf3b` with `solid-js` 2.0.4
and `@tanstack/solid-start` 2.0.0-rc.12, which brings `start-server-core`
1.169.45, the fix for GHSA-qx66-fv34-fjm8: all passed, with no page error and
the console quiet apart from Electric's advisory.

## ORC-001 through ORC-016 disposition

| Requirement | Disposition and evidence |
| --- | --- |
| ORC-001 Authority and limits | The owner's laws and limits are unchanged; `solid.descriptor-visibility` carries the cost law its `extra-work` gaps asked for. The limits of the design and the open items are stated above and listed under Remaining work, each named for a maintainer decision. |
| ORC-002 Independent judgment | The models are unchanged. The driver's port changed host calls only. |
| ORC-003 Literate responsibilities | Unchanged. The row view's header states what it keeps and why, with the host facts it rests on. |
| ORC-004 Grammar controls | Unchanged: the histories are enumerated and exhaust their dimensions. |
| ORC-005 Production path and observation | Three public inputs plus the direct helper, at the same cuts. Core publishes synchronously and the adapter lands a microtask later; a helper example reads a plain value at once and a reader's re-run after a flush. |
| ORC-006 Calibration | The hand-written mutants above are rejected at named assertions. The shared-graph checker's calibration is a `calibrations` entry of `solid.shared-graphs`: a mutant driver hands the production driver an expectation with one interior path corrupted between intact extreme paths, and the comparison must reject it at `complete graph leaf`; with the corruption removed the framework fails the calibration. Until 2026-12-02 it was a property of its own that judged no production. |
| ORC-007 Campaigns and direct replay | These are finite enumerated families; the five generated `framework.solid.*` properties print thirteen fixed-seed reach lines, ten identical to `main`'s under the current build and three differing in counts only (Reach). |
| ORC-008 Stateful-model minimality | Not triggered: no reference state machine changed. |
| ORC-009 Vocabulary mapping | The production code and this record both say row view, publication and keyed view, as the glossary does. |
| ORC-010 Failure fidelity and cleanup | Unchanged helpers. The three rejected drafts and the three reviewed defects above distinguish a law's rejection from a crash; the calibration fails when its corruption is removed. |
| ORC-011 Independent second formulation | Not triggered by a shared fault. |
| ORC-012 Review evidence | This record: fingerprints, RED, GREEN, mutants, the gap report, five independent reviews (two of 2026-11-24 and three of 2026-12-02), size, cost and the limits stated above. |
| ORC-013 Distinguishing boundary witness | A signed zero against an ordinary scalar, a reserved name against an ordinary one, a hidden against a visible field, a fixed against a configurable field, and a copy against a reference (open, above). |
| ORC-014 Controlled-premise handoff | The real Solid host supplies signals, proxies and scheduling. The example run supplies a real browser and real backends. |
| ORC-015 Declared reach | Every history asserts its own reach, as before, and `solid.shared-graphs` baselines under the gap tool since its first wait asserts a length (above). |
| ORC-016 Law-only oracle files | The oracle file registers only through `oracleProperty`, and its checker calibration is a `calibrations` entry (ORC-006). The examples are in ordinary files. |

## Rebase of 2026-12-16

The branch was rebased onto `main` `876fb8772` (27 commits after
`eac952d18`). **No production code changed**: `row-view.ts` keeps the fingerprint above, and `useLiveQuery.ts` differs in one doc comment made after the rebase (`61f927ac3`; now `297f1376…`). The host is now
`solid-js` 2.0.5 with `@solidjs/signals` 2.0.5 (the manifest's `^2.0.4`
resolves there), Vitest 5.1.2 and `@tanstack/oracles` 0.0.7. Solid 2.0.4
against 2.0.5 as the host, the same adapter in alternating pairs, shows no
difference in production or development, and the suite passes with the same
counts on 2.0.5.

### What the rebase brought

- **The conformance oracles of `main`.** `f92b7828d` moved the Solid
  driver into `tests/conformance-driver.tsx` and registers the binding
  retention, pooling, result shape and window-history oracles through it in
  `tests/conformance-oracle.test.tsx`, each owning
  `src/useLiveQuery.ts#useLiveQuery`. The driver is `main`'s file with the
  branch's four Solid 2 hunks: the parameter signal holds `unknown` and
  narrows at its reads, the publication recorder is a plain effect with an
  `error` arm, `setParam` flushes before the recorded cut, and `createStore`
  comes from `solid-js`. `main`'s `conformanceSources` factories, the
  `gcTime` option and the config form whenever options are given are kept.
  The two conformance files hold 520 tests and pass.
- **The unit-test ratchet** (`d93e2b9fd`, decided 2026-12-08) reports this
  branch; see below.
- **The Core performance commits** (`191f411cd`, `afa53c04a`,
  `32f927878`, `876fb8772`) were measured against last round's `main` with
  one harness: see Performance.
- The gates on the rebased head: 887 tests in 12 files, no type errors, 100%
  statements (211), branches (104) and functions (54); Prettier, ESLint,
  `lint:run-budgets`, `agent-lint-feedback --all` and the registration
  exceptions clean; build and `test:build` pass; doc snippets 0 new failures
  (244 known); `size:compare` against `876fb8772`: 259 fewer gzip bytes
  (9.7%) and 236 fewer Brotli bytes (`row-view.js` +2,017 minified bytes,
  `useLiveQuery.js` +239, `store-materialization.js` −3,359); the scenarios
  unchanged. `pnpm lint:changed` and `pnpm lint:oracles` fail on the
  ratchet alone.

### The unit-test ratchet

`scripts/check-new-unit-tests.mjs` reports every test a branch adds or
changes against the merge-base. This branch's tests were written before the
decision; 60 registrations were reported on the rebased head. The user's
decision of 2026-12-16: remove what something else already observes, each
with the observation named here; move what fits an adopted law; keep the rest
and propose the law each needs; none of the proposed laws is built in this
round.

**Eight examples removed and a ninth restored** (`useLiveQuery.test.tsx`), each removed assertion with the scenario of `packages/db/tests/conformance/suite.ts` or the law registered for Solid that observes the same public fact at the same cut. The first row left with the others and came back in `61f927ac3`, when the oracle review showed that no shared scenario switches a supplied accessor to an empty Collection in the same turn; it stays as an example (law G below):

| Example | Observed by |
| --- | --- |
| clears data immediately when switching to an already-ready empty collection (**restored**) | `live-insert` for the rows before the switch; pooling `group switch` judges the binding's rows and keyed entries in the turn of the switch, on a constructed history left with no row |
| should be able to query a collection with live updates | `basic-select`, `live-insert`, `live-update`, `live-delete` for the rows; the keyed entries by `recompile-drops-stale-keys`, the result-shape law and pooling `pooled rows` |
| should recompile query when parameters change and change results | `param-recompile` for the rows after each threshold; the keyed entries after a switch, an empty one included, by pooling `group switch` |
| should stop old query when parameters change | the same (the body asserts the keyed entries after two thresholds, nothing about release; release is binding retention's `release` law) |
| should drop stale keys from state synchronously when parameters narrow | `recompile-drops-stale-keys` at the settled cut; the keyed entries in the turn after the flush by pooling `group switch`, whose calibration rejects a stale group |
| should maintain isReady state during live updates | `lagging-source-ready-at-settle`: `isReady` stays true through a write |
| should update isReady when source collection is marked ready with no data | `isready-no-data` and `isready-transition` |
| should return undefined when findOne matches no rows | the result-shape law for an empty single result; `findone-reactive` after the delete |
| should throw when reading an errored query | `crashed-status`: `failureSurface` expects the throw of a failed result and reads the flags |

Two of these read `result.collection.status` where the suite reads
`result.status`; the two are the same Collection's status. A read-only
check of the first classification, assertion by assertion, found eleven more
candidates to be partial: each holds at least one assertion no scenario or
law observes (a source that becomes ready after it was superseded, a grouped
query's re-aggregation, a join's keyed state through an optimistic write,
`collection` `null` for a disabled query, rows and keyed state while still
loading, per-row scalar consumers in the document). They stay.

**One witness moved.** The persisted demand coverage witness under
`<Loading>` is now one `oracleProperty`,
`framework.solid.persisted-demand-coverage`
(`tests/persisted-demand-coverage-oracle.test.tsx`), over the receiving
contract's three histories with the shared judge. Its evidence is in two commits: `d2bf893de` states the law, the state before, the mutant, the calibration and the limits; `61f927ac3` corrects its reach line and declares the states from the plan and the driver's clock.

**Two examples stay although most of what they read is judged.**
`row-view.test.tsx` "makes a field that arrives with the value undefined
own" and `useLiveQuery-row-shape.test.tsx` "notifies row shape
subscriptions when an undefined field enters and leaves": an own-undefined
field's ownness, enumeration and value are judged by
`solid.reserved-fields` (its `own-undefined` and `omission` stages) and
`solid.live-getters`; their `in` reads are the only witness of `in` on a
root row view, which no law owns (proposal I). Moving them would add no
distinguishing power and drop that witness.

**Fifty-one registrations remain reported** (40 added, 11 changed). Each needs a
law; the sentence and where its promise is written:

| Law | For every … | Written in | Registrations |
| --- | --- | --- | --- |
| A | query read through `loaded()` under `<Loading>`: the fallback until the query's first readiness, then the rows `query()` returns | overview (the gate), SKILL.md, `useLiveQuery.ts`, ARCHITECTURE.md law 10 | uLQ "Loading Integration" (2), "loaded gating: Loading shows fallback" ; initial-readiness-exposure |
| B | changed input after the first readiness: the gate waits only while the new Collection loads (`isPending` true, the previous rows visible), never for a later sync problem | overview (revalidation), `useLiveQuery.ts` | uLQ "isPending returns true", "gated rows stay visible" ; suspense-after-readiness |
| C | failed first load or crash: `<Errored>` receives the cause when it is an Error, else an Error with the message and cause; with no cause an Error naming the Collection; a crash landing with the awaited readiness still throws | docs/guides/error-handling.md (stated for React), overview | suspense-first-load-error (4) |
| D | gate preload that outlives its owner: it publishes nothing and its Collection retires; a ready gated query keeps its Collection while its boundary waits; a superseded gate's late rejection changes nothing | oracle-coverage (retention), contract.ts, ARCHITECTURE.md law 15 | uLQ "Loading ownership" (2), "a superseded collection's late error" |
| E | status flag: its own reactive value; `isLoading` through a first load, an already syncing Collection, a join and a recompile | overview, SKILL.md, error-handling.md | uLQ "status flags" (5) |
| F | `query()`: one stable, read-only array for the life of the query, following membership and order only, a slot holding its key's view, writes refused | `useLiveQuery.ts`, this record's design decisions (no law today) | result-array (4) |
| G | `state`: one map of the Collection's own rows by result key, made by its first read, refilled on a replaced Collection; each reader follows what it reads | overview, SKILL.md, `useLiveQuery.ts` | result-array "keyed view", "a replaced Collection"; uLQ "clears data immediately when switching to an already-ready empty collection" (restored on 2026-12-16: no shared scenario switches a supplied accessor to an empty Collection in the same turn) |
| H | publication: no descriptor read of a row it leaves as it was | `row-view.ts` (the identity guard), this record | result-array "reads none of a row" |
| I | `in` on a root row view: as an ordinary object for inherited, own and absent names; the view keeps the row's prototype, a null one included | `row-view.ts`, oracle-coverage (open site) | row-view "reserved name"; the two examples kept above |
| J | own accessor: refused where a signal would hold its value, the view left on its row; every other read served live | `row-view.ts`, oracle-coverage | row-view "accessor boundary" |
| K | Array row: its view follows a change, a shrink and a regrow for slots and length | `row-view.ts` | row-view "Array row" |
| L | non-enumerable field: followed by value readers and `hasOwn`, listed by `getOwnPropertyNames`, kept out of `Object.keys` | `row-view.ts`, oracle-coverage | row-view "hidden field" (2) |
| M | row view: a write, a deletion, a redefinition, a freeze and a new prototype refused, the row whole | `row-view.ts`, row-snapshot-oracle.ts | row-view "refuses a write …" |
| N | non-configurable field of the row: reported configurable by the view | `row-view.ts` | row-view "reports a fixed field as configurable" |
| O | read run during one row's update that updates another row: each view keeps its own new values | `row-view.ts` | row-view "update re-entrancy" |
| P | `update`: a plain read shows the new row before any flush, a reader re-runs on the next flush, the same row again wakes nobody | `row-view.ts` | row-view "serves a publication to a plain read at once" |
| Q | public type of each overload of `useLiveQuery`, the disabled callback included (a type oracle) | useLiveQuery.md, AGENTS.md | useLiveQuery.test-d |
| R | binding that may be `findOne`: `[]` while disabled, the row when enabled | contract.ts, `useLiveQuery.ts` | uLQ "keeps conditional findOne data empty" |
| S | superseded Collection that becomes ready late: it publishes nothing to the current rows, keyed state or status | contract.ts (no publication after supersession) | uLQ "does not resurrect state from a superseded collection" |
| T | grouped query: it follows its source's writes and keeps its groups in `state` under synthetic keys; a live query's Collection serves as a source | docs/guides/live-queries.md (groupBy) | uLQ "query a result collection with live updates" |
| U | join's keyed state under synthetic keys through an optimistic write: the temporary row shows, the permanent one replaces it, with no render holding neither | docs/guides/mutations.md (Handling Temporary IDs) | uLQ "optimistic state is dropped after commit" |
| V | disabled query: `collection` is `null` for a callback returning `null` or `undefined`, a Collection again once enabled | useLiveQuery.md, contract.ts | uLQ "Disabled queries" (2) |
| W | rows while the query is still loading: a filtered selection, one side of a join, the keyed state non-empty, `status` `loading` | docs/guides/live-queries.md (eager rendering) | uLQ "eager rendering during sync" (3) |
| X | field consumer of one row: it re-runs when that field changes; the other rows' consumers do not, in the document | oracle-coverage (fine-grained contract) | uLQ "Fine-grained reactivity" |
| Y | row inserted again after a delete: a `findOne` binding returns a row again | contract.ts | uLQ "reflect live updates, deletes, and inserts through findOne" |
| Z | supplied Collection replaced while its first load is in flight: the first change after the switch lands on the new rows | contract.ts | uLQ "resync first change after collection switch" |

What is asked of the maintainers: an allowance for these fifty-one, or approval
of the laws above, one by one, after which each example becomes a fixed
history or an observation of the oracle that owns it. `uLQ` is
`useLiveQuery.test.tsx`; the count per file is 26 there, 10 in
`row-view.test.tsx`, 7 in `result-array.test.tsx`, 4 in
`suspense-first-load-error.test.tsx` and one in each of
`initial-readiness-exposure.test.tsx`, `suspense-after-readiness.test.tsx`,
`useLiveQuery-row-shape.test.tsx` and `useLiveQuery.test-d.tsx`.

### Performance: the bar and the layers

The user set a bar for this round: Solid's mount as fast as Vue's and
Svelte's, all functionality kept. The measurements say where the time is, and
two comparisons carry the answer; neither is the answer without the other.

**Two comparisons, stated together.** *The same source form*, two adjacent
text expressions a row, which is what a user writes in all three frameworks:
Solid's compiler emits one text node and one render effect per expression,
and Vue's and Svelte's compilers join the two into one text node with one
update site. There this adapter is behind Vue and behind Svelte at 10,000 rows (the tables below), and so is Solid with no adapter at all: behind Vue by both measures and behind Svelte by the minimum. *The same compiled work*, the Solid row written as one expression: there the unchanged adapter is level with Vue within the variation between runs (0.7 ms ahead of Vue's minimum in the afternoon's run, 4.6 ms behind it, 8%, in the final one) and ahead of Svelte in every run. The adapter cannot change how
`babel-preset-solid` compiles a row; the overview now carries the advice that
follows (a row's fields read in one expression cost one render effect a row).
Every table names its row form.

**Method.** The harness of 2026-12-02 was rebuilt (one `div` a row reading
`id` and `text`; a Collection synced by hand; a mount timed until every
row is in the document and, after the clock, every row's text checked;
updates mark 1, 100 or 1,000 rows in one publication; 30 rounds after 3
warm-ups; headless Chromium 159, cross-origin isolated). Three things differ
from the last record and every number below is labelled for it: the four
adapters run **interleaved in one run** (the variant that goes first changes
every round), a Solid floor read 20.6 ms at 10:44 and 8.9 ms at 11:46 that morning and the gap looked like machine state until the calibration below showed that the two runs measured different floors, and the same pinned bundle read 58.73 and 67.58 in two runs six minutes apart that afternoon, so interleaving keeps every comparison inside one run;
the suite runs on **three reserved physical cores** (`bench.slice`, CPUs
10–15; the session is kept to CPUs 0–9 by `reserve-cpus.sh`, a runtime
drop-in), with the load average from `/proc/loadavg` written at the start
and the end; and the floors, the ablations and the microbenchmarks were
added. The user was at the desktop during the afternoon's runs below (load 2 to 5), so the absolute figures are higher than a quiet machine's; the final tables, in their own section, were taken under a heavier load; within one interleaved run the four adapters share that state. Not covered without
root: the compositor, Docker, kernel threads and interrupts; shared even
when pinned: the L3 cache, memory bandwidth and the chip's power budget.
With no benchmark running, CPUs 10–15 were about 2% busy or less and CPUs 0–9 between 3% and 13%. Pinned against unpinned on the same loaded desktop, the
pinned run was the faster one (Solid 48.61 against 65.25, React 36.79
against 43.98 ms, minimum, mount 10,000).

**The bar against the layers** (production, pinned, one interleaved run,
load 3.8 to 4.3; min / median ms; row form: two adjacent text expressions a
row as each framework's own compiler emits it, "Solid with no adapter" the
same template over the Collection's own rows):

| | Solid | Solid with no adapter | Vue 3.5 | Svelte 5.60 |
| --- | ---: | ---: | ---: | ---: |
| mount 1,000 | 5.36 / 6.88 | 4.48 / 5.60 | 4.06 / 5.57 | 3.98 / 5.44 |
| floor, mount 1,000 | 2.61 / 3.47 | 2.48 / 3.70 | 1.21 / 1.65 | 1.66 / 2.56 |
| mount 10,000 | 58.73 / 72.47 | 53.04 / 60.32 | 42.82 / 55.97 | 49.23 / 64.81 |
| floor, mount 10,000 | 22.62 / 25.67 | 21.83 / 25.21 | 8.04 / 9.49 | 17.38 / 22.37 |
| cost above the floor, 10,000 | 36.1 | 31.2 | 34.8 | 31.9 |

"Solid with no adapter" is an ablation for the measurement alone: the hook
hands `<For>` the Collection's own rows behind a plain array, no row view,
no signal, no proxy; it keeps none of the laws. Solid / Vue 1.37 by the
minimum and 1.29 by the median, Solid / Svelte 1.19 and 1.12; the ablation
against Vue 1.24 and 1.08, against Svelte 1.08 and 0.93.

**The floor is Solid's list primitive.** The same plain rows, each item
named by its row form, in one interleaved run (mount 10,000, min / median
ms): `<For>` with
two text bindings a row 21.87 / 24.64; `<For>` with one text expression a
row 10.21 / 11.51; a loop of `createElement` and `appendChild` 5.81 / 7.49;
one document fragment 4.70 / 6.26; Vue's `v-for` with two bindings 7.50 /
8.56; Svelte's `each` 16.83 / 20.05. The template is the same in every
column; what the compilers emit for it is not. Solid's keeps one text node
and one render effect per expression (`template("<div>: <!>")`, two `insert` calls).
Vue's joins the two into one text child, `toDisplayString(row.id) + ": " +`
`toDisplayString(row.text)`, set with `textContent`; Svelte's emits one text
node and one `template_effect` that calls `set_text` with one template
string. So the like-for-like floor is Solid's one-expression list, 10.21 /
11.51 against Vue's 7.50 / 8.56. On the two-expression row the second
expression costs 1.17 µs a row on top of the first's 0.44 µs, which carries
`<For>` and the template clone; Vue's whole `v-for` costs 0.75 µs a
row. That difference, 14 ms at 10,000 rows, is outside the adapter: Solid's
floor alone exceeds Vue's whole mount minus the share every adapter pays
Core.

**The floor calibrated.** Before that conclusion was kept, the floor was
treated as a possible fault of the harness, the build or the machine until
numbers said otherwise. Three readings of what looked like one floor were
20.6 ms at 10:44, 8.9 ms at 11:46 and 22.6 ms pinned, and the 8.9 was taken
for a quiet machine. It was another floor: the 11:46 bundle writes each row
as one text expression, the one measured today at 10.21. Run again, in one
pinned run, that bundle gives 9.77 / 13.23 against the two-expression floors
22.30 / 28.20 (Solid 2.0.5) and 20.88 / 25.66 (the 2.0.4 host). The readings
taken before that was known are the ones the tables below keep, labelled.

Builds and hosts (floors; row form: two adjacent text expressions a row as each framework's own compiler emits it, the Solid 1.9.20 line the same template as `babel-preset-solid` emits it; one interleaved pinned run, load 3.6 to 3.5; min / median ms):

| Floor | 10,000 rows | 1,000 rows |
| --- | ---: | ---: |
| Solid 2.0.5, esbuild | 20.59 / 23.82 | 2.65 / 3.70 |
| Solid 2.0.5 by `@solidjs/vite-plugin` through the Vite CLI, production | 20.89 / 24.75 | 2.63 / 3.64 |
| Solid with the 2.0.4 host | 20.66 / 24.44 | 2.71 / 3.89 |
| Solid 1.9.20, the same template as `babel-preset-solid` emits it | 18.31 / 20.81 | 2.27 / 2.84 |
| Vue 3.5.47, esbuild | 7.31 / 8.85 | 1.13 / 1.60 |
| Vue 3.5.47 by `@vitejs/plugin-vue` | 7.19 / 8.38 | 1.09 / 1.41 |
| Svelte 5.60, esbuild | 15.63 / 19.83 | 1.73 / 2.27 |
| Svelte 5.60 by `@sveltejs/vite-plugin-svelte` | 15.41 / 19.37 | 1.63 / 2.52 |

Machine state, browsers and the collector (Solid / Vue / Svelte floors; row form: two adjacent text expressions a row; 10,000 rows, min / median ms; one pinned run a row, load 2.4 to 6.5):

| | Solid | Vue | Svelte |
| --- | ---: | ---: | ---: |
| the suite's reservation, CPUs 10–15 | 20.59 / 23.82 | 7.31 / 8.85 | 15.63 / 19.83 |
| the gap check frozen for the run | 22.56 / 26.07 | 7.13 / 8.99 | 17.65 / 19.80 |
| four reserved cores (CPUs 8–15) | 21.33 / 24.78 | 7.05 / 8.62 | 15.67 / 21.00 |
| six reserved cores (CPUs 4–15) | 21.49 / 24.19 | 7.42 / 8.55 | 15.96 / 19.39 |
| all sixteen logical CPUs, none reserved | 22.94 / 26.69 | 7.27 / 9.91 | 16.80 / 23.51 |
| Chromium headless shell 158 | 20.37 / 22.56 | 6.90 / 8.00 | 14.14 / 17.55 |
| Chromium 158, not the shell | 21.20 / 23.15 | 7.63 / 8.65 | 15.50 / 19.26 |
| Chromium 159, not the shell | 23.76 / 30.53 | 7.83 / 11.42 | 18.65 / 26.30 |
| a 64 MB semi-space | 22.86 / 26.10 | 7.98 / 9.60 | 16.51 / 20.78 |
| `--predictable` | 24.20 / 31.41 | 7.55 / 10.46 | 18.83 / 26.87 |
| `--single-threaded` | 22.72 / 31.45 | 7.27 / 10.01 | 18.30 / 28.47 |
| no concurrent marking, parallel scavenge or concurrent recompilation | 22.66 / 35.72 | 7.85 / 12.21 | 19.49 / 31.55 |
| rows kept between rounds, against the same bundle torn down | 24.92 / 37.22 against 25.61 / 31.45 | 9.00 / 13.61 against 8.86 / 12.73 | |

No step moves Solid's two-expression floor under 18 ms, nor Vue's over 8 ms by the minimum (the rows-kept run, 8.86, excepted).
Instrumented, that floor makes two `createRenderEffect` and two `flatten` calls a
row and nothing else above 0.002. A CPU profile of the floor (unminified bundles, the 60 timed rounds, self time a round): Solid 6.1 ms in the collector against Vue's 1.3, 13.2 ms in `@solidjs/web` and `@solidjs/signals` against 6.7 in Vue's runtime, and 13.7 ms in `insertBefore`, `cloneNode` and `createTextNode` (a clone, two text nodes and three insertions a row) against 7.8 in Vue's `insertBefore` and `setElementText` (one insertion and one `textContent` a row), teardown excluded.

**The same compiled work: Solid's row as one expression against theirs.**
The same adapter with the row written `{row.id + ': ' + row.text}`, against
Vue and Svelte on their compiled forms of the two-expression row, which is
also one text node with one update site a row (one interleaved pinned run on
the loaded desktop, load 4.9 to 5.1; min / median ms; row forms: Solid one text expression a row, one bundle; Vue and Svelte one text node and one update site a row):

| | Solid, one expression | Vue 3.5 | Svelte 5.60 |
| --- | ---: | ---: | ---: |
| mount 1,000 | 3.13 / 4.22 | 4.01 / 4.73 | 3.68 / 4.78 |
| floor, mount 1,000 | 1.01 / 1.43 | 0.82 / 0.97 | 1.50 / 1.91 |
| mount 10,000 | 41.86 / 54.72 | 42.55 / 56.67 | 46.55 / 67.03 |
| floor, mount 10,000 | 9.99 / 12.28 | 7.06 / 8.78 | 15.92 / 21.06 |
| update 1 of 10,000 | 2.58 / 3.57 | 8.58 / 10.23 | 3.53 / 4.52 |
| update 1,000 of 10,000 | 10.69 / 13.96 | 21.91 / 26.80 | 10.66 / 13.96 |

Updates differ little between the row forms: in the final run 3.37 / 5.87 and 14.59 / 19.51 on the two-expression row against 3.16 / 5.27 and 14.49 / 20.37 on one expression. So, on the same compiled work, the adapter is within a millisecond of Vue's
minimum either way (the two bundles of that run read 41.86 and 43.45 against
42.55), ahead of its median (54.72 and 54.96 against 56.67) and ahead of
Svelte by both, and at 1,000 rows ahead of both; on the benchmark's two-expression row
the same adapter is 16 ms behind Vue by the minimum (the bar run) and Solid
with no adapter at all is 10 ms behind it (53.04 against 42.82). That is the
app's template. The adapter cannot change how `babel-preset-solid` compiles a
row, and the overview now says that a row's fields read in one expression
cost one render effect a row.

**What the adapter adds**, by ablation (another pinned interleaved run,
mount 10,000, min / median ms): the row view as it is 61.61 / 67.27; no
adapter at all 49.44 / 58.40; the row views behind a plain array 57.70 /
66.15; the views without their field signals behind the proxy 51.48 / 59.26;
raw rows behind the result proxy 49.90 / 60.02. So the 12.2 ms that run
charges to the adapter are, overlapping: the per-field signals about 10 ms,
the result-array proxy about 4, the row views about 2. In the bar run the
whole of it is 5.7 ms by the minimum. Microbenchmarks of
`@solidjs/signals` 2.0.5 on this machine: creating a signal 32 ns; a
signal's first tracked read inside a new render effect about 320 ns; two
render effects reading plain values 751 ns a row. A CPU profile with an
adapter frame on the stack accounts for 3.7% of a mount directly; the rest
of what the adapter adds is work its signals make the runtime do after the
read returns, and collection.

**What was tried and not taken.** K1, a row view with fewer allocations and
the same contract (the row's state carries the view's value and update; the
prototype set by the literal; field signals on a null-prototype object
instead of a Map): in a pinned pair 69.86 / 78.91 against 67.58 / 81.99, no
difference, as with the five candidates of 2026-12-02. Production sources
are unchanged.

**What a Svelte-like contract correction would buy.** `a98d8b326` made
Svelte's result array `$state.raw`: the rows are the Collection's own,
read-only, and a consumer updates when the array is replaced, so reactivity
is by row and not by field, as its changeset implies. The same design for
Solid is the ablation above: 5.7 ms less by the minimum and 12 ms by the
median at 10,000 rows, and still behind Vue by 10 ms. It would give up
identity by the live Collection's result key (#1825), a field's reader not
woken by another field, live getters and the reserved-field and descriptor
laws. It is measured and not built.

**Svelte's number.** Last round's table had Svelte at 349 / 420 ms. The four
bundles in the final tables say where it went: the hook before `a98d8b326`
mounts 10,000 rows in 320.74 / 371.46 ms on the 5.57.3 runtime and 350.80 /
407.68 ms on 5.60; the hook after it in 55.10 / 72.65 and 50.59 / 71.43. The
runtime counts for nothing here and the hook for 270 to 300 ms: last round's
figure was the old hook's, and it reproduces. A run earlier in the day had
read "the old adapter" at 37.54 / 44.63 ms; the runner serves whatever bundle
is in `dist/`, and that run had not built the old hook's, so its figure is
withdrawn. Nothing of that commit's technique transfers to Solid: its rows
are already the Collection's own behind one proxy each, and the adapter's own
code is under 4% of a mount.

**Main's Core performance commits, measured** (row form: two adjacent text expressions a row as each framework's compiler emits it; unpinned, sequential, before the reserved cores; the adapters from a worktree at `de29fda0e` with
`packages/db` and `packages/db-ivm` made identical to each step and
rebuilt; production, 30 rounds; min / median ms):

| `packages/db` at | Solid mount 10,000 | React mount 10,000 | Vue mount 10,000 | Solid update 1 of 10,000 |
| --- | ---: | ---: | ---: | ---: |
| `eac952d18` | 47.64 / 55.27 | 29.66 / 34.21 | 34.02 / 38.98 | 1.88 / 2.36 |
| `191f411cd` | 47.19 / 54.89 | | | 2.01 / 2.18 |
| `afa53c04a` | 46.70 / 56.18 | | | 1.97 / 2.40 |
| `32f927878` | 48.19 / 56.46 | | | 1.95 / 2.34 |
| `876fb8772` | 46.85 / 56.96 | 31.02 / 34.75 | 32.20 / 36.62 | 1.87 / 2.10 |

Every difference is inside the noise: this benchmark's query, a select over
one hand-synced Collection, is not on the paths those commits changed.


### The example

The todo example was driven in a real browser on the built packages of
`f56df1ecd`: Postgres, Electric and TrailBase from the example's compose
file (three containers, all healthy), `db:push`, the dev server on
`127.0.0.1:3177`. On each of `/query`, `/electric` and `/trailbase`,
24 steps in all: reveal under `<Loading>` (the fallback gone and the input
there), an insert shows its row and raises the counter, a toggle strikes the
row and lowers it, a config row changes the background and the title colour
(red, then green; the title yellow, then purple, by the app's rule), a
delete removes the row, leaving and returning shows the rows at once, and
neither a page error nor a console error. TrailBase carried no seed rows,
so its counter was checked from 0.

### Gap report of 2026-12-16

Two runs of the gap check on `src/row-view.ts` and `src/useLiveQuery.ts`
(seed 20261202, eight contexts, `--ordinary`): **before** the round's
changes to what observes production, on `de73c68e2` (run `c6e7b307b200`, 95
minutes), and **after** them, on `61f927ac3` (run `94eb002b0e1e`). Between the two the
production code is the same: `row-view.ts` byte for byte, `useLiveQuery.ts`
in one doc comment. What changed is what observes it: the persisted demand
coverage witness became an `oracleProperty`, eight examples left `useLiveQuery.test.tsx`,
and the Solid driver's cut took its present name. The reports are compared by stable mutant key.

| | before | after |
| --- | ---: | ---: |
| mutants | 355 | 355 |
| killed by a law | 208 | 213 |
| gaps | 147 | 142 |
| survived | 94 | 86 |
| crashed production | 3 | 13 |
| unreached | 50 | 43 |
| gaps rejected by ordinary examples | 70 | 55 |

By source. `src/row-view.ts`, before: 134 mutants, 88 killed by a law, 46 gaps (24 survived, 1 crashed, 21 unreached), 21 of the gaps rejected by ordinary examples; after:
134 mutants, 88 killed by a law, 46 gaps (24 survived, 1 crashed, 21 unreached), 21 of the gaps rejected by ordinary examples. `src/useLiveQuery.ts`, before: 221 mutants, 120 killed by a law, 101 gaps (70 survived, 2 crashed, 29 unreached), 49 of the gaps rejected by ordinary examples; after: 221 mutants, 125 killed by a law, 96 gaps (62 survived, 12 crashed, 22 unreached), 34 of the gaps rejected by ordinary examples.

**Shared keys 355: 208 killed on both, 0 killed before and not after, 5
killed after and not before;** \1\n\nEighteen mutants changed class between the runs. Five that ordinary\nexamples alone rejected are now killed by the new law, `persisted demand\ncoverage`: one in `gatedData` (its readiness call dropped) and four in the\nhook's body (the early-return condition negated or forced, the awaited\npreload dropped, `current` made `undefined`). Ten that ordinary examples\nalone rejected now crash under that oracle's driver, which refuses a\nboundary that shows neither the fallback nor the rows: still gaps, of the\ncrashed class, no longer credited to examples. Three that no test reached\nare now reached by its histories and survive. No mutant killed by a law\nbefore is un-killed after.

Kills per law, before and after (a mutant may be credited to more than one
law):

| Law | before | after |
| --- | ---: | ---: |
| `retention policy` | 85 | 85 |
| `unnamed (the scenarios of the shared suite)` | 75 | 75 |
| `solid.row-materialization` | 42 | 42 |
| `pooled rows` | 38 | 38 |
| `solid.descriptor-visibility` | 10 | 10 |
| `no publication after unmount` | 9 | 9 |
| `solid.callable-fields` | 9 | 9 |
| `solid.reserved-fields` | 5 | 5 |
| `release` | 3 | 3 |
| `current query projection` | 2 | 2 |
| `independent peer page` | 2 | 2 |
| `pool option boundary` | 1 | 1 |
| `persisted demand coverage` | 0 | 5 |

Against the last round's run (`91b4a1df1400` on `de29fda0e`: 356 mutants,
115 killed by a law, 241 gaps) the kills are up by 98 and the gaps down by
99. The difference is the conformance oracle files that `main` registered
in `f92b7828d` and `0b539501b` and that now run through this branch's
driver: the laws above from `retention policy` down, which credited no kill
last round. The gaps that remain are the ones this record has listed for a
maintainer decision all along (Remaining work): the shape of a row's state,
the sites only examples reach, and the body of the hook.

Run files: `/tmp/opencode/rb3/gap/before/` and `/tmp/opencode/rb3/gap/after/`
(`report/summary.md` and `report/results.jsonl` in each); the before run's
head is `de73c68e2`, the after run's `61f927ac3`; both fingerprints are in
each directory's `sources.txt`.

### The final tables

The run on the head's build (`61f927ac3`; production sources unchanged since
the bar run), pinned to CPUs 10–15, interleaved, the gap check frozen for
its four minutes, on a desktop in heavy use: load 8.1 to 13.3 and the chip at
95 °C from start to end (the operating limit AMD rates this chip at). The
reserved cores are isolated in scheduling, not in the chip's power and
thermal budget, so the 10,000-row mounts sit 31 to 45% above the
afternoon's by the minimum (43 to 62% by the median), the floors 13 to 22%
and the rest less evenly; within the run the adapters share that state. Each heading names its row form. Min / median ms, 30 rounds after 3
warm-ups.

**Production.** Row form: two adjacent text expressions a row, as each
framework's own compiler emits it; Solid's second column is the same adapter
with the row as one text expression.

| | Solid, two expressions | Solid, one expression | React 19.3 | Vue 3.5 | Svelte 5.60 |
| --- | ---: | ---: | ---: | ---: | ---: |
| mount 1,000 | 5.32 / 7.01 | 3.78 / 5.06 | 3.77 / 5.28 | 4.21 / 5.95 | 4.79 / 5.80 |
| floor, mount 1,000 | 2.31 / 3.79 | 1.08 / 1.71 | 1.65 / 2.75 | 0.95 / 1.44 | 1.68 / 2.32 |
| cost above the floor, per row | 3.01 µs | 2.71 µs | 2.12 µs | 3.26 µs | 3.11 µs |
| mount 10,000 | 85.31 / 103.37 | 62.17 / 82.00 | 54.52 / 77.84 | 57.55 / 81.38 | 69.06 / 104.22 |
| floor, mount 10,000 | 25.52 / 33.12 | 13.06 / 15.45 | 18.16 / 25.02 | 9.38 / 12.58 | 21.11 / 28.67 |
| cost above the floor, per row | 5.98 µs | 4.91 µs | 3.64 µs | 4.82 µs | 4.80 µs |
| update 1 of 1,000 | 0.59 / 1.02 | 0.59 / 1.01 | 1.05 / 1.83 | 1.23 / 1.83 | 0.58 / 1.06 |
| update 100 of 1,000 | 1.53 / 2.45 | 1.52 / 2.08 | 1.66 / 2.61 | 2.30 / 3.39 | 1.45 / 2.58 |
| update 1,000 of 1,000 | 7.04 / 10.18 | 6.99 / 10.03 | 5.86 / 10.41 | 7.67 / 12.87 | 6.22 / 10.60 |
| update 1 of 10,000 | 3.37 / 5.87 | 3.16 / 5.27 | 6.37 / 10.50 | 9.69 / 14.55 | 7.44 / 10.58 |
| update 100 of 10,000 | 4.19 / 5.95 | 4.13 / 5.52 | 7.67 / 14.23 | 18.33 / 20.83 | 4.23 / 6.54 |
| update 1,000 of 10,000 | 14.59 / 19.51 | 14.49 / 20.37 | 17.06 / 22.26 | 30.17 / 37.22 | 16.07 / 20.87 |

**Production, the layers.** Row form: two adjacent text expressions a row;
"Solid with no adapter" is the ablation of the bar run, mounted from its own
bundle in a second pass of the same run.

| | Solid | Solid with no adapter | Vue 3.5 | Svelte 5.60 |
| --- | ---: | ---: | ---: | ---: |
| mount 1,000 | 7.07 / 10.13 | 5.16 / 8.92 | 5.67 / 8.13 | 5.59 / 7.95 |
| mount 10,000 | 89.41 / 116.45 | 69.77 / 97.84 | 62.75 / 93.44 | 65.09 / 111.80 |

**Development.** Row form: two adjacent text expressions a row.

| | Solid 2.0.5 | React 19.3 | Vue 3.5 | Svelte 5.60 |
| --- | ---: | ---: | ---: | ---: |
| mount 1,000 | 6.97 / 9.02 | 18.13 / 21.13 | 4.33 / 5.74 | 78.69 / 84.14 |
| floor, mount 1,000 | 3.52 / 7.28 | 9.25 / 23.96 | 1.22 / 2.27 | 2.09 / 4.05 |
| cost above the floor, per row | 3.46 µs | 8.88 µs | 3.10 µs | 76.59 µs |
| mount 10,000 | 94.68 / 122.45 | 103.13 / 261.96 | 56.96 / 78.39 | 938.95 / 1025.97 |
| floor, mount 10,000 | 40.56 / 51.76 | 74.74 / 103.25 | 10.84 / 15.15 | 20.03 / 30.05 |
| cost above the floor, per row | 5.41 µs | 2.84 µs | 4.61 µs | 91.89 µs |
| update 1 of 1,000 | 0.83 / 1.28 | 10.68 / 22.52 | 1.69 / 2.72 | 0.64 / 1.10 |
| update 100 of 1,000 | 2.37 / 3.47 | 11.03 / 18.16 | 3.00 / 4.65 | 1.87 / 2.91 |
| update 1,000 of 1,000 | 9.36 / 16.60 | 20.55 / 40.80 | 10.62 / 15.67 | 9.43 / 13.97 |
| update 1 of 10,000 | 4.66 / 6.52 | 77.89 / 119.73 | 11.84 / 19.98 | 3.86 / 8.31 |
| update 100 of 10,000 | 4.10 / 8.41 | 71.28 / 125.92 | 17.94 / 28.59 | 4.98 / 10.18 |
| update 1,000 of 10,000 | 14.93 / 25.79 | 75.36 / 106.56 | 29.00 / 40.26 | 14.58 / 24.74 |

**Svelte's four bundles** (production, mounts; row form: two adjacent text
expressions a row as Svelte's compiler emits it): the hook before and after
`a98d8b326` on the runtime before and after it.

| | old hook, old runtime | new hook, old runtime | old hook, new runtime | new hook, new runtime |
| --- | ---: | ---: | ---: | ---: |
| mount 1,000 | 9.98 / 14.50 | 4.29 / 6.72 | 9.72 / 15.64 | 4.63 / 7.15 |
| mount 10,000 | 320.74 / 371.46 | 55.10 / 72.65 | 350.80 / 407.68 | 50.59 / 71.43 |

**Read together.** On the same source form, two adjacent text expressions a
row, Solid mounts 10,000 rows in 85.31 / 103.37, Vue in 57.55 / 81.38 and Svelte in 69.06 / 104.22: Solid
behind Vue by 27.76 ms (minimum) and behind Vue by 21.99 ms (median), behind Svelte by 16.25 ms (minimum) and ahead of Svelte by 0.85 ms (median). Solid with no adapter at all mounts in 69.77 / 97.84 against Vue's 62.75 / 93.44
and Svelte's 65.09 / 111.80 in that pass: behind Vue by 7.03 ms (minimum) and behind Vue by 4.41 ms (median), behind Svelte by 4.68 ms (minimum) and ahead of Svelte by 13.95 ms (median). On the same compiled work,
the Solid row as one expression, the unchanged adapter mounts in 62.17 / 82.00: behind Vue by 4.62 ms (minimum) and behind Vue by 0.62 ms (median),
its minimum 8.0% above Vue's, and ahead of Svelte by 6.89 ms (minimum) and ahead of Svelte by 22.23 ms (median); at 1,000 rows 3.78 / 5.06 against Vue's 4.21 / 5.95
and Svelte's 4.79 / 5.80, ahead of Vue by 0.43 ms (minimum) and ahead of Vue by 0.90 ms (median), ahead of Svelte by 1.00 ms (minimum) and ahead of Svelte by 0.74 ms (median). On the two-expression row at 10,000,
Solid's two forms are the fastest of the five at 1 row (Solid 3.37 / 5.87, Solid one expression 3.16 / 5.27, React 6.37 / 10.50, Vue 9.69 / 14.55, Svelte 7.44 / 10.58) and at 100
(Solid 4.19 / 5.95, Solid one expression 4.13 / 5.52, React 7.67 / 14.23, Vue 18.33 / 20.83, Svelte 4.23 / 6.54), and at 1,000 rows read 14.59 / 19.51 and 14.49 / 20.37 against React's 17.06 / 22.26, Vue's
30.17 / 37.22 and Svelte's 16.07 / 20.87. The two-expression row's Solid mount is
59.8 ms above its floor and the one-expression row's 49.1 ms above its own.

**Development builds are not comparable across frameworks.** Solid's
development runtime has a floor 1.59× its production floor at 10,000 rows
(40.56 against 25.52); React's 4.11×, Vue's 1.16×, Svelte's 0.95×. The cost
above the floor, per row: Solid 5.41 µs, React 2.84 µs, Vue 4.61 µs, Svelte
91.89 µs.

The user asked for the suite to run on the reserved cores without waiting for a quieter desktop, and for one check of a cooler run at the round's pause: at 23:03, with every job of this round stopped, the chip read 74.6 °C and 89.0 °C a minute later and CPUs 0–9 were 29% busy, so no second run was made and this table is the final one.

### Reviews of 2026-12-16

Reviews ran on the trimmed branch; every finding was probed before it was
taken. The suite on the head that carries their fixes (`61f927ac3`): 882 tests
in 12 files, no type errors, 100% of statements, branches and functions;
prettier, eslint, `agent-lint-feedback --all`, the run-count budgets and the
registration exceptions clean; the unit-test ratchet reports 51 registrations
(by the decision above). Production sources are unchanged: `row-view.ts` at
`9ddd977c…`, `useLiveQuery.ts` changed in one doc comment.

**The behaviour review** (a fresh session on `d2bf893de` and `f56df1ecd`; probes
through the public hook, and mutants of the hook run against the suite and
the pooling oracle): APPROVE. Every removal holds: each assertion of each
removed example is observed by a named scenario or law at the same cut. Two
of its mutants survive every settled-cut check and are killed only at the
turn after the flush (`recompile-drops-stale-keys` and `pooling.group-switch`):
stale keys dropped one microtask late, and array slots replaced one
microtask late. A switch from a non-empty selection to an empty one, which a
removed example exercised, is not a declared state of the pooling oracle;
measured with an instrumented driver, 8 of 77 parameter changes in the
`group-switch` run make it. Its findings, all taken:

- The message of `f56df1ecd` cites this record's ratchet section, which was
  not yet in the tree. It lands in the commit that carries this section.
- The gate's placement rule was incomplete. During the first load a read
  outside every boundary defers the mount of the whole root
  (`ASYNC_OUTSIDE_LOADING_BOUNDARY`), so nothing else on the page renders
  either. The overview, the changeset and the `loaded` doc comment now say
  that the read belongs under `<Loading>` until the first load has settled.
- This record described the body-read loop as 2.0.4's mechanism. On a
  development build of 2.0.5 a direct body read fails the mount at once
  (`PENDING_ASYNC_UNTRACKED_READ`), and one through `isPending` in the body
  still loops. Both documents now say so.
- The new oracle's unreachable premise reported "more than one request" for
  an assertion of at least one. The premise is gone: the contract already
  throws when no load was forwarded.
- `recordData` keeps a cursor as its `whereFrom` alone; its comment names
  the exception and what a window history would need.
- The driver's cut was labelled "synchronous reactive propagation". It is
  now named as it runs: a flush before a later task.

What that review could not show: it did not re-measure coverage (the suite
above does); the direct body read was probed on the development build only;
no test reads `'crashed'` from `result.collection.status` since the removal
(the `status` flag is read, at `suite.ts:1504–1534`); and no law observes
that the surviving row is already in `state` in the turn after a flush that
narrows the parameters.

**The oracle review** (of `d2bf893de`): REQUEST CHANGES; every finding is addressed in `61f927ac3`: the declared states were the history ids, entered
unconditionally; a calibration chosen by label alone could pass untested; a
missing checkpoint was not a violation; a boundary that showed neither the
fallback nor the rows was not a driver error; two `try/finally` blocks; the
console silenced by spies; an unreachable rule with the wrong expectation
text; limits that did not say what the two checkpoints cannot tell apart;
and a statement that left out a demand nobody loaded. One removal it judged
unjustified, "clears data immediately when switching to an already-ready
empty collection", is restored.

**The performance and weight review** was not run again: production sources
are unchanged since last round's, and last round's review of them stands.

## Remaining work

- A maintainer decision on nested copies against references (above).
- An allowance, or laws, for the gaps neither a law nor an example rejects
  (above): the shape of a row's state, the untracked read that creates
  nothing, the updater form's branch, and the body of the hook.
- Laws, or an allowance, for the four sites only examples reach: an Array as
  the row itself, `in` on a root row view, the read-only view, and the own
  accessor refused where a signal would hold its value.
- Invalid mutants reported to the tool's maintainers with their keys (above).
- The cost of the identity guard in `update`, which one example observes and
  no law does (`result-array.test.tsx`, the descriptor reads of an untouched
  row).
- A design question from the behaviour review: while a changed input's new
  Collection loads, the gate preloads the source Collection, so an on-demand
  source slow to `markReady` holds the rows from before the change longer
  than a settled subset request would require.
- For a materializer written anew, no mutant-by-mutant comparison with the
  row store exists under the current tool build; the survivors are listed in
  the report.
- The 51 registrations the unit-test ratchet reports on this branch: the laws
  proposed above, or an allowance.
- The performance bar on the two-expression row is outside the adapter; the
  overview's tip (a row's fields in one expression) is the answer the package
  can give, and a maintainer may want it placed elsewhere or dropped.
- A measured proposal, not built, for the maintainers: a Svelte-like raw-row
  contract (the rows are the Collection's own behind the result array alone,
  reactive by row and not by field). It buys 5.7 ms by the minimum and 12 ms
  by the median at 10,000 rows (the bar run); it gives up the view's stable
  identity by the live Collection's result key (#1825) and live getters on a
  reference held across publications, and with them the per-field laws. The two-expression row would stay behind Vue and Svelte with no adapter at all, so it is not that row's answer.
- A declared state for a switch to an empty selection in the pooling oracle
  (8 of 77 parameter changes in one run, above).
- Whether `recordData` should copy a cursor whole, functions removed, as the
  contract's `plainLoadSnapshot` does, before a window history joins the
  persisted coverage oracle.
- A quieter, cooler run of the final tables: the afternoon's runs were taken with the desktop in use (load 2 to 7) and the final one under load 8 to 13 at 95 °C. The one check at the round's pause found the chip climbing through 89 °C and the desktop's CPUs 29% busy, so it was not repeated.
