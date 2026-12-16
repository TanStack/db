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
a return value no caller read. The gap report's final scan is of `2e2f1adde`. Three of the
examples the mutant table names were added in `07bb3392f`, which changes no
production source; the branch was rebased onto `main` on 2026-12-02 without a
change to either file until `0681cdf3b`.

| Reviewed source | SHA-256 |
| --- | --- |
| `packages/solid-db/src/row-view.ts` | `9ddd977cd954f80c61ecd95d704eb9ec94bfd407a7532c8677be7a5adcc7af14` |
| `packages/solid-db/src/useLiveQuery.ts` | `40461a930a04e3acff536a2c6eb5e1c65e08ea51fe42172a54b410f1fa00fc8e` |

The host is `solid-js` 2.0.4 with `@solidjs/signals` 2.0.4, on `main`
`eac952d18`, with Vitest 5.1.0, `oracleProperty` and `oracle-gaps` from
`@tanstack/oracles` `b3dbde0`. The reports below were made on 2026-12-02 with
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
