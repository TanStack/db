# Oracle Testing Rubric

A test needs two things: something to try, and a way to tell whether it worked.

In an ordinary example-based test, we supply both: these inputs should produce this result. That works well for individual cases. But as operations interact—insert, update, delete, retry, reconnect—the combinations grow beyond the examples we can reasonably write.

**What if we could generate those combinations and still know the right answer?**

That is the practical value of oracle-based testing. An oracle supplies the judgment independently of how we choose the test cases. It might be another implementation whose behavior should match, an executable specification, a simple reference that recomputes the answer, or a rule relating several executions.

For an incremental query engine, production might maintain complex indexes while the reference simply filters and sorts an array. Or we might compare compatible queries against another database. Either way, we can explore many histories without hand-calculating every expected result.

The payoff is broader bug detection and a stable check during refactoring. The challenge is making sure the reference, generated cases, and observations actually represent the behavior we promise.

Start with [one small oracle](#build-one-small-oracle). Follow the later sections when your contract needs [richer state](#keep-only-state-that-can-matter), [controlled timing](#generate-histories-that-reach-the-problem), or [more observations](#observe-what-the-contract-promises). The [review card](#a-review-card) is a short way to apply the guide to an existing test. Historical cases and research are collected in the [companion notes](oracle-test-notes.md). Use the [project glossary](glossary.md) for terms shared with production code.

For help discovering or challenging the law itself, use the repository's
[oracle-authoring](https://github.com/TanStack/db/blob/main/.agents/skills/oracle-authoring/SKILL.md) or
[oracle-review](https://github.com/TanStack/db/blob/main/.agents/skills/oracle-review/SKILL.md) skill and its
[design instruments](instruments/index.md). These aids support inquiry; the
numbered requirements below continue to define guide conformance.

## How to interpret this guide

The numbered requirements in this section are the complete checklist for an
`oracle-rubric.md` conformance audit. Repository policies such as `AGENTS.md` and
the coverage map apply separately. Later sections explain the requirements and
give techniques and examples. They do not create additional requirements unless
they cite one of these IDs.

`MUST`, `SHOULD`, and `MAY` have their usual specification meanings:

- `MUST` is required when the stated trigger applies.
- `SHOULD` is expected when the trigger applies. A review may accept an
  explicit, technically grounded reason for doing something else.
- `MAY` is optional.

Only these uppercase keywords inside numbered requirement blocks define guide
conformance. Later prose may use lowercase contract terms such as `must` and
`may`, but it does not create a new guide requirement unless it cites an ORC
ID. Words such as “useful,” “ask,” and “consider” remain explanatory.

An **important generated property** is a generated property used to protect a
reusable product law, claim coverage beyond named examples, or demonstrate a
bug-class repair. A fixed regression, bounded enumeration, or diagnostic stress
probe is not an important generated property merely because it uses test data.

The executable oracle MUST keep its contract, model, history grammar,
production driver, and refinement check visible in the oracle file or in
companion modules that the file names directly. Pull-request evidence and a
versioned review record tied to the exact reviewed head may supplement those
five responsibilities, but cannot replace them. Unless a requirement says
otherwise, other conformance evidence MAY live in the executable test, an
oracle-file comment, the pull-request description, or a versioned review record
linked from the change. Reviewers MUST score the stated obligation, not the
presence of a preferred heading, class, comment template, or helper.

### ORC-001: Contract authority and limits

- **Trigger:** A test computes or constrains an expected product result.
- **Obligation:** The oracle MUST identify the promised law, its authority, and
  the limits of the claimed result.
- **Acceptance evidence:** A reviewer can trace the expected result to an
  approved API, architecture document, established contract, or design
  decision, and can identify what the oracle does not establish.
- **Not required:** One particular comment format or a complete list of every
  behavior outside the subsystem.

### ORC-002: Independent judgment

- **Trigger:** An oracle compares production with an expected result.
- **Obligation:** The expected result MUST be derived independently of the
  production semantic machinery whose behavior it judges.
- **Acceptance evidence:** The model, alternate implementation, or relation
  does not import or reproduce the relevant production classifier, transition,
  comparator, or state machine without a separately justified trusted base.
- **Not required:** Independence of the production driver. Exercising the real
  production entry point is expected and does not violate this requirement.

### ORC-003: Distinguishable oracle responsibilities

- **Trigger:** Any oracle or generated-history test.
- **Obligation:** The oracle MUST combine explanatory prose and executable code
  as a literate program. Opening prose MUST state the promised law and its
  limits before test mechanics. Prose beside the model MUST explain why its
  independent rule predicts the promised result. The oracle MUST explain its
  legal histories, production path, public observations, and comparison
  checkpoint beside the relevant code. These explanations and the five
  responsibilities MUST remain visible in the executable oracle or directly
  named companion modules. The contract, model, history grammar, production
  driver, and refinement check MUST remain distinguishable. Changes to the
  executable law MUST update its prose in the same change.
- **Acceptance evidence:** A reviewer can learn the subsystem contract by
  reading the prose and code together. The explanations connect the law to the
  model and the model to observations at the named checkpoint. A compact oracle
  may use one opening comment and short explanations beside its code.
- **Does not satisfy:** Code alone, five headings without explanations, or
  explanations available only in a pull-request description or separate review
  record.
- **Not required:** Five headings, five classes, five files, one fixture per
  law, a long essay, or a review card embedded in every oracle.

### ORC-004: Generated-history grammar controls

- **Trigger:** A generated property claims coverage of a legal history or input
  grammar.
- **Obligation:** The change MUST account for reconstruction, ablation, range,
  and exclusion for that grammar.
- **Acceptance evidence:** The evidence names every known valid witness within
  the claimed scope and shows that each can be reconstructed; accounts for the
  semantic contribution of each declared axis, rule, or overlap under ablation;
  states the bounded domains and marginal cases; and names a nearby invalid
  history or state the grammar rejects.
- **Evidence location:** These controls MAY be executable calibration checks,
  comments, pull-request evidence, or a versioned review record tied to the exact
  reviewed head. Stable executable checks are preferred when the claim is cheap
  to preserve.
- **Not required:** One test per control, a Cartesian product of unrelated axes,
  or a permanent source mutant.

### ORC-005: Production path and observation

- **Trigger:** Any oracle used as product evidence.
- **Obligation:** The test MUST exercise the named production entry point and
  MUST compare the promised public observation at the named checkpoint.
- **Acceptance evidence:** A positive execution witness shows that the intended
  path and comparison ran. The recorder can represent the violations relevant
  to the law, including duplicates, omissions, order, or partial output when
  those are contractual.
- **Conditional information sufficiency:** When a concrete missing-input
  hypothesis concerns a public result owed at the named checkpoint, the
  evidence MUST show whether the production path receives the needed source
  facts by then. If it does not, mark the claim unresolved. A green comparison
  after later delivery MUST NOT be cited as proof of that earlier result.
- **Not required:** Observation of internal facts that the contract does not
  expose, or an exhaustive search for indistinguishable histories without a
  concrete information-gap hypothesis. For ORC-012, evidence may record that no
  concrete missing-information hypothesis was identified; this does not claim
  an exhaustive search.

### ORC-006: Checker calibration

- **Trigger:** An important generated property or a claimed oracle repair.
- **Obligation:** The evidence MUST name at least one plausible wrong answer or
  design and demonstrate that the relevant comparison rejects it.
- **Acceptance evidence:** A wrong-result control, mutant fixture, fault
  injection, or production mutant reaches the intended checkpoint and preserves
  the distinguishing failure.
- **Not required:** Modifying production, checking in a mutant, or running a
  production mutation campaign for every oracle.
- **Conditional obligation:** When a mutant is run, the evidence MUST classify
  its outcome as assertion failure, timeout, setup failure, runtime failure
  after setup outside the intended comparison, an unreached path, survival, or
  equivalence within the tested domain.

### ORC-007: Fixed and random campaigns with direct replay

- **Trigger:** An important generated property.
- **Obligation:** The package's oracle campaign MUST execute the same property,
  generators, observation recorder, refinement check, and run budget twice: once
  with a documented campaign seed and once without a seed. A replay interface
  MUST accept both the seed and shrink path and MUST run the requested replay
  directly. When the property uses `fc.commands`, the interface MUST also accept
  the commands arbitrary's reported `replayPath` and pass it back to
  `fc.commands`.
- **Acceptance evidence:** The normal test command reaches both campaigns, each
  campaign records its execution, and a checked replay command reproduces a
  captured seed-and-path failure, including the command replay path when the
  property uses `fc.commands`.
- **Does not satisfy:** Fixed histories do not replace the fixed-seed campaign.
  Different generators, observation recorders, refinement checks, or budgets do
  not establish campaign parity.
- **Not required:** Running either normal campaign before an explicit replay.

### ORC-008: Stateful-model minimality

- **Trigger:** A change introduces, removes, combines, or splits state in a
  stateful reference model.
- **Obligation:** The change MUST explain whether a legal next action can
  distinguish states the model proposes to treat as equal.
- **Acceptance evidence:** A distinguishing history justifies retained state,
  or a reasoned argument shows why removed state cannot change a promised
  observation or action's legality.
- **Not required:** An executable mutant for every model field or application of
  this requirement to a stateless recomputation.

### ORC-009: Vocabulary mapping

- **Trigger:** A model combines or splits production concepts, or introduces a
  model-only term that could be mistaken for a production concept.
- **Obligation:** The oracle MUST map the differing concepts explicitly and MUST
  use the project glossary's term for a shared concept.
- **Acceptance evidence:** A reviewer can translate model actions, states, and
  checkpoints to production boundaries without guessing.
- **Not required:** A mapping entry for plainly local data holders whose meaning
  and observation are already unambiguous.

### ORC-010: Failure fidelity and cleanup

- **Trigger:** Shrinking, capture, or cleanup can replace or erase an oracle
  failure.
- **Obligation:** The harness MUST preserve the original violated law and
  checkpoint, retain distinguishable secondary cleanup diagnostics, and release
  its resources.
- **Acceptance evidence:** The failure report separates the primary mismatch
  from each cleanup failure and says whether a reduction reproduced the same
  violation.
- **Not required:** Throwing cleanup failures as separate top-level exceptions.
  An `AggregateError` satisfies this requirement when its `cause` and `errors`
  preserve those distinctions.

### ORC-011: Independent second formulation

- **Trigger:** A reviewer names a plausible semantic fault that production and
  the primary model could share, and a meaningfully different formulation could
  distinguish it.
- **Obligation:** The change SHOULD add that formulation. If it does not, the
  evidence MUST state why it is impractical or out of scope and track the
  remaining risk.
- **Acceptance evidence:** The alternate path states its equivalence or
  metamorphic relation, including relevant differences in ordering, projection,
  duplicates, and empty results.
- **Not required:** A second formulation without a named shared-fault
  hypothesis.
- **Does not satisfy:** Agreement between two structurally identical paths does
  not establish independent evidence.

### ORC-012: Review evidence

- **Trigger:** A change claims that an oracle is new, repaired, or
  comprehensively audited against this guide.
- **Obligation:** The review evidence MUST record the outcome of every other
  applicable numbered requirement and MUST identify the requirements that do not
  apply.
- **Acceptance evidence:** Each applicable requirement has concrete evidence or
  an explicit unresolved limit. Each non-applicable requirement has a reason
  tied to its trigger.
- **Conditional bug-class closure:** When a change claims to eliminate a bug
  class, the review evidence MUST name its contract × history × production-path
  × observation boundary, identify the original and adjacent distinguishing
  witnesses, show a relevant wrong design rejected at the intended checkpoint,
  and list unresolved in-scope cells with their coverage-map oracle owner. A
  known reachable counterexample prevents a closure claim. One oracle need not
  own every boundary.
- **Evidence location:** At closeout, verdict-critical evidence outside the
  executable oracle MUST live in a versioned review record tied to the exact
  reviewed head. An editable pull-request description alone does not satisfy
  this requirement.
- **Not required:** Copying the layer-comparison questions or review card into
  every test, answering them in their printed order, or placing the audit in the
  oracle file.

### ORC-013: Distinguishing witness for a reusable boundary law

- **Trigger:** A fixed or generated oracle is cited as protecting a reusable
  conditional, threshold, or range law beyond its named examples.
- **Obligation:** The evidence MUST show a legal witness that reaches the law's
  premise and a nearby in-domain witness whose observation at the claimed
  checkpoint distinguishes the stated law from a plausible wrong boundary or
  consequence. If those witnesses are unavailable, the claim MUST be limited to
  the tested cases, and the reusable-law limit and its oracle owner MUST be
  recorded.
- **Acceptance evidence:** The test or review record names the wrong rule and
  shows which existing case rejects it. For a numeric threshold, cases on
  opposite sides are insufficient if a plausible misplaced threshold still
  produces every expected result in the tested matrix.
- **Not required:** Random generation, a permanent mutant, or exhaustive tests
  of every adjacent value for a deliberately bounded example.

### ORC-014: Controlled-premise handoff

- **Trigger:** A controlled provider or host supplies a premise material to an
  oracle result, and that result is cited as evidence for behavior with a real
  provider or host.
- **Obligation:** The evidence MUST identify that premise and either point to a
  receiving witness in which the real provider or host supplies the same
  premise, or mark the cross-boundary claim unresolved with an oracle owner.
- **Shared law:** When the controlled and real environments check the same
  law, the receiving witness SHOULD be another production driver for the same
  oracle. It
  reuses the oracle's law, model, history grammar or examples, and comparison.
  It supplies only its production entry point, premise control, and
  observation recorder. If such a witness states its own expected results, it
  MUST derive them from the oracle's model, or record why it cannot and the
  drift risk that follows. An independent second model for the same law is an
  ORC-011 formulation and needs that requirement's shared-fault hypothesis.
- **Acceptance evidence:** A reviewer can trace the specific event shape,
  ordering, error, or lifecycle condition from the controlled fixture to the
  receiving witness. A real-provider test of an unrelated ordinary case does
  not establish the handoff.
- **Not required:** An end-to-end run inside every component oracle. An oracle
  whose claim is explicitly limited to the controlled boundary does not need a
  real-provider witness to satisfy this requirement.

### ORC-015: Declared reach

- **Trigger:** A pull request adds or changes an important generated property,
  its history grammar, or its production driver, or cites one as evidence for a
  bug-class repair.
- **Obligation:** The property MUST declare the states that its changed or
  cited laws depend on, and MUST fail when generated histories reach a declared
  state fewer times than its stated minimum. Declare the states with
  `histories.states` in `oracleProperty` and supply `histories.constructed`
  builders that splice them into generated histories. The pinned API has no
  numeric minimum option. Enforce a normal campaign minimum of N with at least
  N randomized constructed builders that each list the state in `enters` and
  reach it. With multiple builders in the pinned API, their results MUST have
  distinct object identities or provably disjoint primitive values. Prefer a
  fresh object or array from each invocation. A single primitive-valued builder
  does not have this collision.
  Repeated primitive values or shared objects can replace an earlier builder
  in the framework's history-to-builder map and bypass its state checks. Each
  normal campaign checks one seed-derived construction from every builder.
  Confirm every builder's named state checks with missing-state controls, and
  verify that the reported counts meet N. These checks enforce the minimum.
  The pinned framework also invokes builders during generated runs, but it
  does not associate their fresh objects with their `enters` obligations.
  The property MUST separately check each builder's generated outputs against
  its named states, using the same production driver and state observations.
  A missing-state control MUST show that this check rejects a generated
  construction that omits a required state. Printed counts and additional
  random hits alone do not enforce either obligation.
  Literal fixed histories do not count toward required reach. A passing run
  count does not satisfy this requirement.
  An enumerated source runs every history, so it declares its states with
  `histories: { enumerated, states }` and needs no constructed history. Its
  `reach` test fails when no enumerated history enters a declared state
  (maintainer decision, 2026-11-10, in the `oracleProperty` contract).
  Every campaign uses `oracleProperty`. The framework removed the
  `legacyCampaigns` exemption list, and the vendored legacy reach helpers are
  deleted.
- **Acceptance evidence:** The pull request reports each declared state and how
  many histories reached it in the normal test run. A state that only a larger
  run budget reaches is reported as such.
- **Not required:** A declared state for every modeled transition. Declare the
  states that the cited laws need, so that reach stays honest about scope.

### ORC-016: Law-only oracle files

- **Trigger:** A file defines an oracle, its input grammar, or a generated
  campaign, including a compile-time type oracle.
- **Obligation:** The file MUST NOT contain ordinary example-based unit tests or
  standalone concrete type assertions. Fixed regressions MUST be inputs to the
  same independent model, production driver, and comparison used by the broader
  campaign. They MUST NOT restate their expected answers. A type oracle MUST
  apply a reusable independent type law to generated legal inputs.
- **Acceptance evidence:** A reviewer can vary the input without adding an
  expectation. Every retained regression and receiving production driver uses
  the shared judgment. Checker calibration supplies deliberately wrong
  observations to that judgment.
- **Does not satisfy:** Renaming a unit test, adding contract prose, enumerating
  fixtures with separate assertions, or wrapping fixed expectations in a
  property runner.
- **Not required:** Removing supplemental unit tests from ordinary test files,
  randomizing a deliberately exhaustive finite grammar, or executing runtime
  behavior to establish a source-level type law.

## A quick start

One way to supply that judgment is a small reference model. For a simple stateful test, choose a legal action, apply it to production and the reference, and compare the promised result at the agreed point. “After the action returns” may be the right point for one API; a callback during that action may matter for another.

For example, suppose a query promises IDs in rank order. We expect `[1, 2]`; production returns `[2, 1]`. A length check passes. A membership check passes. An ordered comparison fails. We exercised the query in all three tests, but only one observed the difference we cared about.

An **oracle** is the rule that judges that behavior. The **generator** chooses what to try. Keep those jobs separate: more executions cannot repair a comparison that ignores the promised order.

Before writing the loop, answer six questions:

| Question                         | What to write down                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| What is promised?                | The rule, its source and its limits.                                                                   |
| What can happen?                 | Values, actions and relevant action orders.                                                            |
| How will we know the answer?     | A simpler reference, another implementation, or a relation that must hold.                             |
| What are we actually exercising? | The production entry point and what the fixture supplies.                                              |
| What will we compare, and when?  | Rows, order, events or other promised behavior, at a named checkpoint.                                 |
| Why should we trust this check?  | Evidence the path ran, the comparison rejects the relevant wrong answer, and failures can be replayed. |

These are responsibilities, not six required classes. A small property may
answer them in a comment and twenty lines of code. A lifecycle suite may need a
separate model and production driver. Do not build a framework just to fill the
table.

An evidence card is an optional way to collect this information; it is not a
required file format:

```text
Law and source:
Domain and legal histories:
Reference or relation:
Production path and checkpoint:
Observed result and known omissions:
How to prove it ran and rejects a wrong answer; how to rerun:
```

An intentionally partial oracle is still useful. A rule that rejects duplicate completion cannot prove the rows are correct, but it can protect a real promise. A fixed regression can preserve a valuable history. Prefer an oracle that generalizes a bug's missing distinction where practical; keep the fixed witness when it adds clarity or reach. Randomness is not what makes either test trustworthy.

Some concurrent contracts allow several results. In those cases, the reference must allow that freedom rather than invent one required order. We will return to that after establishing how to record an execution.

## Write the oracle as executable subsystem documentation

ORC-003 requires literate programming for every oracle and generated-history
test. Prose and executable code together teach humans and agents the subsystem
contract. State what the system promises and explain why each observable result
follows from the model. The guidance below explains this requirement.

This does not make the model the source of product policy. Derive the contract
from an approved API, architecture document, established behavior, or design
decision. The file then keeps that contract, its model, and its production
evidence together.

Two small examples show the form:

- [`load-subset-transaction-refinement-oracle.test.ts`](https://github.com/TanStack/db/blob/main/packages/db/tests/query/load-subset-transaction-refinement-oracle.test.ts)
  explains when an abort can still cancel an on-demand load.
- [`fifo-retry-oracle.property.test.ts`](https://github.com/TanStack/db/blob/main/packages/offline-transactions/tests/fifo-retry-oracle.property.test.ts)
  explains why a ready transaction waits behind a delayed FIFO head.

### Name oracle files consistently

Use `oracle` in filenames that own an independent expected-result computation,
state model, differential or metamorphic comparison, or reusable law checker.
A separate module that defines that model, checker, or its history grammar also
qualifies. Identify the mechanism in the code before applying the name.

An oracle file holds only oracle tests, and it registers them only through
`oracleProperty` (maintainer decision, 2026-11-11). The property takes the
parts: the check compares production observations with the model or with a
second formulation, and the grammar is the generators that produce legal
histories. Each kind of oracle test has its place in the property:

- A generated history runs through the check in the property's campaigns.
- A fixed history, such as a fixed regression, is a `histories.fixed` entry.
  When the grammar cannot produce it, it is a history of an enumerated
  property with the same driver, model, and check, and that property's
  limits say so.
- A case of a finite table is an enumerated history.
- A calibration shows that the check rejects a wrong answer (ORC-006). It is
  a `calibrations` entry: a corrupted trace or a mutant driver.
- A grammar calibration shows that the generators reach the states that the
  laws need (ORC-004, ORC-015). It is a declared state, in `states` with a
  constructed history, or in `measured`.
- A type-level law runs the type checker in the property's driver, over
  generated TypeScript inputs.

Any other test is an ordinary test, even when it asserts a contract. An
existing one belongs in an ordinary test file beside the oracle, and a branch
adds no new one (the unit-test ratchet in AGENTS.md). That includes a test that
compares production with a hand-written value, and a model-rule expectation
that steps the model and checks one rule against its authority: it runs no
production, so it can never kill a production mutant. A finite table of
hand-written expected values selected by a test's parameters is not a model.
The `oracle/no-unit-test` lint rule reports every registration in an oracle
file other than a complete `oracleProperty` call. Files named `oracle-*`,
such as `oracle-config.ts`, are the shared oracle machinery and register no
oracle.

An oracle file also registers no test through a helper from an ordinary module.
The rule reports a call to such a helper, because the helper's tests then appear
under the oracle file. The ordinary runner registers those tests, and passes the
shared suite a registrar when the suite needs one. A helper from an oracle-named
module is linted on its own, so the rule does not report a call to it. An
`oracle-` machinery module, such as `oracle-config.ts`, is not linted, so the
rule judges a call to its helpers as it judges an ordinary module's.

An oracle file names the production code that it judges in the `owns` list of
each `oracleProperty` call: `oracleProperty({ id, law, owns: [...], ... })`.
An entry is a source path relative to the package (`src/x.ts`), or one of its
functions with its static call tree (`src/x.ts#fn`, `src/x.ts#Class.method`).
The gap report (`pnpm gap-report`) reads the list without running the file, so
write it in the call as a non-empty array of string or template literals,
under the key `owns`: no spread, variable, computed list, or quoted key. A
file with several calls repeats the
list on each call; the gap report judges ownership per file, as the union of
its lists. A file that registers through a wrapper, such as a shared
conformance suite, passes the list in the wrapper call's options literal
(`registerX({ property, owns: [...], ... })`). The gap report reads `owns`
from an object-literal argument of any call, and the wrapper forwards it
unchanged to `oracleProperty`.

A law has no owner field. Code ownership by people and teams belongs to
CODEOWNERS (maintainer decision, 2026-11-10). The coverage map's oracle owner
is a different concept: the file that owns a law's judgment.

ORC-016 keeps ordinary unit tests and concrete type assertions out of oracle
files. Fixed regressions run through the shared law; existing supplemental
examples live in ordinary test files, and the unit-test ratchet adds no new
ones.

An ordinary example or regression does not need this suffix merely because it
asserts a contract. The same applies to concrete type assertions, fixtures,
registration wrappers, and generic runner utilities. A production driver that
only invokes production or records observations remains support. Coverage-map
inclusion, parameterization, and contract prose alone do not establish oracle
ownership.

Count oracle owners, model/checker definitions, production drivers, and other
support separately. Several files may execute one shared oracle, and one file
may contain several oracle mechanisms. A filename is a discovery aid, not
evidence of guide conformance. Preserve runner suffixes such as
`.property.test.ts`, `.test-d.ts`, and `.spec.ts`. Update imports, test
commands, replay selectors, and current coverage links whenever an oracle file
moves.

### Keep five responsibilities distinguishable

ORC-003 requires these responsibilities to remain distinguishable even when
they share one file:

| Layer | What it must answer |
| --- | --- |
| Contract | What does the subsystem promise, and where is the boundary? |
| Model | What is the smallest independent rule that predicts public results? |
| History grammar | Which values, actions, relationships, and schedules can occur? |
| Production driver | Which real entry point and event boundary does the test exercise? |
| Refinement check | Which public observations must agree with the model, and when? |

Do not create five classes merely to match this table. A short file can use one
opening comment, one pure model function, a generated input, a production
fixture, and assertions. A large state machine can split these layers into
separate modules when that makes each layer easier to review.

### Lead with the law

Under ORC-003, state the contract and its limits before introducing test
mechanics. Start with a question or a direct statement of the problem. Explain
why a normal example can miss the failure.

Put the central law beside the model too. The opening comment supplies context.
The local comment lets a reader check the model without searching the file.
These comments are not duplicates when they serve those separate jobs.

For example:

```ts
// Publication is the boundary. An abort before publication rejects the load
// and discards the row. An abort after publication starts resolves the load
// and keeps the row visible.
function expectedOutcome(phase: AbortPhase): ExpectedOutcome {
  // ...
}
```

### Make the model easy to distrust

Prefer a pure function or a small state transition. Keep production queues,
caches, classifiers, and helpers out of the expected result. A reader should be
able to challenge the model without first learning the implementation.

Name partial models honestly. If a model predicts rows but not callback counts,
say so. If several outcomes are legal, return the permitted set or relation. Do
not hide policy in scattered assertions outside the model.

Check every modeled public fact at each relevant boundary. During the FIFO
rewrite, prose exposed that the first draft modeled calls but checked outbox
ownership only at the end. Moving both observations into one state model made
the test and the documentation agree.

### Decompose the model by law

A reference model can become as hard to trust as production. Do not keep adding
state until it becomes a second implementation of the subsystem.

Treat the oracle as a small graph when the contract has independent laws:

- A node owns one coherent rule and the least state needed to predict it.
- An edge records a real dependency between two rules.
- The production driver can feed the same action to several nodes.
- The refinement check composes their observations at the named checkpoint.

For example, demand generations, facade identity, and callback coherence can
use separate models. They share actions, but they do not need one controller
that reproduces every production queue and cache. A failure then names the law
that diverged. A reviewer can also inspect each rule without learning the rest
of the subsystem.

Do not split state that a legal next action can observe only as a whole. Use the
distinguishing-history test: if two states look equal to the proposed nodes,
can one legal next action produce different promised results? If yes, add the
missing edge or keep that state in one model.

Decomposition does not mean one model per assertion. Group facts that form one
state machine. Keep independent policies separate. When an integrated promise
spans several nodes, add a relational check across their outputs instead of
merging their internal machinery.

This graph is a reasoning tool, not a required test framework. Plain functions
and Maps are often enough.

### Treat the input domain as a grammar

Before choosing arbitraries, describe the language of legal cases. A useful
grammar separates three kinds of fact:

- **Dynamics:** actions and transformations that move the system.
- **Constraints:** invariants, interfaces, and forbidden combinations.
- **Boundary conditions:** starting state, scale, provider behavior, and value
  domains that limit where the rules apply.

Freeze the contract first. Mark which rules come from an API or architecture
document and which rules the test author inferred. Then map containment,
overlap, and dependency. Do not force overlapping concerns into a tree merely
to make the generator neat.

ORC-004 requires four controls before a generated property claims grammar
coverage:

1. **Reconstruction:** Can the grammar rebuild every known valid witness?
2. **Ablation:** Does removing each axis, rule, or overlap lose a promised case
   or admit a forbidden one?
3. **Range:** Does an independent marginal case require only new parameter
   values, or does it expose a missing rule?
4. **Exclusion:** Can the grammar reject a nearby invalid history or state?

Generate adjacent valid forms from this grammar. Do not take a flat Cartesian
product of unrelated axes merely because the tool makes that easy. When the
contract does require a product, add a calibration assertion that proves every
declared cell appears once.

This approach exposes two common false greens. A grammar that cannot reconstruct
a known bug omits a path. A grammar that generates valid and invalid histories
without distinction makes skips and classifiers carry hidden policy.

### Use controlled technical English

Write prose that another agent can parse without asking what a term means:

- Use active voice and short sentences.
- Give one state or event one name. Do not rotate synonyms.
- Define necessary domain terms when they first appear.
- Keep lowercase `must`, `may`, and `does not` exact when they describe a
  product contract. Only the uppercase keywords in the numbered ORC blocks
  define guide conformance.
- Use a list for three or more phases, actions, or conditions.
- Avoid metaphors when a boundary or transition has a precise name.
- Explain laws, causes, omissions, and checkpoints. Do not narrate clear code.

Aim for no more than 25 words in a descriptive sentence. Keep a longer sentence
when splitting it would lose a condition or change its force. Clarity is the
goal. A low word count is not.

### Use production vocabulary

The model and production code must use the same term for the same concept. Read
the [project glossary](glossary.md) and the subsystem architecture before naming
model states, actions, or observations.

Shared vocabulary does not weaken model independence. Reuse a production term,
not its queue, cache, transition helper, or semantic implementation. If the
model deliberately combines or splits production concepts, declare that mapping
beside the model. Never give a model-only convenience the name of a stronger
production concept.

Check the causal grammar as well as the nouns. Demand starts an acquisition
attempt. Adapter acceptance establishes a physical acquisition and its lease.
Committing source writes produces an applied receipt. Publication exposes one
coherent public snapshot. Adapter acceptance, promise settlement, applied
settlement, and publication are different boundaries even when one synchronous
execution crosses all four.

Avoid unqualified words that hide those distinctions. Name a `sync run`,
`public snapshot`, `logical subset owner`, or `window-operation generation`
rather than a generic session, state, owner, or generation. When production
renames a concept, update its glossary entry and the models that represent it in
the same change.

### Audit prose, model, production driver, and observations together

Treat the layers as separate claims. Compare each pair during review:

1. Does every promise in the prose have a model rule?
2. Does the model retain every distinction that a legal next action can expose?
3. Can the history grammar reach each modeled transition?
4. Does the production driver exercise the named production path and event
   boundary?
5. Does each modeled output reach an assertion at the promised checkpoint?
6. Can the recorder represent duplicate, missing, reordered, or partial output?
7. Does any assertion impose behavior that the contract and model do not state?
8. Do prose, model, production driver, and production use the glossary's
   canonical term and transition grammar for each shared concept?
9. Does every model-only term declare how it maps to production, or that it has
   no production counterpart?

This comparison is a useful audit instrument. ORC-012 requires outcomes for the
applicable numbered requirements, not these questions or their answers in the
test file. If the prose cannot explain an assertion through the model, the model
may be incomplete. If the model predicts a fact that the test never observes,
the test may be false green. If the production driver cannot create a named
phase, the prose claims more reach than the test has.

### Keep the prose proportional

ORC-003 requires explanatory prose and five visible responsibilities in every
oracle and generated-history test. A focused regression that is not an oracle
can remain short when its name and setup already state the whole contract,
but it does not replace applicable oracle coverage.

Mandatory structure does not mean five classes or a long essay. A compact
oracle can state its contract and limits in one opening comment, keep a pure
model beside it, define a small grammar, drive the production entry point, and
compare the promised observations at a named checkpoint.

As a starting budget, add only prose that helps a reader answer one of the five
layer questions. After the first draft, remove comments that only translate the
next line of code into English. Run the test after the rewrite. A documentation
edit that weakens the executable law changes behavior.

## Build one small oracle

We'll build a small reference model as one example of the approach. The following is an **illustrative contract**, not a specification for every TanStack query:

- Rows have unique integer `id` values and finite numeric `rank` values.
- Rows sort by ascending rank, then ascending ID.
- A nonnegative integer width chooses the first rows; width zero returns none.
- Each action inserts an absent ID, changes the rank of a present ID, or deletes a present ID.
- After an action has been applied, the ordered visible IDs must match a full recomputation.

Here is the completed card for this example:

```text
Law: sort by rank then ID; return the first width IDs after each action.
Source: the illustrative contract above.
Domain: finite numeric ranks, unique integer IDs, legal insert/update/delete.
Reference: independent Map, fully sorted after every action.
Production path: the ordered-query entry point, after each action is applied.
Observe: the complete ordered IDs; not row values or callback counts.
Prove it ran: record applied actions and executed comparisons.
Challenge: the comparison must reject [2, 1] when [1, 2] is required.
Replay: retain the action list and width, plus the harness's replay inputs.
```

The production path still needs its concrete API name when this card becomes a real integration test. The example does not establish row-value, notification, locale or asynchronous-loading behavior.

### Start with agreement, then the model

Our expected answer is an ordered list of IDs. We may ignore internal tree nodes. We may not sort the actual IDs before comparison: doing so would erase the ordering bug.

The reference can store all rows in a `Map` and sort from scratch. It does not need production's tree, incremental caches or rank maintenance:

```js
function expectedIds(rows, width) {
  return [...rows.values()]
    .sort((a, b) => a.rank - b.rank || a.id - b.id)
    .slice(0, width)
    .map((row) => row.id);
}
```

Keep the reference's records separate from production's records. If production mutates a shared object and thereby changes the expected answer too, the two sides can agree for the wrong reason. Here, copying the two numeric fields is enough. Richer values need a copying or identity policy suited to their contract—not an automatic appeal to JSON serialization.

Independent code also needs independent reasoning. Calling production's comparator from this reference would make comparator defects invisible to this particular comparison. Reuse mundane test mechanics when useful, but name any semantic helper both sides trust. A small model is easier to inspect; it is not correct merely because it is small.

### Turn examples into histories

Take two rows: `(id: 1, rank: 2)` and `(id: 2, rank: 1)`, with width two. The expected IDs are `[2, 1]`. Change row 1's rank to zero and they become `[1, 2]`. Delete row 1 and the answer becomes `[2]`.

That is a history: a starting state followed by actions. The generator can produce many such histories while the same reference computes each answer.

The integration loop below is pseudocode; the named production driver operations
are not TanStack APIs:

```text
create independent model and production fixture
for each generated action:
    require action to be legal in the model
    apply action through the production driver
    apply action to the model
    reach the contract's applied checkpoint
    compare production's visible IDs with expectedIds(model, width)
finally:
    clean up the fixture without hiding the original failure
```

For this settled-result law, no intermediate publication claim follows. If atomic publication is also promised, record callbacks during the action; a read afterward cannot recover a transient tear.

For this example, choose only actions that are legal now:

| Current model        | Available choices                                                |
| -------------------- | ---------------------------------------------------------------- |
| Empty                | Insert an unused ID.                                             |
| Contains ID 1        | Insert another ID; update 1; delete 1.                           |
| Contains IDs 1 and 2 | Insert another ID; update either live ID; delete either live ID. |

After choosing an action kind, choose its key from the applicable set. This is constructive generation: build a legal case rather than repeatedly discard illegal ones. Another valid approach generates commands with applicability checks and skips those that cannot run. Either way, count executed actions; a long list of skipped commands may do little work.

Shrinking means reducing a failing input or action list while keeping its failure. Design action dependencies so the smaller histories remain meaningful; don't disable shrinking merely because the test is stateful. The [fast-check model guide](https://fast-check.dev/docs/advanced/model-based-testing/) describes commands and replay; check the installed version before copying an API recipe.

Include fixed histories for the structural cases that matter: no rows, width
zero, a boundary tie, and repeated changes to one key. Exhaust a small domain
where that is cheap. Then randomize values and longer legal histories. Fixed
cases, bounded enumeration and random exploration do different jobs; overlap
between them is not a defect.

### Run fixed and random campaigns with direct replay

A fixed campaign seed always generates the same cases. This makes a useful
history stable, but it does not explore new histories on later runs. Do not
describe a fixed-seed property as random coverage.

Under ORC-007, every important generated property runs in two campaigns:

1. Run a fixed campaign seed that preserves a known useful campaign.
2. Run without a campaign seed so fast-check chooses a new seed.

When the random campaign fails, retain the reported seed and shrink path. Give the
suite environment variables or another checked replay interface. The replay
input must select both the seed and the path. A seed alone reruns the
campaign but might not stop at the same reduced counterexample.

`fc.commands` reports another value named `replayPath`. It records which
generated commands were eligible as the model changed. Capture that command
replay path separately from `fc.assert`'s shrink path and pass it back through
the `replayPath` option of `fc.commands`; the assert seed and path alone do not
fully specify a command-model replay.

When replay inputs are present, run only the requested replay. Do not spend
time on the fixed campaign before reaching the failure the developer asked to
reproduce.

The pinned `oracleProperty` registers each constructed history and the generated
histories as separate campaign units. A generated source's path replay also
requires `TANSTACK_DB_ORACLE_UNIT`, copied from the failure's `Replay:` line.
For example, `random seed: generated` selects the generated histories; a named
construction has its own unit. A path belongs to that unit's stream. Adding a
unit to an older command can require translating its path; retain the original
coordinates as historical evidence. Enumerated sources and direct fast-check
receiving witnesses do not use these generated-unit coordinates.

The fixed and random campaigns must use the same property, generators,
observation recorder, refinement check, and run budget. Only their seed source
may differ. This keeps a random failure eligible for promotion into a fixed
history or the fixed-seed campaign.

[`fifo-retry-oracle.property.test.ts`](https://github.com/TanStack/db/blob/main/packages/offline-transactions/tests/fifo-retry-oracle.property.test.ts)
shows this shape. Its fixed-seed campaign preserves one scheduler campaign. Its
second campaign uses a random campaign seed by default. To replay its recorded
failure, set `TANSTACK_DB_ORACLE_PROPERTY=offline.fifo-retry` with
`TANSTACK_DB_ORACLE_SEED`, `TANSTACK_DB_ORACLE_PATH`, and the reported
`TANSTACK_DB_ORACLE_UNIT`. The fixed-seed campaign stands aside, and the selected
random unit runs the recorded path once. The offline
oracle owners' other properties use the same variables and name their own
properties, such as `offline.leadership.stale-read` and
`offline.settlement.retry-decision`.

Do not use a larger random run count as a substitute for structural reach.
Fixed histories force rare boundaries. Bounded enumeration proves small finite
domains. A stress job increases sampling depth. Record each form separately.

### Make the comparison prove its usefulness

Suppose the update test only asserts that the result changed. Returning `[]` passes that assertion. Keep the update—it is a useful cause—but compare against `[1, 2]`.

Now test the check against a known bad _actual_ answer:

```js
function sameOrderedIds(actual, expected) {
  return (
    actual.length === expected.length &&
    expected.every((id, index) => actual[index] === id)
  );
}

sameOrderedIds([1, 2], [1, 2]); // true: the allowed answer
sameOrderedIds([2, 1], [1, 2]); // false: correct members, wrong order
sameOrderedIds([], [1, 2]); // false: an arbitrary changed answer
```

In the test harness, assert those outcomes rather than merely calling the function. This calibrates the comparison; a production mutant that reverses results would test whether the whole fixture carries that fault to the assertion. Separately, confirm that the integration test reached the production boundary it names. Checker sensitivity and path reach are different claims: a perfect comparison on an unused code path protects nothing there.

When production fails, keep the original history and the first mismatching checkpoint. Reduce the history while requiring that same violation, then retain the small witness with the broader property. That gives us both a readable explanation and more ways to encounter the class of failure.

### When a full reference is not the best fit

The `Map` works because the answer is cheap to compute independently. Other promises support other judgments:

| Method                          | Useful judgment                                                    | Important limit                                                             |
| ------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Simple model                    | Recompute the allowed result or step a small abstract state.       | The model can omit a meaningful distinction or encode the wrong rule.       |
| Differential comparison         | Run equivalent work through another implementation or formulation. | Both paths can share a bug; their semantics must actually agree.            |
| Metamorphic relation            | Transform an execution and check a relation between the answers.   | The transformation's premises must hold.                                    |
| Partial invariant               | Check a specific promise such as no duplicate completion.          | Passing says nothing about unobserved properties.                           |
| Recorded regression or snapshot | Preserve a known execution and expected result.                    | The stored result needs justification; recording it does not make it right. |

Choose the smallest authority that answers the question. Combining complementary checks can help; making every test compute every possible observation usually does not.

## Keep only state that can matter

A reference becomes suspicious when it starts to look like production. But removing fields until it looks simple is not a sound design method either. Which distinctions can we safely discard?

Consider this **illustrative support model**. An acquisition handle supports a row. Replacing handle `a` with `b` transfers that support. Releasing a retired handle is a legal no-op. We observe support, not whether a provider physically deletes a source row.

| History                                              | Current supported rows | Live support count |
| ---------------------------------------------------- | ---------------------- | ------------------ |
| Acquire `a` supporting `x`                           | `{x}`                  | 1                  |
| Acquire `a`, then replace it with `b` supporting `x` | `{x}`                  | 1                  |

The rows and count look identical. Now release `a`. The first history loses support for `x`; the second retains it through `b`. A model containing only rows and counts cannot answer both correctly.

This gives the reasoning required by ORC-008: **find two states the model treats
as equal, then try a legal next action that could distinguish them.** If their
promised observations diverge—or an action is legal in only one—the model erased
something relevant. The evidence may be an argument or a preserved witness; a
separate executable test for every state field is not required.

The witness tells us to retain the ownership distinction here. It does not prove the revised model handles every retry, pending completion or replacement race. Nor does it require every real API to accept retired handles: if the actual contract rejects them, model that rule instead.

### Know where the expected answer comes from

There are two questions behind “the model says so.” Who established the behavior? And which state determines the observable?

An example from the archive makes the risk concrete: a finite model represented scores only up to three, turning `score > 3` into an empty predicate. The model had lost permitted values; that was not a reason to change production semantics. A separate ordering correction concerned which state owned the position: the model used locally edited values where the relevant contract used source state. The case notes retain that distinction; neither historical correction defines today's operator contract. See the [case notes](oracle-test-notes.md#historical-cases).

Before changing production to satisfy a red test, check the contract, representation and comparison. A genuinely unresolved product choice belongs with its owner. A missing value in a finite model belongs in the model. References—including newly written specifications—can be wrong.

Review the accusation and suggested fix separately. In one recorded adapter episode, returning a Promise created an acquisition lease even when it later rejected. Clearing ownership on rejection looked like cleanup but reportedly leaked that release obligation. The concern was useful; that repair did not follow from it. Other adapters may use different acquisition rules.

Projection deserves the same care. Removing internal metadata from a public-value comparison can be valid. Removing a contractual virtual field because it is called “metadata” cannot. Write down one difference the comparison may ignore and one it must retain.

## Generate histories that reach the problem

Once the reference can distinguish relevant states, the generator must put production into them. Random payloads alone do not create ownership reuse, failed startup or work after recovery.

Look for relationships and transitions: same key versus fresh key; one owner versus a surviving sibling; reject before versus after acquisition; release before versus after completion; recover, then perform another operation. Keep healthy peers alive where isolation is part of the promise. A test that ends at “recovery succeeded” may never reveal broken next-use state.

Fresh disjoint rows can simplify a fixture while excluding the retired-key interaction it needs. Repeated `true` leadership reports do not cover `true → false → true` while earlier work is pending. These are different histories, not merely different random values.

### Control the event, not just its returned Promise

Async operations can have several boundaries:

```text
request invoked → response delivered → writes applied → view published
                                      ↘ returned Promise settles
```

That diagram names possible events, not a universal required order. The API contract must say which events precede which others. The test must control and observe the ones its claim depends on.

If `setWindow` applies work eagerly, delaying its returned Promise does not delay that work. In an earlier harness, an unconditional `await` let a queued microtask repair a same-turn mismatch before the assertion ran. A test that reads only settled state could not expose the earlier observation. Likewise, an equal initial window change can repair startup before startup is checked.

Put an explicit hold or release at the event you need to control. For example, a fixture testing visibility before application can arrange this illustrative sequence:

```text
production requests data
fixture receives the response but holds delivery of its writes
test records the visible state while that delivery is held
test releases write delivery and lets production apply it
test records the visible state at the promised applied checkpoint
```

The fixture must really hold write delivery. If it delivers the writes and only
delays returning from its load function, it controls a different event. Whether
the returned Promise settles before or after application is a separate contract
question. Record publications during the held interval if the promise concerns
what users can see then. A scheduler is helpful only within the boundaries it
controls; a campaign seed cannot schedule arbitrary external I/O. The
[fast-check scheduler documentation](https://fast-check.dev/docs/advanced/race-conditions/)
explains the distinction between an operation's lifecycle and delivery of its
result.

### Treat production driver timing helpers as premises

A production driver often needs helpers such as "wait until the request is
blocked" or "let the message reach the worker". Each helper establishes a
premise. If a helper does less than its name says, every production driver
that uses it can go green without reaching the history.

In one [recorded case](oracle-reviews/pr-2213-opfs-close.md), a production
driver loop shared by the Node and Chromium production drivers gave back a lock
in the same turn in which it submitted close. The close message was still
crossing a task boundary, so the earlier request finished first. Close never ran
during the wait, and both worker mutants passed both production drivers. The
loop had a premise check for "a request waits for the lock", but it had none for
"close arrives during that wait".

For each timing helper, do one of these:

- Assert the premise at its checkpoint, for example from a lock inventory or a
  delivery counter.
- Show that the history rejects a mutant that it can distinguish only when
  the premise holds. This is calibration under
  [ORC-006](#orc-006-checker-calibration).

A helper that waits a fixed time does not prove delivery. It still needs one
of the two checks above. State its time bound beside the helper.

### One matrix can need two schedules

The historical four-receipt settlement fixture shows why enumerating more positions is not enough. A receipt here is a completion obligation for a portion of applied work. The tested contract required success to await the relevant receipts and failure not to wait for unrelated later work.

For each selected receipt, two schedules asked different questions:

| Question                                  | Hold and release pattern                                           | Observation                                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Can settlement ignore this receipt?       | Keep it pending; apply every peer.                                 | The request must still await this obligation.                                                                                       |
| Does its rejection wait for a later peer? | Apply earlier receipts; leave later ones pending; reject this one. | Observe the exact rejection while later work remains pending, and compare the intact partial rows with the expected applied prefix. |

Number the four receipts `r0` through `r3` and select `r1`. In the omission branch, apply `r0`, `r2` and `r3`, hold `r1`, and check that the request remains pending. In the rejection branch, apply only `r0`; hold `r2` and `r3`; reject `r1` with error E. Before releasing either later receipt, check rejection with E and the exact rows from the applied prefix. The fixture's application action must control applied work, not merely rename a Promise resolution.

Resolving every peer first isolates omission but removes the pending sibling needed to expose delayed rejection. At the terminal receipt there is no later peer, so that cell cannot distinguish this delay. An empty expected prefix at the first receipt is valid; do not require nonempty rows just to prove the test ran.

The archive reports that an `allSettled` mutant failed by timeout in this fixture. That is evidence about delayed rejection, not proof that every row or error assertion rejected a wrong value. Keep the two claims separate.

Widening a generator can lose reach in two ways. A rewrite may remove a previously possible complete history, even while adding a dimension. Or a larger domain may make a useful history rarer at the same run budget. Neither means a true superset contains fewer cases; it means possibility and sampling frequency need separate checks.

### Make the fixture respect the responsibility boundary

A test provider can accidentally fix the consumer. One reported pagination fixture removed already-delivered rows before applying the requested limit. That supplied progress the consumer had not requested and hid repeated-page behavior.

Contrast a provider whose job is to gather several backend pages to satisfy one requested offset and limit. Its internal draining loop may be legitimate. The location of code in a test helper does not decide which case it is. State what the request asks, what the provider promises, and which progress production must arrange.

The same discipline applies to reentry. If a callback conditionally triggers the second operation, assert that the callback and trigger occurred. “If reached, check it” is a useful conditional claim, but it is not evidence that reentry was tested.

ORC-013 asks a different question from whether the fixture ran: would the
tested cases reject a plausible wrong interpretation of the reusable law? A
conditional assertion needs a legal case where its premise is true. A finite
threshold matrix needs a case close enough to the boundary to distinguish the
promised cut from a plausible displaced cut. The claim can instead remain about
the named cases; record the broader law as open rather than stretching the
matrix's result.

ORC-014 applies only when evidence crosses from a controlled premise to a
real-provider or host claim. Name the exact premise being transferred. For
example, a controlled callback can judge a component's response to an event;
claiming that a real provider emits that same event under the relevant
conditions needs a receiving witness. A declared controlled-boundary limit is
an honest scope, not a failed component oracle.

An oracle covers a design space, and each environment supplies one production
driver for it. When Node and a browser must satisfy the same law, put the law,
model, histories, and comparison in one module. Then give each environment a
production driver for its entry point, premise control, and observations. The
production drivers may run in different test runners, but they do not each
restate the expected results.

The OPFS request-order oracle shows the layout.
[`opfs-request-order-oracle.ts`](https://github.com/TanStack/db/blob/main/packages/browser-db-sqlite-persistence/tests/opfs-request-order-oracle.ts)
owns the law, the model, the fixed histories, the production driver loop, and
the comparison. The
[Node driver](https://github.com/TanStack/db/blob/main/packages/browser-db-sqlite-persistence/tests/opfs-request-order-oracle.test.ts)
and the
[Chromium page driver](https://github.com/TanStack/db/blob/main/packages/browser-db-sqlite-persistence/e2e/opfs-request-order.opfs.ts)
supply the entry point, access-handle control, database names, and result
reporting. The Node driver also generates random histories from the same
grammar. Neither production driver states expected results, and both feed the
same comparison. The
[Chromium spec](https://github.com/TanStack/db/blob/main/packages/browser-db-sqlite-persistence/e2e/opfs-request-order-witness.opfs.spec.ts)
checks for page errors, a completed run, one result per example, and no
violations. It states no expected results either. A witness that restates
expected results needs the record that ORC-014 describes.

## Observe what the contract promises

Reaching the right state still leaves a choice: what evidence survives the test harness?

Select observations from the actual promise. Membership, values, order, multiplicity, callback boundaries, downstream views, error identity, settlement timing, durable storage and resource ownership are not interchangeable. No suite needs all of them merely because they exist.

If an unprojected sort field changes, compare the expected new ordering, not just whether the array changed. If a callback count matters, assert the count before looping through callbacks; a loop over no callbacks checks nothing. If a failed write must not reach storage later, reconstruct persisted data after a later successful operation. The assertion should separate the specific wrong behavior from the allowed one.

### Let the recorder represent violations

It is useful to make generated inputs legal. It is dangerous to make recorded outputs incapable of being illegal.

Suppose production completes the same request twice. A request-keyed map that stores only the last completion collapses the violation. Record both events, then assert the promised count. Keeping the raw list alone is not enough if the final report folds it back into a map and loses the duplicate.

Similarly, do not reset a delta tracker before checking unchanged anchors, discard negative weights merely because the final relation should be nonnegative, or normalize away contractual order. Normalize only what the chosen comparison permits.

### Check incremental results and publication separately

This section and the next are deeper branches for incremental-query and cross-formulation tests. If you are building an ordinary collection test, continue with [testing the test](#test-the-testand-keep-the-same-failure) and return when these comparisons become useful.

An incremental engine emits changes. A reference often computes a whole result. Compare compatible objects: accumulate the changes, then compare that state with full recomputation at the promised logical point. Inspect individual batches too when the contract makes their boundaries visible.

DBSP formalizes the computational relation as `QΔ = D ◦ Q ◦ I`: accumulate input changes, run the ordinary query, then take output differences. Equivalently, accumulating the incremental output should agree with querying the accumulated input. This is a useful source of laws for db-ivm. It does not choose whether a client may see a partial publication, when readiness changes, or what cancellation means. [DBSP paper](https://www.vldb.org/pvldb/vol16/p1601-budiu.pdf).

A final correct snapshot cannot establish that every earlier callback was coherent. The recorded graph-history case used asymmetric changes to expose an old-left/new-right publication that a later settled check would miss. Choose observation points that can distinguish the promised failure, rather than adding delays until the result is stable.

When scheduling legitimately allows several results, check for **one permitted explanation of the observed history**. Do not approve each field against a different allowed execution: those individually permitted pieces may never coexist. In specification terms, refinement means implementation-visible behaviors are permitted by the specification. A bounded test checks sampled histories; it is not a refinement proof. Nor can an accepted finite prefix prove eventual completion. [Refinement mappings](https://lamport.azurewebsites.net/pubs/abadi-existence.pdf).

### Compare formulations when a model might share the bug

Even a plain reference can copy an incorrect semantic assumption. A second formulation gives another way to disagree.

This is the conditional requirement in ORC-011, not a universal requirement for
every oracle. It applies after a plausible shared semantic fault and a
meaningfully different formulation have been identified.

For a suitably scoped includes query, compare nested results with per-parent standalone queries or a flat join regrouped by parent. First state how empty parents, duplicates, ordering and projection match. A transformation that changes the answer is not an oracle for equivalence.

SQLancer names ternary logic partitioning, or TLP, as one such strategy: compare a query with recomposed predicate partitions. Here is a simple illustration of the partition relation, not a verified TanStack recipe: give every occurrence in an input exactly one label—true, false or unknown—according to the same predicate. Recombining all three groups, retaining every occurrence once, recovers that input. NULL behavior, aggregation and ordering need explicit treatment before turning this into a library recipe. It is not a license to split an arbitrary limited query into independently limited pieces. [SQLancer's oracle inventory](https://github.com/sqlancer/sqlancer).

Metamorphic testing is the broader idea: transform an execution and check a known relation between the answers. Incremental-versus-recompute checks and legal history transformations can serve similar roles. They need not know one answer in advance, but they still need a justified relation.

Agreement across two paths is not proof of independence. NoREC's database experiments report shared operator faults and a copied join path that concealed a bug; count comparison can also miss wrong rows with the right count. Use differing formulations for the faults they can separate, not as an automatic second vote. [NoREC paper](https://arxiv.org/pdf/2007.08292).

## Test the test—and keep the same failure

“The suite passed” compresses several claims. Was the property selected? Did it run? Did it reach the intended path? Did its comparison execute? Would that comparison reject the fault under discussion?

Treat those as separate evidence. A replay registry can contain a property nobody invokes. A multiplier can be parsed without changing the run count. A no-op assertion can leave a campaign green. Use a positive execution witness and a deliberate wrong-result control where those claims matter.

Mutation testing changes production code deliberately to challenge tests. Record what happened, not just whether a mutant was “killed”:

- A value assertion rejected the intended wrong answer.
- A timeout exposed a missing progress obligation.
- Setup failed before reaching the comparison.
- Execution failed outside the intended comparison after setup, such as a crash.
- The changed code never ran.
- The mutant survived, or the change was equivalent within the tested domain.

These results call for different conclusions. If deleting one clause leaves the same obligation enforced elsewhere, survival does not show the obligation unnecessary. If the test kills a compound change, it may not distinguish each part. Research on mutation testing does not supply a conversion from a score to the probability that this library is correct; the [reading notes](oracle-test-notes.md#research-and-further-reading) preserve those limits.

### Preserve the violation, not merely a red exit

Shrinking makes failures explainable by removing irrelevant values and actions. A smaller legal history that fails during setup is not a reproduction of an original torn publication. Require the original failure predicate: the violated law, the relevant observation point, and the distinguishing evidence.

Keep the original trace beside the reduction. Record which property ran and which checkpoint replay reached. “Ran, but did not reproduce the original mismatch” and “failed before reaching the comparison” are useful outcomes; neither should be labeled successful reproduction.

Capture evidence before cleanup can change it. The historical publication fix copied the batch list before rollback; that preserved the needed local evidence, not universal deep immutability. An outer copy may still hold mutable values. A serializer may lose object identity or reorder arrays. Choose capture rules for the law and retain an original representation when normalization would erase the disputed distinction.

Cleanup also has three separate jobs: preserve the primary failure, retain
secondary cleanup diagnostics, and release resources. Reporting the first error
does not prove the other two happened. Avoid letting a cleanup exception replace
the mismatch that started the investigation. “Separate” means distinguishable
in the report; an `AggregateError` may preserve the primary error as its cause
and each cleanup diagnostic in its errors.

A useful failure report contains:

```text
Law and source; requested property and actually executed target/path
Code/dependency version; relevant environment
Seed/path and explicit action or schedule trace
Reached checkpoint; expected versus actual observation
Original trace; reduced trace; reproduction result
Primary failure; separate cleanup diagnostics
```

Check replay commands against the installed tool. A campaign seed is not a
recording of the network, operating system or every Promise. If a challenge
influenced the design, keep it as a regression or tuning case; it is no longer a
held-out test of that design.

## Review and maintain the portfolio

When a reviewer finds a bug beside a green oracle, ask why the test missed it before adding another isolated example. Was the expected answer wrong? Was the history absent? Did the fixture drive another path or supply the missing work? Did the observation admit the wrong answer? Did capture or replay erase the failure?

These categories overlap. They are prompts for a concrete explanation, not an exhaustive taxonomy or a grade.

Begin a portfolio audit with known product promises as well as existing test claims. Otherwise ten honest settled-row tests can hide that nobody claimed startup rejection in the first place. Credit a witness at **contract × history × production path × observation**. A green component tested under a mock assumption does not establish that its real provider satisfies that assumption.

The historical React tie-group test illustrates precise credit. It exercised a real QueryClient/Query DB path with a finite test provider and checked visible prefixes and exhaustion. That could fill a portfolio-level gap without improving another test's weak assertion. It did not establish page-array contents, every framework or arbitrary server ordering. Preserve useful partial tests without lending them their neighbors' scope.

### Borrow behavioral questions from another project

A donor regression gives one case; a property gives a relation; a model and
generator give a way to investigate further cases. None makes the donor's
policy a TanStack DB contract. Before porting a test, record the donor's version
or revision and motivating counterexample. Identify the recipient's contract
authority and map the donor's actions and observations to its public boundary.
State which donor assumptions still hold, which change, and which interaction
with existing recipient laws needs a new witness. Try a nearby donor case that
should **not** transfer, such as an automatic-reopen policy for an adapter whose
approved contract requires a new descriptor. This checks whether the mapping
selects behavior or indiscriminately copies a suite. The [IndexedDB donor
survey](oracle-reviews/2026-10-06-indexeddb-donor-survey.md) records both
receiving witnesses and rejected transfers.

### Simplify machinery without changing the question

Before removing or combining tests, identify the valid history, expected outcome, production path and observation that will remain. Name the receiving test. “Retry the parent” becoming “delete the parent” changes the behavior, even if the replacement is shorter and green. The archive records exactly that kind of loss during reduction.

Other reductions are legitimate: an expectation can contradict the adapter contract, or two branches can enforce the same established law. Removing a redundant branch need not remove its law. Keep valuable fixtures and semantic assertions even when their old helper or duplicate implementation goes away.

Share stable mechanics such as replay parsing or resource cleanup where they are genuinely interchangeable. Keep domain truth small and separately reviewable. Several independent models should not grow into a universal miniature implementation merely to reduce duplication.

### Vary machinery and premises separately

When comparing implementation candidates, hold the accepted behavioral law,
legal histories, and observation cuts fixed. An index or cache may be removable
without changing public results; measure its resource cost under a stated
workload separately. If instead a premise changes—delivery may duplicate,
ordering may tie, or the client may see only part of the source—derive which
guarantees still follow. A failure under a changed premise may call for more
provider data or a contract decision rather than another algorithm.

### Report evidence and open work separately

Sometimes the right correction is to narrow a claim. A reachable-object count is not a construction count: traversal may itself construct objects, and discarded objects are unseen. The historical repair both renamed that metric and checked source delivery before and after traversal. Renaming alone would omit part of the repair.

Narrowing evidence does not retire the larger promise. Keep two lines when necessary:

```text
Observed: 100 irrelevant payload reads versus zero in the recorded probe.
Open: elapsed slowdown is unverified; the extra-work finding remains open
      in that historical ledger.
```

Likewise, “assertions passed; process exited nonzero” is neither a clean green run nor an absence of passing assertions. An observed compatibility failure and an unresolved support policy can coexist. State both rather than squeezing them into one status.

A weak observer, a missing protocol signal, and a measurement not yet taken are different limits. None alone grants permission to drop a valid product obligation. The guide does not prescribe a universal run count, fault rate or stopping score.

### A review card

This card is an optional presentation for the ORC-012 evidence. For a new oracle
or a claimed repair, ask:

1. What exact promise authorizes this expected result?
2. If a concrete missing-input hypothesis arises, what source facts does the
   production path receive by the promised checkpoint (ORC-005)?
3. Which legal history distinguishes the proposed model from a weaker one?
4. Does the fixture make production do the work being tested?
5. Which concrete wrong answer can the comparison reject—and which can it miss?
6. What proves the path and assertion ran? What did the mutant or fault injection actually show?
7. Can capture, cleanup or shrinking turn this into a different failure?
8. Which larger promises remain outside this test, and where are they tracked?
9. If a reusable boundary law is claimed, which case rejects a nearby wrong
   boundary? If a controlled premise supports a real-provider claim, where is
   that exact premise received, and does that production driver share the
   oracle's model
   and comparison?
10. If the result exposes a problem, which [repair location](instruments/adversarial-review.md#locate-the-repair)
    does the evidence support?

### Reusable boundary-law checklist

Adapter and lifecycle oracles should consider these laws when the contract has
the corresponding boundary. They are prompts, not universal requirements. State
why an inapplicable law does not belong to the oracle owner instead of adding a
vacuous case.

- **Real-provider conformance:** freeze representative values from each
  supported provider version. Prove the fixture accepts those values before it
  stands in for that provider.
- **Minimal ambiguity:** include the smallest valid input for every classifier
  branch. Rich values that carry several redundant signals do not cover a
  one-field collision.
- **Name invariance:** changing a user-controlled name or SQL alias must not
  change envelope classification unless the public contract assigns that name
  structural meaning.
- **Representation symmetry:** equivalent array/object forms and coexisting
  carriers must produce the same public result or the same documented error.
- **Await-boundary transitions:** hold each relevant `await`, change ownership,
  leadership, generation, abort, cleanup, or restart state, then release it.
  Compare the result with the contract for that transition.
- **Local/transport refinement:** immutable transported data must have the same
  meaning on local and remote paths. Live local references must remain local,
  and cleanup must receive the exact lifecycle object delivered locally.
- **Partial-construction cleanup:** fail each construction step after it acquires
  a resource. Preserve the primary error and prove every acquired resource is
  released exactly once.
- **Value-and-work refinement:** when bounded work is promised, check the exact
  result and a deterministic work/cardinality measure. Correct rows alone do
  not establish the work law.

Every oracle owner should also state its known limits beside the contract. The
coverage map tracks open reusable laws; an unchecked item is not evidence that
the neighboring laws are absent.

The payoff is not a bigger test framework. It is a smaller distance between “this test is green” and a precise account of what that green result protects.
