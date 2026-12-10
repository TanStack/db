# Structural cycle model restoration, 2026-12-07

This restores a model correction lost during the TopK scope split. It changes
no product law, hashing implementation, value domain, or comparison checkpoint.
The existing D2 value-identity law distinguishes enumerable own fields. A unary
array that wraps a cycle is equivalent to the bare cycle only when the wrapper
has no additional enumerable string or symbol field.

Parent commit: `d6b289505ba21eaca482ca71a2e35085e51d4c22`. Reviewed oracle SHA-256:
`10e2fddb56cf01b2550d210010b400bc38a228c41f133777237f6848701a15f8`. Unchanged hashing source SHA-256:
`aed25e39d60502c8ef5ae5b6a727447289ccaec821a661f44c16e7dc271d6897`.

## Model and histories

The old normal form collapsed a unary cycle wrapper after checking only its
extra string field. It returned before inspecting an enumerable symbol. For
`[cycle, { k: 'array', items: [cycle], symbol: { k: 'leaf', i: 0 } }]`,
it predicted equality even though the second array has another own key.
The correction adds the missing symbol-absence premise. It does not use
production's comparator or key enumeration to compute the expected result.

The original pair is a fixed history of the existing model, production driver,
and check. Generated constructions vary the symbol payload, nested wrapping,
and pair orientation. Unadorned cycle wrappers retain their existing equality
controls. No oracle owner, property ID, run budget, seed, or calibration is
removed. The generated budgets remain 2,000 for both existing properties.

| Construction | Fixed campaign histories reaching the new state | Fresh campaign histories reaching it |
| --- | ---: | ---: |
| Matching symbol-bearing wrappers | 5 | 5 |
| Bare cycle beside decorated wrapper | 5 | 5 |
| Nested decorated wrapper beside unadorned wrapper | 5 | 5 |

Each builder returns a fresh outer history object. The installed campaign API
registers each construction as a separate unit, runs five generated bases, and
checks that each history reaches its named states. Removing the new state's
observations causes all six fixed/fresh constructed units to fail. This needs
no additional WeakMap or construction-provenance machinery in the oracle.

## Evidence

- **Law:** existing key-sensitive D2 value identity; the oracle's unchanged law
  statements and authorities remain. The repair location is the independent
  normal-form model, not hashing production.
- **Before:** the ordinary IVM run found seed `-1051539491`, shrink path
  `421:6:4:4`, in `structural-identity.independent-values`, unit
  `random seed: generated`. Replaying on unchanged active sources failed.
  The expanded histories with the old model give 86 passes and six failures.
- **After:** the repaired owner passes all 92 checks with the package's default
  configuration. The original direct replay passes its one selected check.
  Test-inclusive IVM types and changed-file lint pass.
- **Sensitivity:** a production mutant that omits enumerable symbols from
  `enumerableKeys` fails both selected campaign units at checkpoint
  `value identity`, law `model vs equalHashValues`. It is rejected by value
  comparison, not by a timeout or setup failure. The bound wrong-equality
  calibration passes by rejecting its corrupted observation.
- **Reach control:** dropping only `symbol-bearing-cycle-wrapper` observations
  causes six constructed-unit reach failures; the selected supporting checks
  pass. No production output or model answer changes in that control.
- **Limits:** these are bounded spec grammars and unary-cycle constructions,
  not a proof for every cyclic graph. This record supplies no new canonical
  mutation-coverage result for hashing or TopK, runtime acceptance, or PR-ready
  verdict.

The model-change design-grammar trigger fired. Its preservation relation is the
unchanged named laws: the old model wrongly identified a decorated wrapper with
a bare cycle; the corrected model retains the symbol-field distinction already
present in the grammar and normal form. No stateful model field is introduced.
The existing input domain and exclusion controls remain; removing the symbol
axis would lose the reported witness. Real-provider handoff and a new second
semantic formulation do not apply to this direct value-identity repair.

ORC-001–007 and ORC-009 are covered by the unchanged authority, independent
normal form, adjacent prose, shared histories/driver/check, controls, and direct
replay above. ORC-008 does not apply to this stateless normalization correction.
Failure capture and cleanup remain unchanged (ORC-010). No separate shared-fault
hypothesis requires another formulation (ORC-011). This versioned record is the
repair audit (ORC-012); decorated versus unadorned wrappers distinguish the
conditional (ORC-013). There is no provider boundary (ORC-014). Declared reach
and its omission control satisfy ORC-015. The fixed pair and calibrations use
existing registrations and shared judgment, preserving ORC-016.

Commands, complete JSON reports, load hashes, and logs are retained under
`/tmp/2501-structural-cycle-model-restoration-1207`. The portable owner command,
from `packages/db-ivm`, is:

```sh
node ../../node_modules/vitest/vitest.mjs run tests/structural-identity-oracle.property.test.ts --pool=forks --fsModuleCache=false --coverage.enabled=false --typecheck.enabled=false
```
