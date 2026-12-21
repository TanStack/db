# Array sort order

## Decision ARRAY-ORDER-2026-12-15

The maintainer selected PostgreSQL native-array ordering on 2026-12-15:
“ok let's follow pg's native arrays.” The preceding proposal described
first-difference element order and shorter-first ordering only for equal prefixes.

Adopt that first-difference rule within the existing supported value domains
and resolved comparison options. Corresponding elements use their configured
comparison. An unequal pair decides immediately; only an equal prefix uses
length. Descending order reverses the result. Thus `[2]` follows `[1, 9]` in
ascending numeric order. Equal arrays require a complete scan.

Authority: [PostgreSQL native-array comparison](https://www.postgresql.org/docs/current/functions-array.html)
and the maintainer decision above. PostgreSQL `jsonb` length-first ordering
does not apply. This decision adopts neither PostgreSQL dimension metadata
nor lower bounds and does not change existing null placement or collation.
It grants no policy for callback-record mutation, Set identity, or cache values.

## Executable owner and limits

`comparison.array-first-difference` extends the existing
[comparison oracle](../../../packages/db/tests/comparison-oracle.property.test.ts).
Generated lower values and positive gaps supply independent ordinal facts.
The shorter array has a larger first differing number and a later smaller
number. Length-first and last-difference designs therefore predict the wrong
sign. Both argument orders, equal-prefix extension, and equal copies run with
empty and nonempty prefixes on every history.

Four constructions preserve each generated prefix, suffix, lower value and
gap, and force numeric/custom-string modes in both directions. Each normal
campaign requires five histories from each construction. Reverse-numeric
string collation distinguishes configured element order from default order.
Its callback count must not exceed the equal-prefix length plus the decisive
pair. This measures semantic comparisons, not elapsed time or array allocation.
Wrong-result, extra-comparison and missing-state calibrations share the check.

The bounded grammar uses dense finite integer values, prefixes and suffixes
of length 0–4, and positive gaps 1–10. Zero-length prefixes and opposing
length/content orders are always reconstructed. Removing direction loses its
reverse; removing custom strings loses option forwarding and comparison-work
observations; removing trailing values loses the early-exit distinction.
Sparse, mixed-kind, nested and nullish-element arrays are outside this new
grammar. Their absence grants no support-policy change. Public query/index
delivery and real-provider ordering need their own receiving evidence.

No production change or product defect is claimed. This records and checks
an approved existing rule.

## Validation

At parent head `a8260a26df23ccdd9fec644ee9eb99937ddcbed0`, the comparison
oracle SHA-256 `609c3002c4c0a19c07b1b603692d84c002d8fca22888feec429ce92cfa267172`
passes all 275 checks. Each construction reaches its cell five times in
each campaign. Fixed generated counts are number asc/desc 24/19 and custom
string asc/desc 28/29. Random generated counts are 21/16 and 36/27.
Core types, focused ESLint and `lint:changed` pass.

Four temporary production mutations fail the intended comparison in both
generated campaigns:

| Mutation | Rejected law at `array returns` |
| --- | --- |
| Compare lengths before elements | First difference decides order |
| Use the last differing element | First difference decides order |
| Keep the first sign but scan the suffix | Stop at first difference |
| Ignore configured element collation | First difference decides order |

The length-first mutation also fails direct replay at seed `20261215`,
path `0:0:0:0:0`, unit `random seed: generated`. Unchanged production passes
those exact coordinates. Temporary mutations restore comparator SHA-256
`58cc4b15690de73d13501d33ce04bce078d2e99c053432f95b2a7588982c45a3` exactly.
The initial JSON-only mutation diagnostic omitted nested law causes; verbose
reports preserve the actual law rejections. That reporting attempt remains
separate from the completed mutation evidence.

This self-review applies the oracle rubric as follows:

| Requirements | Evidence or applicability |
| --- | --- |
| ORC-001–003 | Maintainer decision, explicit limits, authored ordinal model, adjacent grammar/driver/check prose. |
| ORC-004 | Generated bounds and ablation account above; the arbitrary cannot generate a nonpositive gap or sparse array. |
| ORC-005 | Actual comparator factory returns and callback counts are checked at each return cut. No missing provider input applies. |
| ORC-006 | Value/work calibrations and four production mutations reject at their intended laws. |
| ORC-007 | Identical 100-run fixed/random campaigns and matching RED/GREEN direct replay coordinates. |
| ORC-008 | Not applicable: the ordinal model is stateless. |
| ORC-009 | Prefix, suffix, return and comparison count retain their ordinary comparison meanings; the model adds no lifecycle state. |
| ORC-010 | Shared framework shrinking preserves the law and checkpoint; direct replay confirms them. No runtime resource needs cleanup. |
| ORC-011 | No unaddressed shared semantic-fault hypothesis: signs derive from supplied lower/gap facts, not a second copy of the array loop. |
| ORC-012 | This versioned record binds the self-review to the parent head and exact owner hash. No independent review or whole-function closure is claimed. |
| ORC-013 | Opposing suffix/length orders distinguish the first differing pair; full-scan mutation preserves signs and violates only work. |
| ORC-014 | Not applicable to this direct comparator claim: no controlled provider or host premise crosses an integration boundary. |
| ORC-015 | Four constructed cells each enforce five bases per campaign; four missing-state calibrations reject. |
| ORC-016 | One additive generated property uses one model, driver and checker. No unit tests or pinned expected-answer fixtures were added. |

The existing unrelated replay repair draft and all of its unresolved results
remain separate. These comparison results establish neither PR readiness nor
closure of the broader comparison mutation anchors.
