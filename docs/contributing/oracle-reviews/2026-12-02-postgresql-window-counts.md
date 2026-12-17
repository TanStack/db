# PostgreSQL window counts: core receiving evidence

Decision by Kyle Mathews, 2026-12-01: independently convert LIMIT and OFFSET
using PostgreSQL numeric-to-bigint rounding. Decimal halves round away from
zero. Reject negative rounded counts, NaN, infinities and bigint overflow.
Representable nonnegative JavaScript counts below `2 ** 63` remain valid.
SQL null means unlimited LIMIT or zero OFFSET; omitted move fields inherit
the newest requested window. `getWindow()` retains numeric Infinity for an
unlimited settled window; internal authored receivers translate it to null.

The conversion does not remove the separate query-shape constraint. Ordinary
OFFSET still needs orderBy when null converts to zero. An unordered findOne
accepts offset zero and its fixed compiled cap, including zero. Both builder
and authored QueryIR observe the same distinction.

## Instrument and reach

The existing pagination admission owner is
`packages/db/tests/query/limit-admission-oracle.ts`, registered by
`pagination-oracle.property.test.ts`. The original LIMIT campaign keys retain
20 runs, fixed seed 2291 and both campaigns. OFFSET uses the same six cuts:
builder, unstarted, ready, initial-pending, move-pending and replay-pending.
No oracle owner was added. `pagination-numeric-support.ts` only records real
production observations.

The independent numeric model parses Number's decimal spelling into a bigint
rational, rounds its magnitude and then checks the signed bigint range. It
does not use the production normalizer. Its twelve-row histories generate
ranks and authored bounds; constructions retain randomized rows. Receiving
properties use 20 runs, fixed seed 2491 and both campaigns. They cover builder,
ready/unstarted live queries, on-demand scan/indexed sources, direct authored
IR, ordered findOne and the window controller.

Each numeric boundary construction reaches its declared state in five
histories per campaign. Raw IR histories additionally reach nested authored
bounds, unordered LIMIT null, unordered singleton LIMIT null, zero-width
unordered singleton and ordinary null-OFFSET structural admission in every
constructed and generated history. Each replay campaign reaches overlapping
partial moves, failed replay, replacement replay and source sync-run restart
in five constructed and twenty generated histories per campaign. The driver
checks all returned move outcomes and a valid partial move after restart.
A shared authored child also crosses plain and filtered joined roots with one
cache. A mixed-rank construction distinguishes the pushed predicate from its
unfiltered origin; the required state reaches five constructed and twenty
generated histories in both campaigns.

## RED and GREEN

Commands run from `packages/db`, using `../../node_modules/.bin/vitest run`
with `--coverage.enabled=false --typecheck.enabled=false`:

| Selector | RED before its production repair | GREEN after repair |
| --- | --- | --- |
| `pagination.limit-admission-builder` | 8 intended builder admission/canonical IR failures | Covered by the final pagination suite |
| `pagination.offset-admission-builder` | 8 intended offset admission failures | Covered by the final pagination suite |
| Numeric receiving properties | 91 intended failures across the initial receiving paths | 240 passed before later constructions |
| `pagination.limit-admission-replay-pending-valid` | 4 intended deferred unlimited replay failures | 8 passed |
| `pagination.numeric-raw-IR` | 19 failures on unordered LIMIT null admission | 30 passed before later constructions |
| `pagination.(limit\|offset)-admission-replay-pending-valid` | 8 intended partial-inheritance failures | 16 passed, including failure/replacement/restart neighbors |
| `pagination.numeric-raw-IR` | 21 failures on the documented unordered zero-width singleton | 33 passed with the final raw shapes |
| `pagination.numeric-raw-IR` | 21 failures on raw null-OFFSET structural admission | 33 passed with the final raw shapes |
| `pagination.numeric-raw-IR` | 23 failures when optimizer lineage reused an unfiltered child cache | 36 passed, including a generated shared-child predicate construction |

The unindexed provider receiving history at OFFSET `2 ** 62`, LIMIT 1 issues
exactly a finite prefix `2 ** 62` followed by an unlimited full-source request
when prefix growth exceeds the bigint range. Both individually authored
counts remain admitted; provider request counts remain canonical.

After all core repairs, pagination/model and the includes query-shape and
alias-shadowing and virtual-row cache owners pass 5,896 tests in five files
(`core-final-green.log`). The ordered compiler-cache owner separately passes
145 tests (`ordered-cache-green.log`).
The package `tsconfig.test.json` typecheck and ESLint on every changed core
source/oracle/support file pass. Combined mutation report results are recorded
with the integration review; the local logs are under
`/tmp/2501-pg-propagation/`. RED logs are named `core-builder-red.log`,
`core-offset-builder-red.log`, `core-receiving-red.log`,
`deferred-unlimited-red.log`, `raw-shapes-red.log`,
`replay-partial-red.log`, `unordered-singleton-zero-red.log`, and
`unordered-offset-null-red.log`, and `cache-lineage-red.log`.

## Authored observation control

Independent review changed only unordered singleResult caps from zero to one.
The initial receiver recorded those rows but checked only its cache and authored
IR observations, so that control survived 36 tests. Adding both zero-width
cases to the shared admission/rows comparison kills the identical control:
23 failures at the named zero-case rows checkpoint, with 13 tests passing.
Unchanged production passes all 36 receiver tests. The control ran through a
scratch Vite transform; production was never edited for it.

## Scope and remaining evidence

The driver observes canonical builder IR, compiler output rows and weights,
provider planning/counts, caller-owned object preservation and cache identity,
settled public windows, source next use, controller restoration and operation
settlement. It crosses controlled in-memory provider acquisition, rather than
a backend SQL parser or real framework scheduling. The raw tree receiving
checks include a nested source; they do not cover every possible query tree.

The shared raw normalizer has separate four-receiver evidence. Full changed
function gap reports, authored mutant rejection, integrated size/runtime
measurement and final branch checks belong to the combined integration run;
this core receiving record alone does not claim that those checks passed.

## Full-suite supporting checks

Full DB validation exposed stale supporting data after the accepted conversion:
the ordinary move example still expected a negative OFFSET to return an empty
window, the replay portfolio lacked the new receiver/offset/work owners and
still checked the old LIMIT-only source template, and the frozen error-site
catalog named the removed validator at code 261. The ordinary example now
requires rejection to preserve its settled empty window, then verifies a valid
move; its entire file passes 121 tests. Replay metadata preserves all existing
owners and budgets and adds the missing entries; the full replay suite passes
125 tests. Removing only retired 261 and
regenerating the errors page preserves the actual source census check;
production error laws, their calibrations and generator CLI controls pass 58
tests. These supporting repairs do not edit production or narrow an oracle law.

## Authored builder initial windows

The exported BaseQueryBuilder constructor accepts authored QueryIR counts.
Both an ordered list and an ordered singleResult must report their converted
window immediately after construction and after acquisition, with conversion
before the singleResult cap. The independent model and constructor receiving
paths now exercise this API alongside the existing fluent scan/indexed paths.
They retain generated ranks and numeric bounds, including null/omission and
limit-only overflow, infinity and negative-half inputs with a valid offset.
Copied authored count/source facts check that reporting does not mutate the
caller's IR; refusal leaves provider demand unchanged.

Unchanged production fails 12 tests because getWindow reports fractions while
the compiler produces canonical rows. Normalizing initial OFFSET/LIMIT before
the cap repairs that mismatch. Pagination/model/controller pass 1,075 tests;
the final numeric paths pass 423. A fresh unchanged source-copy control passes
84 tests, while restoring the exact pre-repair initialWindow implementation
fails 12, six for each authored receiver, at the canonical-window checkpoint.
The installed read-only unit inventory confirms the numeric owner's narrow
CollectionConfigBuilder.constructor ownership.

## Controller page-size grammar follow-up (2026-12-03)

This is a test-only extension of the same numeric controller receiving path.
The controller source is SHA-256
`f421b984fcf91c64d8bf5903c2382ccacfae45c0fa4ffcb85561d1a39f1592b8`.
PostgreSQL LIMIT/OFFSET conversion and the controller's page-size option rule
remain distinct. `CreateLiveQueryWindowControllerOptions.pageSize` documents
twenty rows by default and fallback for invalid values; the shared infinite-query
conformance witness supplies invalid zero, negative, fractional, non-finite and
maximum-safe cases. The existing controller tests retain the largest admitted
integer neighbor. No production or framework code changes here.

The existing owner now admits an optional controller-options dimension, preserving
the page-size-two numeric constructions and all previous run budgets and seeds.
Fifteen constructed families retain random rank payloads: omitted, both zeros,
negative, ordinary and smallest fractions, NaN, both infinities, the safe-integer
threshold and its neighbors, and admitted one-row and three-row pages. Each
family enters five generated histories in each fixed/random campaign. The
comparison observes initial and expanded page data, every page, page parameters,
lookahead, physical windows, and restoration. Very large sizes need no enormous
source: their physical window differs from the default on the same twelve rows.

The original selected controller owner passes 42 tests; the extension passes 87,
with every prior passing test name retained. Direct textual native controls reject all
twelve mutation reconstructions in `normalizeLiveQueryWindowPageSize`, including the seven
previously open gaps; each control retains the exact mutation text, position
and stable key from full controller run `33d02b1eb3b6`. The targeted gap report
`78f18c238d8d` independently reports twelve kills, zero crashes, zero gaps and no
nondeterministic tests at seed `409033`. It is a partial run, not a full-controller
closure claim. Full integration and the remaining controller gaps are separate.

An initial driver attempt spread virtual row properties and recorded unstable
Collection IDs. It was repaired before GREEN by projecting the same public
`id`/`rank` fields as the existing row comparison. A subsequent static check
required preserving the controller's row type in its existing variable; that
correction changes types only. Final package type checking, direct type-aware
ESLint and formatting pass. Neither instrument failure is product RED.
The correct production passes; the deliberate mutants supply sensitivity RED.

Limits remain twelve finite ordered rows, immediate controlled provider
settlement, and the core controller. These histories do not establish real-host
framework scheduling, backend parsing, arbitrary lifecycle interleavings or
performance bounds. Production shipped weight is unchanged by this test-only
follow-up.

### Failure-fidelity review correction

Independent review of the page-size follow-up found that the numeric production
driver converted actual oracle-framework failures into product observations.
Its broad catches swallowed all five branded framework error classes at the
three new controller observations and at cleanup. The same class also affected
rejected receipts. A failure in the authored-IR retention observation, then in
`finally`, escaped but prevented later Collection cleanup. These were driver
defects under ORC-010, with no change to the product's page-size rule.

The unchanged driver fails twenty of the reviewer's twenty-eight exact-object
controls; ordinary and name-spoof Error neighbors pass. The extended ordinary
instrument tests additionally combine primary failures with framework and
ordinary cleanup failures, check controller/live/source cleanup attempts, and
exercise rejected receipts and authored-retention observations. On the unchanged
driver those fifty-one controls pass nine and fail forty-two; on the repaired
driver all fifty-one pass. They include the original twenty-eight cases.

The repair uses the existing `rethrowOracleFailure` brand check and
`withHistoryCleanup` sequence. A lone framework failure keeps its identical
object; combined failures retain the exact primary as the AggregateError cause
and preserve every secondary framework object. Ordinary cleanup failures remain
separate product diagnostics. A failed observation cannot skip later resource
cleanup, and receipt failure clears the diagnostic timer. The existing law
statement now explicitly names the separately documented integer/default-twenty
page-size rule; the rule, limits, histories, run budgets and property IDs stay.

This successor preserves the original sealed packet and its counterevidence.
The added ordinary failure-fidelity tests calibrate the test instrument; they
add no product oracle or new product promise. Full controller integration,
remaining gap work, shipped-size measurements and runtime performance remain
with the parent task. No production or installed framework code changes here.
