# Heisenbench evaluation of ordered-window workloads

Heisenbench 0.4.4 at commit `4ae18a4558c29d790946d35bc1262c9c1382d4b6`
produces repeatable source-work counts for the original ordered-window workloads.
Three fresh processes produce byte-identical reports per variant, including
function, block, line and edge records. This is deterministic modeled work,
not deterministic elapsed time or machine-instruction counts.

The isolated runtime is checksum-verified Node 26.14.0 on macOS arm64. Ordinary
performance acceptance still uses native production bundles on Linux Node
24.22.1. No repository dependency, lockfile, global runtime, benchmark workload,
production source, tool implementation or builtin price changed for this trial.

## Complete-write evidence

Each burst executes all 3,000 singleton writes after the original cold-load,
occupied-merge and append phases, with original output checks. Helpers and
callback bodies are outside source counting, although their production calls
execute. These are source counts, including development guards, rather than
counts of minified production bundles.

| Frozen representation                             | Modeled steps per complete burst |
| ------------------------------------------------- | -------------------------------: |
| Main (`eac952d18b4f6954c272a0544d9cc3c845ffdaa7`) |                     10,543,648.5 |
| Current pointer representation                    |                    8,948,229.125 |
| Private F candidate                               |                    7,505,229.125 |
| Private FE candidate                              |                    7,275,483.125 |
| F with deliberate extra loop                      |                    7,580,238.125 |

The extra-work control visits all 3,000 rows and preserves output. It adds
exactly 75,009 steps on every repeat. Seven-case main/F/FE runs cover the three
batch phases, the full burst, the whole flow, seven flows and twenty flows.
Their step totals repeat exactly; complete-flow counts scale exactly with the
number of flows. Canonical physical-path repeats preserve those counts.

## Calibrated limits

Prepending to existing arrays of length 16, 10,000 and 100,000 always costs
180 modeled steps. The current builtin price therefore misses shifted-tail
size, which matters to the insertion regression under investigation.

One hundred `Map.get` calls return the same preallocated array, confirmed by
identity, but the tool charges 100 modeled allocations. Modeled allocation and
byte totals are unsuitable for comparing these representations. These defects
are retained as instrument observations; no tool fix or upstream publication
was made.

The separate sampled-allocation layer reports approximately 8.645 MB per main
burst and 3.759 MB for F under Node 26 with inlining disabled. These estimates
vary across runs. Initial zero-byte results came from `/tmp` versus
`/private/tmp` attribution and are preserved as setup failures. They establish
neither zero allocation nor allocation elision.

Engine-health runs force optimization and disable incremental marking and
compaction. Disabling incremental marking also removes the observed insertion
tail in a separate local probe, so this health mode cannot settle the ordinary
runtime regression. F can have fewer modeled singleton steps while actual
singleton tails get slower; its modeled occupied-merge work also rises while
native merge timing improves. No candidate gains runtime acceptance from these
results.

## Reproduction evidence

`/tmp/2501-heisenbench-evaluation` retains tool/runtime checksums, fixture and
workload bindings, all argv receipts, three-process repeats, calibration code,
canonical reports, sampled values, the independent audit and its canonical
appendix. `REPORT.md` explains the complete setup and `SUMMARY.json` retains
all seven-case values. The original 42-process native corpus and every trial,
warmup and GC observation remain unchanged.
