# Svelte raw-result speed evaluation

Source evaluated: PR #2514 at `3f8ac8a698bb3c5dee09be63156d7b66d930a315`.
Old hook: main at `191f411cd194150fccaf32779989a2281fd02fe6`.
Both bundles use the same current DB/Svelte dependencies; only the hook changes.

## Experiment

A production-minified browser bundle runs the issue #2490 workload: build a Map
from every row while reading six fields, nested settings, parents and tags.
A local-only Collection supplies rows. Each mutation appends one character to
one row's name. Three consumers run separately: `query.data` inside `$effect`,
`query.data` inside `$derived` consumed by an effect, and `query.state.values()`
inside an effect as a control. There is no DOM rendering or remote provider.

Each size/consumer/variant has three fresh-page rounds, five warmup updates per
round and 15 recorded updates per round: 45 observations per cell. Variant order
alternates by round. Runs are sequential in one headless Chromium process.
Every initial read and update checks its checksum against the authored inputs;
every recorded update invoked its consumer exactly once. This prevents a fast
but stale result from looking like a performance improvement.

The script records two different intervals:

- **Read:** work inside the reactive consumer, including accessing and traversing
  its rows. It excludes Svelte work after that consumer returns.
- **Update:** `Collection.update` through `flushSync`, transaction settlement and
  the final flush, including the consumer and framework/Collection overhead.

Environment: Apple M5 Max, macOS arm64, Chromium 158.0.8127.18, Svelte 5.57.3,
Node 24.19.0. Svelte uses `dev: false`; esbuild bundles/minifies for the browser
with production NODE_ENV. A localhost test server supplies cross-origin
isolation for precise clocks. This is source-bundled production execution,
not an npm-package installation or development-mode benchmark.

## Results

Numbers below are medians of 45 updates, in milliseconds. Ratios describe this
workload on this machine, not a general application speedup.

| Rows | Consumer | Old read | Raw read | Old total update | Raw total update |
| --- | --- | ---: | ---: | ---: | ---: |
| 100 | data in effect | 0.190 | 0.005 | 0.325 | 0.050 |
| 1,000 | data in effect | 1.775 | 0.040 | 2.395 | 0.220 |
| 13,000 | data in effect | 28.400 | 0.290 | 35.960 | 1.575 |
| 100 | data in derived | 0.210 | 0.005 | 0.355 | 0.055 |
| 1,000 | data in derived | 1.790 | 0.040 | 2.415 | 0.235 |
| 13,000 | data in derived | 28.355 | 0.315 | 36.540 | 1.660 |
| 100 | state in effect | 0.010 | 0.010 | 0.065 | 0.060 |
| 1,000 | state in effect | 0.065 | 0.065 | 0.280 | 0.265 |
| 13,000 | state in effect | 0.490 | 0.510 | 1.850 | 1.915 |

At 13,000 rows, effect traversal is about **98× faster** and the complete update
is **22.8× faster**. Derived traversal is **90× faster**, with a **22.0×** total
update improvement. The state control remains about the same: its round-median
reads range from 0.450–0.500 ms before and 0.480–0.545 ms after.

For the large effect case, old per-round read medians range from 27.055–28.745 ms;
raw medians range from 0.285–0.300 ms. A preceding separately built run showed
the same direction and scale (28.515 versus 0.295 ms for effect reads).
The smallest raw cases are near the clock's resolution; their exact ratios
should not be emphasized.

The neutral state control and checked fresh results support the explanation
that removing deep result wrapping eliminates substantial reactive traversal
work. The benchmark does not quantify DOM rendering, network, application-wide
latency, SSR or memory use. Three rounds are descriptive evidence, not a formal
confidence interval. Workloads reading fewer fields or spending most of their
time elsewhere can see a much smaller total speedup. The original reported
40× ratio is consistent in direction; it is not a universal constant to match.

## Reproduction

Build dependencies first if this is a fresh checkout. Install the Playwright
Chromium version required by the workspace if it is absent. Then run:

```sh
pnpm exec node scripts/bench/svelte-live-query.mjs \
  --base 191f411cd --output /tmp/svelte-live-query-speed.json
```

The runner keeps raw observations in the requested JSON file. It accepts
`--rounds`, `--warmup`, `--samples` and comma-separated `--sizes` for diagnosis.
A one-round, two-sample, 100-row smoke run verified the checked-in runner after
extracting it from the initial experiment. No timing threshold enters CI.

Per-round sample count, min/median/max, mount interval and final checksum are
preserved in [the CSV](2026-12-08-svelte-speed.csv). All recorded consumers ran
once per update. The full local observations from this evaluation are at
`/tmp/pr2514-speed/repro-results.json`; that temporary path is not required by
the checked-in runner.
