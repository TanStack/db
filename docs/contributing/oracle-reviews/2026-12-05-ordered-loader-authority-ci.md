# Ordered-loader request-authority CI repair

This test-only follow-up is based on `0f3f198cb89ef0a60419a47300aacb7eaa92e13f`.
It preserves the reviewed oracle bytes, SHA256
`64705a8c38d013a4ccdd54e6aacd9fef1649a23c1831e9ad4a326852d46a259d`.
The loader is unchanged, SHA256
`dd7455fdbafc4da98422763581968588530f84df9d1cd5a52b6cc573eb453d74`.

CI run `46768650423`, job `143076033740`, failed
`ordered-loader.request-authority` at `obsolete-step`, with seed `792273022`
and path `4180:0:1:1:1:19:18:23:23:27:27`. The defect is in the oracle's
classification of the next request, rather than the loader.

The existing authority is ARCHITECTURE.md, **Ordered requests, continuation,
and recovery**. An invalidated repair must start its replacement before another
tie or refill. Separately, a superseded request's later failure creates
full-source repair debt. Both promises remain in force.

The external request ledger records replacement request 5 starting at clock 6,
then a superseded finite request failing at clock 7. Full-source request 6
starts at clock 8. The old checker treats that covering read as evidence that
request 5 was an obsolete continuation. The architecture instead requires the
read to cover the newer failure. The corrected comparison uses the existing
issue and failure timestamps. A failure before replacement issue supplies no
exception; a repeated bounded replacement remains a violation.

The existing oracle owner gains a directed property through its shared driver
and comparison. Width, offset, installed row count, failure selection and a
generated suffix vary. The original history remains a fixed regression. This
adds no independent oracle model or production state.

## Verification on the commit source

A fresh archive of the parent commit receives only the oracle and its two
registration metadata changes. Workspace imports resolve to that archive's
source; external dependencies retain the installed versions. The scratch config
inherits the package config and uses one worker without coverage or concurrent
typechecking. Full test typechecking runs separately.

- Exact original seed/path/property/unit replay: **1 passed**.
- Complete oracle owner: **172 passed**, including both unchanged
  10,000-history request-authority campaigns and all 11 directed-property units.
- Required directed reach in each fixed/random campaign: **100 generated and
  5 constructed histories**.
- Registry membership and literal-owner checks: **2 passed**.
- Complete DB test TypeScript project: **0 errors**.
- Removing production's stale-continuation replacement guard: **1 intended
  law failure at `obsolete-step`**. The corrected checker still rejects it.
- Restoring the former classifier over the new family: **11 intended failures
  at `obsolete-step`**. These are checker controls, not production mutant kills.

The snapshot's source/test manifest did not change during the passing checks.
Both temporary control edits were restored byte for byte. Commands, raw logs,
hashes and restoration receipts are in `/tmp/2501-ci-repair-landing-1205`.
An initial snapshot invocation through pnpm stopped before test startup because
pnpm attempted dependency installation. The installed Vitest binary supplied
the results above; no dependency or framework modification was made.

For normal checkout verification, run from `packages/db`:

```sh
TANSTACK_DB_ORACLE_PROPERTY=ordered-loader.request-authority TANSTACK_DB_ORACLE_SEED=792273022 TANSTACK_DB_ORACLE_PATH=4180:0:1:1:1:19:18:23:23:27:27 TANSTACK_DB_ORACLE_UNIT='random seed: generated' pnpm exec vitest run --coverage.enabled=false tests/query/ordered-source-loader-state-oracle.test.ts -t 'ordered-loader\.request-authority > random seed: generated'
pnpm exec vitest run --coverage.enabled=false tests/query/ordered-source-loader-state-oracle.test.ts --maxWorkers=1
pnpm exec tsc --noEmit --project tsconfig.test.json
```

## Review scope and limits

ORC-001–005: the unchanged architecture supplies authority; ledger event order
supplies independent judgment; local prose describes the classifier; generated
histories retain the causal overlap; requests are checked at settlement and
drain. The directed construction varies incidental inputs without removing the
later failure. Its calibration removes that failure and rejects missing reach.
The bounded domain is width 1/2, offset 0/1, one/three installed rows and up to
three later commands; a negative width is outside that grammar.

ORC-006–010: the bound calibration and stale-step mutant reject the intended
wrong outcomes; fixed/random campaigns and direct replay pass; the comparison
derives debt from existing event clocks rather than new model state; terms
follow the glossary; existing cleanup and failure reporting remain intact.

ORC-011–016: the external request-ledger witness distinguishes the shared-fault
hypothesis without reproducing loader internals. This record binds the repair
to its parent and oracle hash. Before/after-failure ordering distinguishes the
boundary. The claim is limited to the controlled loader, so no new provider
handoff is claimed. Declared constructed reach and its calibration pass. Fixed
regressions use the shared comparison; no ordinary unit tests were added to
the oracle file.

Changing an existing classifier triggers design-grammar review. The retained
parts are issue epoch/time, failure time and next-request shape. Their relative
order distinguishes new repair debt from another replacement for the same
debt; an additional debt state machine is unnecessary.

This repair changes no production function and claims no new complete mutation
report, elapsed-performance result or whole-PR readiness. Broader correctness,
size and integration work remains separate.
