# TopK comparator row-admission boundary

## Law delta and authority

Decision API-ROW-REENTRY-1 by Kyle Mathews (GitHub KyleAMathews), 2026-12-02:
calling the same TopK operator's public `processElement` from its comparator
throws synchronously before changing row state or the supplied result.
Registered comparator-triggered window moves remain supported. A different
operator remains writable. Catching the refusal lets the comparator return
normally, so outer completion and later ordinary admission retain their laws.
This does not establish general comparator purity, callback invocation order,
rollback or reuse after an uncaught comparator error.

Before this decision, the public method and hook compatibility records did not
decide nested row-admission timing. Prior main completing a nested write was
implementation evidence, not authority for a preservation law. The maintainer
was asked whether comparators may move the visible window while recursively
adding/removing rows throws before state changes. The reply was “oh oops forgot
about this — yeah allowing writes mid-sort sounds bad”. The adopted rule is
that proposed refusal boundary.

Identity was checked with `gh api user --jq .login`: exit 0, KyleAMathews;
the origin host was github.com after Source preflight exited 4. The reviewed
HEAD was `0f3f198cb89ef0a60419a47300aacb7eaa92e13f` plus frozen worktree edits.
The source hashes below bind this evidence to those edits.

## Independent judgment and receiving paths

The existing support-window owner adds one refusal property. Its independent
source Map admits only ordinary outer input and the later direct call: refused
actions contribute no transition. The shared signed relation checks rows, unit
weights and index order. Remembered opaque indices last until support ends.
No model flag copies the implementation's comparison state.

Generated ranks, installed/addition counts, target keys and later windows run
through raw and grouped classes. Grouped attempts target either the group of
the compared row or another group on that same operator. Both empty and
prefilled result arrays receive two attempts before the comparator returns.
This distinguishes destroying prior output, clearing refusal too early and
refusing only one group. An unrelated operator still accepts its own row.

The nested call's throw and unchanged result are observed before outer
completion. A later fractional-index crash cannot count as immediate refusal.
After the caught refusal, the driver compares outer drain rows, retained
indices and size, repeats the refused operation outside the comparator, then
checks finite, empty and reopened windows. The comparator's numeric order stays
constant; the oracle prescribes no comparison pair or invocation count.

The design-grammar trigger was more than five existing boundary guarantees.
The change retains their Map/signed-relation judgment and adds refused input
operations; it introduces no reference lifecycle or recovery state.

## Source-bound evidence

| Input | SHA-256 |
| --- | --- |
| Unchanged pre-guard TopK source | `d7a383b20f51c3e7af792975a58414f3f3c29c9dab0fe0fed1d566792cd3821b` |
| Final no-finally TopK source | `d83f1c5ed3af4793a86d1561c9ba1c2341c33ac5ca91e6e0ef3406236a8f5a0c` |
| Final support-window owner | `606cce7e82adca416ad12baf185bcd326a0430d15bb89720ffaa810ad0509032` |

- **RED:** before any guard edit, the extended, typechecked owner rejects the
  unchanged source at `row admission refused at raw insert comparator`.
  The shrunk history has installed 2, incoming 1, target 0, rank 0, offset 0
  and limit 1. The immediate boundary comparison fails before any later wrong
  row or indexing error. Initial setup failures are not RED evidence.
- **Reach:** all 42 declared states reach five histories per small/bulk
  construction and 100 generated histories in each fixed-seed and fresh
  campaign. The new property retains 100 runs and fixed seed 409033; all
  original properties, histories and budgets remain active.
- **GREEN:** 2,451 tests in four TopK/orderBy owner/example files pass on the
  final source/owner pair, with package TypeScript and changed source/owner
  ESLint. The independent refusal/window-move selection passes 85 tests.
- **Mutants:** full standard gap run `5970c7159d4d`, seed 409033, completes all
  21 oracle baseline files and 215 mutations: 209 law kills, six state-probe-only
  outcomes and zero gaps. Its 77 changed-scope outcomes are all killed:
  29 constructor, 36 processElement and one module-initializer generated
  mutation, plus 11 authored controls. The existing whole-file owner judges
  the initializer; it is not incorrectly counted as a constructor site.
- **Retention:** predecessor run `d3b2e5e9bbbc` has exactly the pre-guard source
  hash above. All 192 previously killed shared generated keys remain killed,
  with zero lost kills across 199 shared generated keys. The old crashed
  getter outcome now kills. The earlier nine authored controls are not retired
  code: they were outside this run's 11-control input and have a separate
  supplemental retention audit.

The full report's first credit for extractor-fallback mutation M6 is
`(unnamed)` and remains unchanged. A cache-isolated native audit of that exact
mutation through the final registered row property passes 73 baseline tests,
then rejects 67 tests with six passing. Its named violation is
`outer operation completed at raw insert initial load`: the TypeError is driver
observation data. The default full-window membership property passes 39 tests
on both variants, an honest limit of that property's extraction/order judgment.

Independent review supplied four enforcement controls. The final owner rejects
result clearing through `refused result unchanged`, early guard clearing through
`repeated row admission refused`, group-local refusal through the other-group
refusal comparison and prefilled-only refusal through the original empty-result
comparison. The remaining authored controls restore the original defect, omit
entry refusal, refuse only inserts or raw receivers, mutate support before
throwing, leave the guard active after normal return or share it across instances.
Every rejection is through a registered route; setup failures and later crashes
are not substituted for the promised boundary observation.

The guard is per instance and checks processElement entry before group lookup
or support mutation. Normal comparator return clears it. An uncaught comparator
error still propagates unchanged and publishes no failed-batch message. The
existing crash-only contract promises no subsequent reuse, so a finally-only
cleanup/recovery promise was not added. Independent raw/grouped probes preserve
that exact-error/no-publication boundary without attempting later reuse.

The final check used the unchanged b3dbde0 oracle pin, Vitest 5.1.0 and Linux
Node 24.22.1. All oracle package code files matched the local pin, and the frozen
source/owner packet remained unchanged. No framework or dependency was patched.
The package-cwd Vite 8.4.0 build separately reproduces all 58 unguarded live
JavaScript modules; the guard changes only TopK's ESM/CJS modules. Mutation
results make no elapsed-runtime or compressed-size claim.

The property command, from packages/db-ivm, is:

```sh
vitest run tests/operators/topk-support-window-oracle.test.ts --coverage.enabled=false --typecheck.enabled=false -t ivm.topk-comparator-row-admission
```

The full source check uses the standard gap CLI, the same seed and the authored
control directory. The immutable report retains every stable key and outcome;
subsequent compositions require fresh source-bound checks.

## Limits

The refusal histories use stable numeric order, finite numeric keys, 2..32
installed rows and 1..24 additions per group, fresh-key inserts and installed-key
deletes during occupied updates. They do not prescribe exact fractional strings,
intermediate outer publication or comparator callback order. They do not claim
arbitrary callback side effects, uncaught-failure recovery, or provider/framework
integration behavior. Existing window, hook, numeric and other receiving laws
remain with their existing owner paths. Broader runtime and size approval is
separate from this guard's correctness evidence.

## Supplemental authored-control retention

Standard CLI run `378f50ab694b`, seed 409033, selects only the nine earlier
TopK authored controls on the exact final source/owner hashes above. All nine
remain law kills, with zero gaps: comparator-position deletion, retained-row
re-sort, atomic partial counts, NULL limit/offset reset, admitted no-op completion,
and the three raw/grouped prototype-hook controls. The three selected oracle
baseline files pass 2,450 tests. This is a partial `--only` run that supplements
the immutable full report `5970c7159d4d`; it does not replace that report.

Combined stable-key retention therefore preserves all 201 predecessor law kills:
192 shared generated keys plus all nine earlier authored controls, with zero
lost kills. No control was retired, and neither production nor tests changed
for the supplemental run.

## Private storage and global hooks (2026-12-06)

Decision TOPK-GLOBAL-HOOK-1 by Kyle Mathews (GitHub KyleAMathews), 2026-12-06:
TopK does not support reentrant callbacks injected into its private storage by
patching global standard-library constructors, methods or prototypes. This
includes a patched global Array species getter that calls `processElement`
during internal array mutation. The maintainer said, “yeah we don't support
people monkying around with globals”, after that specific receiving path was
explained. This decision adds no storage-edit guard or new refusal requirement.

Existing promises for authored comparators, registered window moves, extractors,
raw TopK prototype hooks, instance-local authored input arrays and actual
caller-result reentry remain unchanged. API-ROW-REENTRY-1 still governs calls
from comparators. Targeted `Array.prototype` numeric-setter fixtures remain as
instrumentation of actual caller-result reentry: they delegate unrelated writes
and restore the descriptor. They establish no callback guarantee for private
storage mutations. Existing transparent global allocation instrumentation remains
valid measurement. This decision does not excuse production calling the wrong
builtin or using the wrong receiver or arguments in an otherwise unmodified
environment.

Models, histories, checks, states, registrations, budgets
and calibrations remain unchanged; this record supplies no new execution or
mutation-closure claim.
