# Core indexed snapshot oracle review, 2026-11-30

Reviewed commit: `57447b0735c5f236e9661ade1a1eb553b9f9c61e`, PR
[#2502](https://github.com/TanStack/db/pull/2502). This follow-up changes tests
and contract documentation only. It extends the cursor and WHERE publication
owners; it adds no oracle owner and changes no production code.

## Laws and repair location

These are enforcement repairs to adopted laws, with no product-law decision
required:

- `Collection.currentStateAsChanges` returns the requested stable ordered
  prefix, including an empty prefix for limit zero. It evaluates the authored
  ordering path. Its stable leading field is read at most once per input row
  per snapshot, including when extraction is lazy. Authority: the Collection
  snapshot contract, stable sorting, and the existing #2491 work target.
- A filtered subscriber receives insert on entry, update for a changed retained
  member, and delete on exit. Current snapshots return the TRUE rows at each
  source-transaction checkpoint. Authority: the existing subscription contract,
  the public current-snapshot API, and SQL three-valued WHERE semantics.
- A B-tree comparator group does not broaden exact WHERE equality. Authority:
  the existing exact-membership law of the index and WHERE owners. The public
  Collection receiver must preserve that distinction when it borrows a bucket.
- A calibration needs rejection at its semantic comparison. An unrelated driver
  failure is an error, not evidence that the check detected its wrong answer.
  Authority: ORC-006 and the oracle framework's driver/error distinction.

The independent nullable tuple comparison and Kleene evaluator remain the
reference computations. Callback expectations now add the difference between
previous and next independent membership, plus accepted changed keys. The
model neither reads production callbacks to predict their types nor imports
production filtering helpers. Message order between independent keys remains
free; duplicate messages remain observable. Payload and previous-value fidelity
are outside this follow-up's evidence.

The model-output extension triggered the design-grammar check. A separate
callback-protocol checker and a before/after membership difference were
considered. The latter directly predicts entry, retention and exit while
reusing the existing independent membership. No existing semantic rule,
observation, generated run budget, fixed seed or fixed regression was removed.
The history mappings now accept their constructed values without their original
fast-check generation context. Adding `A` preserves the original A/a witness
inside the generated value domain.

## Finding ledger

All eight review findings are confirmed and `fixed-now`. Their distinct claims
remain separate even where they share a repair.

| ID | Original weakness and cause | Repair and lasting value |
| --- | --- | --- |
| G1 | Local snapshots requested only limits 1, 2, 4 and undefined; zero-as-unbounded survived. | Add zero to every local snapshot history and bind a zero-as-unbounded calibration. The same tuple model still judges neighboring nonzero and full snapshots. |
| G2 | Prose claimed a fixed empty-cursor history that did not exist; the current helper cannot judge that out-of-domain case. | Correct the prose to state that empty cursor boundaries are outside the current width grammars. No empty-boundary law or production change is inferred from the inaccurate sentence. |
| I1 | The unused root `column0` duplicated the nested leading getter, so reading the wrong path preserved both order and the upper read bound. | Omit the redundant leading alias, construct distinct leading values, retain the shrunk wrong-path history and bind a wrong-path calibration. Lazy zero-read rows remain legal. |
| I2 | `acceptRejection` converted any caught Error into a claimed semantic calibration rejection. | Remove the catch-all wrappers and bind legacy calibrations to explicit histories. A separate injected builder-error control now fails with its original cause. |
| W1 | Visible-key Sets erased the difference between insert and update, as well as duplicate deliveries. | Retain callback key/type messages and compare their multiplicity against independent before/after membership and changed keys. Keep the original entering-update history. |
| W2 | Direct and eligible optimized-only snapshots ran only after subscription, so they never judged changed buckets. | Observe both paths after every accepted source transaction, through the same membership model. A stale-snapshot calibration and stale-bucket source mutant fail. |
| W3 | The new index paths had no required generated reach. Sampled bucket reads were not an enforced minimum. | Construct randomized matching/nonmatching conjunctions that exchange members before snapshots; declare one state per receiving path. Bind four omitted-state calibrations. |
| B1 | Direct comparator-group tests did not receive an exact bucket through public AND snapshots; the WHERE driver used only default comparators. | Run every history with a fourth built-in BTreeIndex path whose custom comparator groups all non-null values. Exact-unequal values and their membership exchanges distinguish exact buckets from whole groups. Retain the A/a history and reject comparator-peer leakage. |

Causal families and nearby passing cases are generated together. Cursor histories
retain full ties and distinct leading values across nullable terms and widths.
WHERE constructions derive a literal from generated source values, put one row
inside and one outside its equality conjunction, exchange their membership in
one transaction, and retain generated extra rows and bounded later transactions.
The same driver continues to exercise inserts, deletes, key reuse, retained
updates, noninitial subscribers and independent peer filters.

## Evidence

There is no production RED result to claim: the extended oracles pass against
the unchanged reviewed implementation. The review found weaknesses in the
instruments, demonstrated by wrong implementations that their old checks
accepted. The repaired checks reject those wrong implementations.

Before repair, the reviewers demonstrated:

- G1's zero-as-unbounded source mutant passed all 64 cursor tests. Adding only
  the missing width produced 12 failures at the zero-prefix comparison.
- I1's wrong-path mutant passed all 64 cursor tests despite 16,696 intercepted
  reads. Decoupling the redundant field produced ordering failures, including
  the retained two-term nullable history.
- I2's unrelated builder error passed all four selected calibrations and the
  complete 64-test cursor suite. Removing the relabeling preserved that error.
- W1's final-delivery insert-to-update mutant passed all 15 WHERE tests despite
  1,947 malformed deliveries. A different earlier branch mutant had zero
  relevant hits and supplies no evidence.
- W2's stale-bucket mutant had no stale reuses under the old observer. Adding
  post-write snapshots kept clean production green and produced three failing
  tests with 476 stale reuses. This is a missing checkpoint, not a reached wrong
  answer accepted by the old comparison.
- B1's whole-comparator-group mutant passed all 591 tests in the three reviewed
  cursor/WHERE/index files. A public Collection probe separated exact A/a
  membership under a custom comparator.

Final source-mutant runs use isolated Vite transforms, one at a time, with no
tracked production edit. Each runs the two repaired owners (105 tests):

| Mutant | Failing / passing tests | Decisive comparison |
| --- | --- | --- |
| Zero limit becomes unlimited | 19 / 86 | `expectLocalTupleOrder at limit 0`: four keys versus empty prefix |
| Nested leading path redirects to missing root alias | 10 / 95 | Local ordered prefix differs from independent tuple order |
| Entering insert is labeled update | 18 / 87 | Callback key/type messages differ while membership can agree |
| Exact bucket returns the comparator group | 10 / 95 | Custom-comparator BTree Collection snapshot has extra keys |
| First equality bucket is copied and reused after writes | 12 / 93 | Post-write BTree snapshots have stale membership |

These counts include dependent calibration/determinism tests; they are not
counts of independent defects. Every listed mutant has a semantic assertion
failure. The corrected stale-cache mutant copies `current.keys()` into a Set,
which works for both supported bucket representations. An earlier scratch
version assumed every bucket was a Map and could throw. Its run is discarded;
the corrected result above has no TypeError.

The separate error-fidelity control injects a plain builder error into the four
constant-true calibrations. All four fail as driver errors with
`injected unrelated builder failure` retained as the cause. This expected
failure is not credited as a semantic mutant kill.

Both fixed-seed and random campaigns reach each required WHERE receiving state
in five constructed histories: scan, BasicIndex, BTreeIndex and custom
comparator-group BTreeIndex. Unconstrained generated histories need not reach
this rare crossing. Each cursor width grammar also retains five constructed
full ties and five constructed distinct-leading histories per campaign.
Missing-state calibrations reject suppression of each WHERE state.

Validation from the repository worktree:

```sh
pnpm --filter @tanstack/db exec vitest run \
  tests/cursor-oracle.property.test.ts \
  tests/query/where-predicate-publication-oracle.property.test.ts \
  tests/query/where-predicate-publication-model.test.ts \
  tests/query/where-predicate-publication.test.ts \
  tests/index-update-oracle.property.test.ts \
  --coverage.enabled=false --typecheck.enabled=false
pnpm --filter @tanstack/db exec tsc --noEmit -p tsconfig.test.json --pretty false
pnpm lint:changed
git diff --check
```

The test run passes 623 tests in five files. Typechecking and changed-file lint
pass. Test and documentation growth is separate from shipped code weight:
production is unchanged by this follow-up, so its gzip/Brotli delta is zero.

Local experiment artifacts are `/tmp/2502-evaluate-final-green.log`,
`/tmp/2502-evaluate-typecheck.log`, `/tmp/2502-evaluate-lint-final.log`,
`/tmp/2502-evaluate-mutants/review.json`, the per-mutant
`/tmp/2502-evaluate-review-*.config.mts` and logs, and
`/tmp/2502-evaluate-error-control.log`. The corrected stale run is
`/tmp/2502-evaluate-review-stale-bucket-corrected.log`.
The append-only raw-review ledger is retained outside the repository at
`/tmp/2502-parallel-oracle-review-ledger.md`.

## Gap-runner baseline repair

The original selected gap run was provisional: its instrumented WHERE baseline
failed before mutation with `Cannot read properties of undefined (reading
'add')`. The cursor baseline and normal Vitest passed. The old reports remain
at `/tmp/2502-evaluate-gap-{final,diagnostic}` and are not mutation evidence.

The cause was the framework's `value-undefined` instrumentation of a call used
as a receiver through a TypeScript non-null assertion:

```ts
group.buckets?.get(exact)!.add(key)
```

Its wrapper ended the optional chain before `.add`, introducing a throw when
`buckets` was absent. The repair follows a call through expression wrappers
before deciding whether the call is a receiver or callee. It preserves the
original source text, including parentheses that can legally end a chain.
The upstream framework owner now generates wrapper depth, wrapper kind and
property/element/call/method continuations. Its original-source execution is
independent of the instrumenter's AST decisions. Nullish receivers establish
the failure; present receivers and parenthesized forms are nearby controls.

The framework fixes are [upstream in TanStack/oracles#308](https://github.com/TanStack/oracles/pull/308)
and carried here as a pnpm patch on the existing oracle-tool version. No package version, production source or product expectation changes.
The committed lockfile records the patch hash, and a frozen install applies it.
The config and five authored mutants now live in this repository, so this
command needs no scratch files or separate framework checkout:

```sh
pnpm gap-report --package packages/db \
  --source src/collection/change-events.ts,src/indexes/btree-index.ts \
  --config vitest.index-scans.config.ts \
  --mutants scripts/oracle-mutants/core-index-scans \
  --only authored:review-zero-limit,authored:review-wrong-leading-path,authored:review-entering-update,authored:review-comparator-group,authored:review-stale-bucket \
  --contexts 2 --diff-base HEAD --seed 44500301 \
  --out /tmp/core-index-scans-gap-report
```

Final installed-tool result: both instrumented baselines pass (76 cursor and
29 WHERE tests), no nondeterministic tests, five authored mutants killed on
reproducible routes, zero crashes, zero unowned warnings and zero gaps. This
closes the selected review-mutant audit and its baseline blocker. It remains a
selected five-mutant audit, not an exhaustive generated-mutant search.
The final executed report is `/tmp/2502-gap-installed-final/summary.md` with structured
results beside it. The normal five-file run still passes all 623 tests.

The broader framework validation also found quadratic reach-list copying after
its 33,406-test baseline passed. The tool now appends to fresh internal lists.
Its existing classification oracle passes 282 tests before and after, and kills
a mutant that drops earlier reaching tests. A supplemental 2,000-row/four-site
probe reduces measured array-element iteration from 8,010,000 to 14,000 while
retaining every key. This is a deterministic work measurement, not an elapsed
DB performance claim. The dependency patch includes both framework fixes.

## Loss audit and reviewer assessment

Raw findings: eight. Dispositions: eight `fixed-now`; zero `confirmed-open`,
`stale`, `refuted`, `accepted-design`, `design-decision` or `duplicate` findings.
The separate gap-runner evidence problem is repaired and the selected audit passes. No product-law decision
or maintainer allowance was used to close a finding.

The raw reviews also examined these hypotheses without promoting them to bugs:

- Cursor row counts and third distinct tuples are bounded, but no same-path
  mutant was shown to require those dimensions. Partial-width undefined fields
  remain coherent with the declared nullable domain.
- Public Collection iteration order is a valid premise for stable sorting; it
  does not prove Collection membership. The tuple model does not import the
  production comparator. The framework's five constructed bases were verified.
- Full-tail ordering and per-row read checks were already repaired. Zero reads
  remain valid under an upper bound. Key-only cursor observations claim neither
  value fidelity nor provider continuation.
- Shared cleanup and assertion adapters preserve primary failures; the defect
  was the local catch-all, not those helpers. No new copied-model or reach
  defect was established by the cursor integrity review.
- WHERE key sorting intentionally leaves order free. Current generated string
  keys do not introduce the numeric/string collision that `String(key)` could
  hide in a different grammar. Payload fidelity remains an adjacent test idea,
  without a demonstrated current production defect.
- IN, ranges, multiple indexed fields, nested paths and custom index overrides
  remain portfolio limits or later investigations, not findings proven by this
  review. Controlled-source evidence makes no real-provider scheduling claim.
- The public snapshot-array aliasing probe passed. An internal optimizer Set's
  mutation guarantee was not established. The built-in/subclass override guard
  was inspected without a failing witness; custom comparators remain eligible.
- Reverse range dispatch matches the removed mapping. This review did not
  complete a mutation audit of that separate boundary. Stateful getters and
  other value types remain outside the cursor claim.

All four reviewers supplied useful, bounded findings. The grammar reviewer
separated false coverage prose from a production defect and discarded a
cache-contaminated experiment. The integrity reviewer reached the wrong-path
mutation and isolated false calibration evidence. The WHERE reviewer separated
an unreached stale path from a reached wrong event. The boundary reviewer found
the missing direct-index/public-receiver crossing. Accuracy, depth and fix
quality support using all four again for oracle review. Their proposals were
small extensions to existing owners, with explicit finite limits.

This record establishes the eight repairs and their targeted controls. Whole-PR
readiness remains unproven by this record: this is a selected mutation audit
and a five-file local test run. CI judges the pushed follow-up independently.
