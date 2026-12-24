# Agent Coding Guidelines for TanStack DB

## Think like a scientist

Treat the code as an implementation of laws about observable behavior. Before
changing a subsystem, articulate the law, its authority, and the conditions
under which it applies. Think hard about whether it is the right law and whether
we fully enforce it. Existing behavior is evidence about the implementation;
it is not, by itself, authority for the promise.

Use oracles as instruments: a small independent model enacts a law, legal
histories exercise it, and public observations test production against it.
Seek cases that distinguish plausible explanations. A mismatch can expose a
production bug, a wrong model or law, missing information at the production
boundary, or an unsuitable observation checkpoint. A green oracle can still
miss a violation when its histories, path, observation checkpoint, or
comparison are insufficient.
Correctly implemented behavior can also fail the user's need. Use the
[repair-location table](docs/contributing/instruments/adversarial-review.md#locate-the-repair)
after diagnosing which account failed, before changing expectations.

Challenge the laws themselves when the task warrants it: their suitability,
interactions, and underlying concepts can need revision. Keep proposed design
changes distinct from defects under the accepted contract. Preserve useful
implementation freedom and state what the evidence does and does not establish.

Before creating or editing an oracle, load
[oracle-authoring](.agents/skills/oracle-authoring/SKILL.md). This applies to
an edit of an oracle or of the production driver, history grammar, or
comparison that it uses. It also applies when the edit fixes a bug or a review
finding.
Before reviewing an oracle, load
[oracle-review](.agents/skills/oracle-review/SKILL.md). Both use the
oracle guide below and a small [instrument library](docs/contributing/instruments/index.md)
that is also available for other design work. Select instruments as needed;
routine work does not require a full instrument sequence.

<!-- BEGIN @tanstack/oracles (template 9) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each owner file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: run it in the background with `oracle-gaps start` (it
  prints the run's pid and its own log's path) and wait with `oracle-gaps
watch --log <path> --pid <n>`, which blocks until a line to act on
  arrives (a failing oracle of the baseline, the baseline's decisive line,
  `blocked`, a `gap`, or `done`) or the run ends, acting on a failure
  first. Never poll the log on a tight timer or a scheduled-wakeup loop,
  and do not wake on `progress` or `busy` lines. Stop a run only with
  `oracle-gaps stop --pid <n>`, the pid `start` printed, never by name.
- **Green is not done.** A gap is a change to code a property lists that no
  law notices. Code no property lists is uncovered design: report it and ask
  whether to design it now. Never narrow an `owns` list to remove a gap.
  There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- When the developer keeps asking about a promise, is surprised by a
  result, or types `/oracles-explain`, read
  `node_modules/@tanstack/oracles/skills/oracles-explain/SKILL.md` in full
  and follow it.
- When the developer asks for a picture, a visualization, or a diagram of
  an oracle history, a bug, a set of runs, or a law question, or types
  `/oracles-visualize`, read
  `node_modules/@tanstack/oracles/skills/oracles-visualize/SKILL.md` in full
  and follow it.
- Lint each oracle file and each changed production file after you edit it.
  Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them).
- Oracle files: `packages/*/tests/**/*oracle*.test.ts`. Gap check: `pnpm gap-report --package <package-dir> --source <package-relative-source-list> --seed <seed>`.
  In the background: `pnpm exec oracle-gaps start --env-prefix TANSTACK_DB_ORACLE --package <package-dir> --source <package-relative-source-list> --seed <seed>`.
  Wait with `pnpm exec oracle-gaps watch --log <path> --pid <n>`, again after each line it returns, until `done`.
  Use `pnpm exec oracle-gaps stop --pid <n>` only to cancel a run early.
  Do not use `pnpm gap-report start`: the subcommand must come first.

<!-- END @tanstack/oracles -->

### Repository notes for the oracle tools

The root workspace pins `@tanstack/oracles` and its ESLint plugin. When
setting up or upgrading the tools, read
`node_modules/@tanstack/oracles/skills/oracles-setup/SKILL.md` in full. The
checked-in pointers under `.agents/skills/` and `.claude/skills/` resolve to
the installed version. Some owners share models and drivers in other
`*oracle*` modules.

Run the gap check on the owned production files. Rebuild any changed
workspace dependencies before the SQLite gap check, for example
`pnpm --filter @tanstack/db build` after a core edit: the gap runner bundles
the dependency's built export. Keep the seed fixed when comparing reports
and retain the final report link or run identifier in the evidence. Run
`pnpm lint:changed` and typecheck the affected packages.

## Changing behavior in an oracle-owned area

A change in an area that an oracle owns is ready when it follows the
oracle-first path, avoids every item in
[the not-ready list](#a-pull-request-is-not-ready-if-it-contains-any-of-these),
and includes [the evidence block](#the-evidence-block). Every pull request is
reviewed against these requirements. Take the oracle-first path because it is
cheaper overall: a shortcut moves the same work into review rounds, where each
fix tends to break a neighboring law.

### The oracle migration and gap ratchet

Every bug fix or feature converts its owning oracles to `oracleProperty` and
closes gaps in the production functions that it changes. Scope follows the
changed functions: an oracle need not own every function in a touched file.
Use `docs/contributing/oracle-coverage.md` to find the owners.

Preserve required real-host receiving witnesses, including their production
paths and observation checkpoints. The pinned `oracleProperty` registers Vitest
tests; importing it into a Playwright spec does not convert that spec. Supply a
compatible registration path or a Vitest production driver that still runs the
real browser and provider before changing the functions that witness owns.
Keep the existing Playwright witness until that replacement
passes. An unavailable runner path blocks the affected production change; it
does not waive conversion or permit a Node-only substitute for real-host evidence.

`oracleProperty` is the only campaign API.

A conversion preserves laws, law statements, declared states, and run budgets.
Replace literal-example reach with constructed histories that keep randomness.
Run gap reports before and after with the same seed and compare stable mutant
keys: every mutant killed before must still be killed after.

A gap in a changed function remains open until the oracle kills the mutant or
the maintainer grants an allowance for its anchored gaps. Recording it in the
coverage map does not close it. Equivalent-mutant and unobservable-effect
claims grant no exit. Remove dead code. A retired law must leave its kills
covered by another law, or the production code it judged must change.

### The oracle-first path

1. State the law and its authority.
2. Extend the oracle so that generated histories reach the state where the law
   matters. Declare that state in `histories.states` of `oracleProperty`. Supply
   `histories.constructed` builders that splice it into generated histories.
   Show that both campaigns reach it. Literal fixed histories do not count
   toward required reach.
3. Run the oracle against the unchanged production code. It fails: this is the
   RED result, and it proves that the oracle sees the defect.
4. Change production. The oracle gives immediate feedback on each attempt,
   including attempts that break a neighboring law.
5. Show that a mutant, such as the original defect, fails the oracle.

On this path, you know the fix is correct before you push it. Reviewers find
little that is new, so the total work and token spend stay low. Later agents
inherit a clean model of the subsystem that they can extend in place.

### The shortcut path

Change production first, then adjust the oracle until it passes: relax a
comparison, add an exclusion, change a model rule to match the new output, or
add one fixed history. The tests pass, but nothing shows that the oracle can
see the defect class. Review finds the gap. Each finding costs a fix, a new
witness, and another review round, and the next fix often breaks a
neighboring law that the oracle still cannot see.

In one recorded case, a production-first rewrite of reload handling needed four
more review rounds and about ten follow-up commits. Each round found a defect
in the previous round's fix. A grammar-first pass then found the last defect on
its first run, and the fix that followed made the rule smaller.

### Reviewers also value

These are not required, but they make a pull request stronger:

- an oracle improvement that has proof: a declared reach, a RED result on the
  parent commit, a GREEN result, and a mutant that fails.
- a model that stays independent of production and short, with each rule tied
  to its authority.
- a production change that is clean and light in shipped bytes, especially one
  that removes states, branches, or recovery paths.

### A pull request is not ready if it contains any of these

- **Production first:** a production change in an oracle-owned area without a
  RED result from the extended oracle on the code before the change.
- **Model hacking:** a model rule changed to match production output without a
  stated authority (a contract document and section, or a maintainer decision).
  Production output is evidence. It is not authority.
- **Unreachable claims:** a closure claim for a state that generated histories
  do not reach, or a reach that nobody measured.
- **Quiet exclusions:** a skipped, narrowed, or relaxed comparison without an
  entry in the [coverage map](docs/contributing/oracle-coverage.md) that names
  the oracle owner and the maintainer decision.
- **Fixed-history-only coverage:** a named fixed history where the law needs a
  generator dimension.
- **Unit tests inside oracles:** ordinary examples or concrete type assertions
  placed in an oracle file. A fixed regression must run through the shared
  model, production driver, and comparison without its own expected answer.
- **"Pre-existing" as a dismissal:** a reachable counterexample that an agent
  labels as older than the change, but does not fix or bring to the maintainer
  for an explicit allowance. Recording its trace in the coverage map does not
  close the gap.
- **No mutant:** a closure claim without a mutant that fails the oracle.

### The evidence block

Every pull request or commit that changes behavior in an oracle-owned area
includes this block:

- **Law:** the law and its authority.
- **Reach:** the declared state and how many generated histories reached it.
- **RED:** the command and the failure on the parent commit.
- **GREEN:** the command and the result after the change.
- **Mutant:** the mutant and how the oracle rejected it.
- **Limits:** the states, paths, and observations that the evidence does not
  cover.

### Lint feedback while you work

The `oracle/` lint rules report the shortcuts that a syntactic check can see.
They come from the `@tanstack/eslint-plugin-oracles` package (TanStack/oracles),
and `scripts/oracle-lint-settings.mjs` holds this repository's settings for
them. The repository's agent hooks
(`.claude/`, `.codex/`, `.gemini/`, and `.github/hooks/`) return the reports
after each edit and at the end of each turn. A hook sees only the edits that
the harness's own edit tools make. After an edit through a shell command, or
in a harness without these hooks, run `pnpm lint:changed` before you finish.

The end-of-turn hook and `pnpm lint:changed` also report every oracle run
budget that the branch lowered or removed, and CI prints it as a warning. A
budget is removed when its key is in no oracle file, or in a module that an
oracle file imports, any more. A lowered or removed budget can be deliberate.
Restore it, or explain the reason in the pull request.

The same paths enforce the [unit-test ratchet](#add-no-new-unit-tests).

Fix a report. Do not turn the rule off. The hooks, `pnpm lint:changed`, the
pre-commit hook, and CI ignore `eslint-disable` comments for these rules. A
true exception needs a maintainer to change the rule in a reviewed pull
request to TanStack/oracles.

## Required reading: live-query materialization

Before reading, analyzing, or modifying correlated live-query materialization
code under `packages/db/src/query/live/`, read
`packages/db/src/query/live/ARCHITECTURE.md` in full. Read it before changing
the related includes oracle tests as well.

Treat that document's component boundaries and normative laws as constraints.
If a change intentionally revises an architectural contract, update the
architecture document in the same pull request.

## Required reading: executable subsystem models

Read `docs/contributing/glossary.md` before naming or renaming a subsystem
state, action, boundary, or observation. Production code, executable models,
tests, and design documents must use the same term for the same concept. A
model may stay structurally independent, but it must declare any abstraction
that combines, splits, or does not correspond to production concepts.

Some oracle files are also the shortest documentation for their subsystem.
Before changing a covered contract or its machinery, use
`docs/contributing/oracle-coverage.md` to find the primary executable oracle
owner and read its stated limits. Do not infer authority from a filename alone.

Read these stable entry points before the narrower oracle owner:

- For comparisons, tie-breaking, or ordered pagination, read the
  [sorting law](docs/guides/sorting.md).
- For correlated live-query materialization, read the architecture document
  required above.
- For Collection mutation admission, subscription ownership, replay,
  publication, or disposal, read
  `packages/db/tests/collection-subscription-lifecycle-grammar-oracle.ts`.
- For optimistic snapshots and settlement, read
  `packages/db/tests/optimistic-history-oracle.ts`.
- For opaque cursor pagination, read
  `packages/query-db-collection/tests/cursor-pagination/model-oracle.ts`.
- For TrailBase lifecycle work, read
  `packages/trailbase-db-collection/tests/ORACLE.md`.
- For cross-framework behavior, read the shared contract under
  `packages/db/tests/conformance/` and the receiving framework's production
  driver. One framework's scheduling cut does not prove another's.

The opening prose states the contract. The small model states the expected
behavior. The production driver and comparison check whether the implementation
refines the model for the exercised histories and observations. If a change
revises one of these contracts, update all three in the same pull request. Do not update only the assertions to match new production output.

## Project review preferences

Reviewers here ask for these:

- Use `unknown` and type guards, not `any`. Give the most precise return type.
- Prefer positive predicates (`refs.every((r) => r.path[0] !== alias)` over
  `!refs.some(...)`).
- Pass dependencies as explicit parameters instead of closing over them, for
  example in work handed to a scheduler. Use a closure when it makes the code
  simpler, not to hide a dependency.
- Algorithm efficiency: keep worst-case work polynomial in the input. Do not
  re-queue blocked items in a way that makes queue processing quadratic, and
  do not search permutations or assignments. Use a `Set` or `Map` for
  membership checks on large collections.
- Name values for their role, not their data structure (`viewKeys`, not
  `viewKeysMap`). Say `dependentBuilders` for things that depend on something.
- Hide representation behind a method on the class that owns it.
- Question every optional field; for example, `collection` is always required
  for query collections.
- Extract logic you would write twice. Update or delete comments that a
  refactor makes stale.

## Query-semantics traps

- Subset logic: a query with no limit is never a subset of one with a limit.
  Intersecting predicates that carry `LIMIT` does not give the intersection of
  their results (`age >= 18 LIMIT 1` intersected with `age >= 20 LIMIT 3` is not
  `age >= 20 LIMIT 1`). Check `IN` with 0 or 1 elements, `EQ` against `IN`, and
  ranges against equality.
- Limit and offset: check a limit that is `undefined`, 0, 1, or very large, and
  an offset past the end of the data.
- Key encoding: string keys must not collide across types (numeric `1` and the
  string `"__number__1"` must stay distinct).
- Async order: a snapshot can resolve after the up-to-date message; ignore the
  stale snapshot. Test races between async operations and operations on
  promises that have already resolved.

## Reject Multiple Copies of `@tanstack/db`

TanStack DB does not support interoperability between multiple copies of
`@tanstack/db` in one runtime.
Each copy has its own transaction stack and IR classes. Do not add cross-copy
expression support or shape-based fallbacks to make the copies interoperate.
Keep the existing duplicate-instance check, which throws
`DuplicateDbInstanceError` for duplicate development browser loads. Do not
replace its error with a warning. SSR and test runners may evaluate the
package twice without exchanging values; do not reject those independent
loads or add per-value tracking solely to detect unsupported cross-copy use.

## Testing Requirements

### Required reading: oracle tests

Before designing, changing, or reviewing an oracle or generated-history test,
read [Oracle Testing Rubric](docs/contributing/oracle-rubric.md). Use the
[coverage map](docs/contributing/oracle-coverage.md) to find an existing oracle
owner and its limits before adding another model. The guide explains testing
methods; it does not authorize new product behavior or retire existing laws.

### Write Oracle Tests as Literate Programs

Write every oracle and generated-history test as a literate program.
Combine explanatory prose with executable code so the file teaches the
subsystem contract. Follow
[ORC-003](docs/contributing/oracle-rubric.md#orc-003-distinguishable-oracle-responsibilities)
and the guide's
[literate-oracle guidance](docs/contributing/oracle-rubric.md#write-the-oracle-as-executable-subsystem-documentation).

Start with the promised law and its limits before introducing test mechanics.
Explain the central law beside the independent model. Describe the legal
history grammar, production path, public observations, and comparison checkpoint
beside the relevant code. Keep the contract, model, history grammar, production
driver, and refinement check distinguishable. Place their explanations close
enough for a reviewer to compare them directly.

Use the project glossary's terms and clear, direct prose. Explain why each
observation follows from the model. Update the prose when the executable law
changes. Code, headings, or a separate review report alone do not satisfy this
requirement.

Keep the prose proportional to the law. A compact oracle can use one opening
comment and short explanations beside its code. A focused regression may remain
short, but it does not waive this requirement for an oracle or replace
applicable oracle coverage.

### Add No New Unit Tests

No branch adds a unit test, or changes one, anywhere in the repository: the
unit-test ratchet (maintainer decision, 2026-12-08). An existing test may stay
as it is, or be removed. Behavior that needs a new case gets it from an
oracle: a fixed history, a generator dimension, a model rule, or an
observation of the oracle that owns the behavior, or a new oracle.

`scripts/check-new-unit-tests.mjs` enforces the ratchet, and every lint path
runs it: the edit hook, the stop hook, `pnpm lint:changed`, the pre-commit
hook, and CI (`pnpm lint:oracles`). It judges every call of `it` or `test`,
with modifiers such as `.each` or `.skip`, in each file that the branch
changed, against the merge-base. In a test file (`.test.`, `.spec.`, or
`.test-d.`) the names count however they are bound; in any other module, the
names imported from `vitest` or `@playwright/test` count. A test that moved
unchanged to another file or `describe` block is not new; a copy of a test
that stayed in its own file is. Three kinds of
file have their own rules ([Name Oracle Files for Discovery](#name-oracle-files-for-discovery)).
An oracle file is judged by `oracle/no-unit-test` as well, which reports every
registration in it, new or not. In a `*-witness.*` file, a test whose body
calls `oracleRoute` is exempt, because it compares production with its oracle
owner's check. A `*-known-defects.*` file that imports a local oracle module,
other than the oracle configuration, may gain `it.fails` witnesses
(maintainer decision, 2026-12-09).

Isolate a failure with a scratch test if that helps, and do not commit it.
Keep the reproduction as a fixed history of the oracle.

### Always Add Tests for Bugs

**Key Principle:** Reproduce a bug through its oracle before fixing it, and
follow the [applicable oracle coverage requirements](#require-applicable-oracle-coverage).
The evidence must show:

- The bug is actually fixed
- The bug doesn't regress in the future
- The fix is validated

### Treat Every Review Bug as a Test Gap

When a reviewer agent confirms a bug, it must also ask why the existing tests
did not catch it. The finding should name the missing test law, state
transition, generator dimension, adapter boundary, or assertion. If a test or
oracle should already have caught the bug, identify the false-green model,
classifier, fixture, or assertion that let it pass. Use that analysis to suggest
the smallest test or oracle improvement that would catch the same class of bug,
not only the reported example.

### Close the Declared Bug Class

A passing reproduction fixes one trace; it does not establish that the bug
class is closed. Before claiming closure, name the violated product law and
bound the claim by legal histories, production paths, and public observations
at specific checkpoints.

Extend the primary oracle so it reaches the reported trace and nearby legal
histories that distinguish the repair from plausible wrong designs. Use a
separate oracle owner when another boundary needs a different model. Follow
[the oracle-first path](#the-oracle-first-path): record RED on the unchanged
implementation, then GREEN with the fix and a mutant that fails at the
intended checkpoint.

At closeout, state what the evidence covers. Close gaps in changed functions
with an oracle kill or an explicit maintainer allowance for the anchored gaps.
A coverage-map entry supplies context but does not satisfy this obligation.
A reachable in-scope counterexample without an allowance keeps the class open.
Passing random runs is not a universal proof. A bug-fix pull request is not
ready while a known in-scope part of the declared bug class remains open.

Every bug-fix pull request shows how it closed the declared bug class in
[the evidence block](#the-evidence-block). Its Law entry states the violated
law and its authority. Its Reach and Limits entries name the legal histories,
production paths, and public observation checkpoints that the oracle
exercises, and what remains outside them.

### Keep Oracles Independent

An oracle is useful only when its expected result comes from a source independent
of the implementation under test. Do not translate production branches, state
machines, classifiers, or helper functions into a second implementation and call
that an oracle. Both copies can encode the same wrong assumption.

- Derive expected behavior from public contracts, documented prior behavior,
  mathematical laws, or a separately specified reference model.
- Keep the reference model structurally different from production. Do not import
  the production helper or reuse its classifications to compute expected
  results.
- Preserve existing contract tests unless a product or design decision
  explicitly changes the contract. Rewriting a passing expectation to match new
  production behavior is a design review, not routine test maintenance.
- When production work suggests an oracle change, compare the old and new
  semantics with counterexamples before editing the oracle.
- Use mutants to prove the oracle rejects plausible wrong designs, including the
  mistake production currently makes. A green oracle without a demonstrated kill
  is weak evidence.
- Use process grammar to explore lifecycle paths, and design grammar to
  challenge the oracle's reference semantics. More generated traces cannot
  repair a wrong reference model.

### Require Applicable Oracle Coverage

An oracle that checks general laws across generated states and histories is a
stronger form of coverage than a unit test for one specific example. Every
production change that adds, removes, or changes observable behavior must
extend the primary oracle when that oracle can express the governing law. Add
the missing model rule, generator dimension, state transition, or observable
assertion; adding more fixed histories alone does not generalize the oracle. Do
not submit only an isolated unit test for behavior owned by an applicable
oracle. An internal refactor does not require new oracle coverage when existing
applicable oracles already exercise the unchanged contract.

Applicability follows the contract ownership recorded in
`docs/contributing/oracle-coverage.md`, not the limits of the oracle owner's
current histories, production paths, or observations. A missing history, path,
or observation is a coverage gap in the primary oracle owner. Add a separate
oracle owner only when the boundary requires a different independent judgment.
Add a receiving witness when a claim crosses an adapter, framework, provider, or
other integration boundary.

For a bug fix, keep the shrunk failure as a fixed regression for the broader
oracle, and follow the oracle-first path with the expanded oracle. Existing
unit tests stay as supplemental coverage; they are not a substitute for
applicable oracle coverage, and a branch adds none
([the unit-test ratchet](#add-no-new-unit-tests)). If no existing oracle
applies, create one. Bug fixes must provide evidence that closes the entire
declared bug class.

### Keep Unit Tests Out of Oracles

Oracle files contain reusable laws, independent models, input or history
grammars, shared comparisons, and their execution. Do not put ordinary unit
tests or concrete type assertions in an oracle file. A filename, coverage-map
entry, contract comment, or table of fixtures does not turn examples into an
oracle.

Keep a fixed regression as input to the same model, production driver, and
comparison that the generated campaign uses: a fixed history
(`histories.fixed`) of that `oracleProperty`, or an enumerated property with
the same driver, model, and check when the grammar cannot produce it. It must
not carry a separate expected answer or its own assertions. A checker
calibration is a `calibrations` entry that supplies a wrong observation or a
mutant driver to that same comparison. Existing supplemental unit tests, and
expectations that step only the model, stay in ordinary test files; they do
not discharge an oracle-owned coverage obligation, and a branch adds none.

For compile-time contracts, generate legal TypeScript inputs and check their
public types against a reusable independent type law, with an `oracleProperty`
whose driver runs the type checker. A list of `expectTypeOf` calls or
`@ts-expect-error` examples is not an oracle. Negative checks derived by the
shared law from generated inputs are permitted.

### Name Oracle Files for Discovery

Include `oracle` in filenames that own an independent reference computation,
state model, differential or metamorphic comparison, or reusable law checker.
Modules that define the model, checker, or its history grammar also qualify.
Identify the actual mechanism before renaming a file. A coverage-map entry,
contract comment, or collection of fixed assertions is not sufficient evidence.

An oracle file holds only oracle tests, and it registers them only through
`oracleProperty`, which takes the check, model, history grammar, and driver.
Its fixed regressions and cases are its histories, its calibrations are its
`calibrations`, and its reach checks are its declared states. Every other
existing test stays in an ordinary test file, including a test that compares
production with a hand-written value and a test that steps only the model; a
branch adds no new one ([the unit-test ratchet](#add-no-new-unit-tests)).
The `oracle/no-unit-test` lint rule reports every other registration in a file
whose name contains `oracle` (maintainer decision, 2026-11-11).

Two kinds of test files support an oracle without being oracle files. An
`it.fails` witness of a known defect goes in an ordinary
`<subject>-known-defects.test.ts` that reuses the oracle's driver and check;
the coverage map records the defect as open and names the file. A spec for a
runtime where `oracleProperty` cannot load, such as a Playwright spec or a
suite that a WebView app bundles, is a receiving witness named `*-witness.*`:
it compares production with its oracle owner's shared check, and every oracle
lint rule except `oracle/no-unit-test` applies to it.

Name the production code that an oracle file judges in the `owns` list of each
`oracleProperty` call, written inline as a literal array. A file that registers
through a wrapper passes the list in the wrapper call's options literal, and
the wrapper forwards it to `oracleProperty`. A law has no owner
field; code ownership belongs to CODEOWNERS. The oracle rubric's
[naming section](docs/contributing/oracle-rubric.md#name-oracle-files-consistently)
states the form that the gap report reads.

Ordinary example tests, type assertions, fixtures, registration wrappers, and
runner utilities keep their ordinary names. A module that only drives production
or records observations is not an oracle definition. Report oracle owners and
definitions separately from supporting files; a file count is not an oracle count.
Preserve runner suffixes and update imports, commands, replay selectors, and
current documentation whenever an oracle file moves.

### Name Tests After Behavior

Test names should state the behavior they prove. Do not put issue or pull
request numbers in test names; those references become stale and make the test
suite harder to read. When an external report contains essential context that
the test cannot express, link it in a nearby comment instead.

## Git and PR Hygiene

### Never Rewrite Published Branch History

Do not amend, rebase, squash, or force-push a branch after it has been pushed
or has an open PR, unless the user explicitly asks for it in that moment. This
includes `git push --force` and `git push --force-with-lease`, which also
rewrites shared history.

Once a branch is visible to others, treat its history as shared. If CI fails or
follow-up changes are needed, add a normal follow-up commit and push normally.
If a clean history is wanted, the maintainer squashes or rebases during merge.
If you think a history rewrite is necessary, stop and ask for explicit
confirmation before you run any command.

## Dependency ranges

A dependency or devDependency on a package in this workspace uses
`workspace:*`. A peer dependency on one keeps a published range, such as
`"@tanstack/db": "^1.0.0-rc.0"`, so consumers on other compatible releases do
not get peer conflicts. For 0.x external dependencies, `^0.0.x` allows exactly
one version; write the range you mean.

## Code Weight and Fail-Fast Design

Treat production code as a continuing cost. Bug fixes and features should aim
for a net-negative production diff. Pay for new behavior by
refactoring the existing code it touches: merge duplicated logic and parallel
structures, delete indirection, and remove branches that the change makes
redundant. Refactoring existing code is the expected way to fix a bug or add a
feature. Do not graft new code onto a design and leave the old code in place.

Measure production code weight in shipped bytes, not lines. Run
`pnpm size:compare` (add `--files` for a per-file breakdown). It builds the
changed packages with the same minified build that the Compressed size CI
check uses, bundles each one as an app's production build would, and
compares gzip and brotli bytes with the merge-base on `origin/main`.
Development-only code, such as full error messages, does not count.
A package bundle keeps every export, so `size:compare` also reports
scenarios in `scripts/size-scenarios/`, each tree-shaken as an app ships it.
`app` is the typical app: a query collection, a filtered live query, and the
React adapter. Its weight reaches nearly every user, so weigh it most. Each
other scenario adds one feature to `app`, and its feature-cost column shows
what that feature adds. Comments, names, and formatting cost nothing in that measure, so
keep useful comments and clear names. Never delete a comment, shorten a name,
or reformat code to improve a code-weight number. Reduce states, branches,
helpers, and recovery paths.

When a change still grows production bytes after that work, state why. Name
the refactors you tried and the evidence that ruled them out.

Tests and contract documentation can grow to prove the behavior. Report their
weight separately from production code.

Use the test-first and bug-class guidance above to reproduce the failure and
identify the violated contract. Strengthen or simplify existing control flow
before adding state or recovery machinery.

### Separate Valid Edge Cases from Contract Contradictions

A rare but valid operation is not an invariant violation. The implementation
must support it.

An impossible internal state or a contradictory collaborator signal is an
invariant violation. Throw or reject immediately at the boundary. Check the
invariant before the code releases established state or publishes success.

Do not convert an invariant violation into false readiness, partial success,
or a silent fallback. In library code, "crash" means a synchronous throw or a
rejected promise. It does not require process termination.

### Recovery Must Earn Its Code Weight

Add retries, generations, queues, fallback states, or rollback paths only when
all these conditions are true:

- The condition can occur during valid operation.
- The public contract defines recovery behavior.
- Recovery protects user-visible behavior.
- A test or oracle proves the recovery law.

If a condition requires a programming error or contract breach, detect it and
fail loudly. Do not build a second lifecycle to recover from it.

Prefer a small change to the current abstraction over a replacement state
machine. A new state machine requires an explicit architectural reason and an
oracle law that the existing design cannot express.

For reviewer-proposed defensive machinery based only on contradictory mocks,
add an invariant witness that fails before mutation instead.
