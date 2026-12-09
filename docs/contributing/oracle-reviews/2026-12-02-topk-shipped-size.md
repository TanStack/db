# Actual checkout shipped-size measurement

This measures the work in progress on `codex/2491-topk-pr`, with HEAD
`0f3f198cb89ef0a60419a47300aacb7eaa92e13f` and merge base
`eac952d18b4f6954c272a0544d9cc3c845ffdaa7`. The source hashes below identify
the uncommitted build inputs. This is size evidence, not a runtime, mutation
coverage, or pull-request readiness verdict.

The actual checkout was freshly built with the verified original direct Vite
entrypoints: Vite 8.4.0 for IVM and 8.3.6 for DB. Both builds completed before
writing their truthful source-hash build stamps. Source hashes were unchanged
across the builds and measurement. The unchanged `scripts/size-compare.mjs`
then ran through its package-script body:

```sh
node scripts/size-compare.mjs --packages db-ivm,db --files
```

The existing clean baseline and unchanged React/Query builds were cached.
No installer, pnpm/npx launcher, tool edit, dependency replacement, minifier
option change, or output-byte normalization was used. Gzip uses level 9;
Brotli uses quality 11, as the repository script specifies.

| Bundle | Gzip delta | Brotli delta |
| --- | ---: | ---: |
| db-ivm package | +213 B | +197 B |
| db package | −602 B | −418 B |
| Package sum | **−389 B** | **−221 B** |
| app, all chunks | -255 B | -179 B |
| app-effect, all chunks | -297 B | -131 B |
| app-group-by, all chunks | -233 B | -111 B |
| app-includes, all chunks | -430 B | -346 B |
| app-join, all chunks | -255 B | -205 B |
| app-local-storage, all chunks | -228 B | -175 B |
| app-optimistic-action, all chunks | -232 B | -188 B |
| app-paced-mutations, all chunks | -257 B | -106 B |

Each app result sums its separately compressed eager and lazy chunks. For
the typical app, eager gzip/Brotli deltas are −273/−193 B and lazy deltas are
+18/+14 B, giving **−255/−179 B**. Package sums and app results are distinct
measurements; compressed deltas from separate source variants are not added.

These results include the reviewed recursive optimizer reduction and current
pointer-based TopK implementation. They do not include the private controller,
singleton-batch, or optional source-retirement candidates. Any such adoption
requires a new actual-checkout measurement.

## Source and artifact bindings

- `db-ivm` official source hash: `174073fcb2814b54dd6bcc5a9305ed176cc6e1dfe8dfa8b120ad2a54e54fab27`.
- `db` official source hash: `09c142e94584d61c7e88c04f3704a5c986258c40deae736aaf1c05273dabfc06`.
- TopK source: `72a863afcce1bc448dbc082646a57064fe933248f342761b27623726fe032f2c`.
- Optimizer source: `cada044a0360691849f50d2cd2577eeed7d209bdc9304b32526d7c8a066937cf`.
- Unchanged size script: `6d7488b8c0e8cce28a9b9c915bb9a313174bdae299b2dbac683db74760e8de43`.

The full build/source/output manifests, original dist backups, untouched-script
output, and chunk arithmetic are retained under `/tmp/2501-actual-cada-size/`:

- `result.json`: `98e3a6cd21fc8adc4ff77aa2d4bc24923bf8f0866d618d7a10b4a8515922a5dc`.
- `size-compare.log`: `fa57c787b6449e3a4a5f7310e56037baa8960312f2fe0e9ba3730cbd5a9615ef`.
- `summary.json`: `323ebe90df676123ad5e390f20c06e86eece4050a9323cce70526b11818b4488`.
- `run.mjs`: `656598288dae9b6d65d2aeffbe3442ea1ddfd2839090bc97ce7aa729859c2070`.

## Subsequent actual checkout after SortedMap retirement

After retiring the optional SortedMap loop rewrite, DB was freshly rebuilt
with the same original Vite 8.3.6 entrypoint. IVM's unchanged completed build,
the clean baseline and React/Query builds were reused only after their source
hashes matched their stamps. The untouched official script ran again with the
same arguments. Inputs and original dependency links remained unchanged.

| Bundle | Gzip delta | Brotli delta |
| --- | ---: | ---: |
| db-ivm package | +213 B | +197 B |
| db package | −566 B | −416 B |
| Package sum | **−353 B** | **−219 B** |
| app, all chunks | −214 B | −127 B |
| app-effect, all chunks | −259 B | −131 B |
| app-group-by, all chunks | −200 B | −134 B |
| app-includes, all chunks | −400 B | −136 B |
| app-join, all chunks | −213 B | −111 B |
| app-local-storage, all chunks | −193 B | −153 B |
| app-optimistic-action, all chunks | −194 B | −123 B |
| app-paced-mutations, all chunks | −217 B | −103 B |

The typical app's eager deltas are −233/−147 B and lazy deltas are +19/+20 B.
The table sums those separately compressed chunks; it does not add deltas from
different implementation variants. The new DB source hash is
`46c24da9bbcffa47d67663f4984497032f604cd3ccf6480e61f5aa8cacd888ea`.
TopK, optimizer and size-script hashes above remain unchanged.

Artifacts are under `/tmp/2501-actual-sorted-size/`:

- `result.json`: `126ba5b8daaaaa3653cc8186bee796f646f512353d55c962dfb1b3f87a219955`.
- `summary.json`: `d9f3afb30be3709acdf050bd2e521ba03541ecbfe9d382a022c747526f54fe1d`.
- `size-compare.log`: `70be106d2724d9783fff3a5191b5c18399023c0fe801d92584ba884c2fe6781d`.
- `run.mjs`: `c8ee2c28c0eb01f690075249486a143aaaed3eab7a43bfe33a87001f26544e75`.

This is a new actual-checkout measurement, rather than a relabeling of an older
private screen. The unadopted controller and performance candidates still need
their own final composition measurement.

## Checked-in build graph correction and actual checkout, 2026-12-03

Both the current checkout and merge-base lockfile pin Vite 8.3.6. Earlier candidate IVM artifacts used a separate 8.4 graph. Those historical artifacts and timings remain preserved; they do not establish performance for the checked-in graph. Fresh matching-lock main builds reproduce all 58 historical IVM and 254 DB native files literally. Fresh matching-lock pointer/candidate executables are recorded separately; the pointer and candidates differ from their historical 8.4 executables.

The actual checkout was then rebuilt with the pinned Vite 8.3.6 for **both** packages. Source/config hashes remain unchanged across completed builds, and source stamps were written only afterwards. All 312 baseline native files were checked against the fresh matching-lock main control before measurement. The actual IVM's 58 files also match the fresh pointer83 control literally. The original `scripts/size-compare.mjs --packages db-ivm,db --files` ran successfully through direct Node, with zero implicit rebuilds or package-manager invocation.

| Measured output         | Gzip versus main | Brotli versus main |
| ----------------------- | ---------------: | -----------------: |
| db-ivm package          |           +213 B |             +197 B |
| db package              |           -595 B |             -430 B |
| Package sum             |       **-382 B** |         **-233 B** |
| Typical app, all chunks |       **-239 B** |         **-184 B** |

All eight complete app scenarios shrink in both formats. Lazy chunks alone can grow; the table's app number includes eager and lazy chunks. Source hashes are IVM `174073fcb2814b54dd6bcc5a9305ed176cc6e1dfe8dfa8b120ad2a54e54fab27` and DB `4f694d6bc4dd438b07ad346828a421890e2aa6e8ba8e5e0d42cf77dbe837108c`. Evidence: `/tmp/2501-actual-common83-size/result.json`, `summary.json` and the complete official log. This is the actual current source, without the private controller291/FP/optional-retirement candidates.

The corrected common83 42-process runtime packet is prepared and verified locally/remotely at manifest `efc6afb2d6b683208098b34ebd34c6f00801b9deda5574bd874cbae7397b3b02`. It has not run: the shared host remains occupied. Original raw samples are never trimmed or overwritten. Final source selection, full production benchmarks, mutation closure and CI remain separate gates; these size numbers establish none of them.


## Complete isolated WebKit check of private graph batching

The private `f9d16f0e` helper / `e6cb2247` operator composition includes the
scoped-length/preincrement deletion loop. It is not adopted in the checkout.
One complete isolated WebKit 2370/27.2 study ran all 12 fresh processes,
336 graphs, three histories and MCCM orders. All correctness checks pass.
COOP/COEP isolation exposes an observed 20µs native clock grid; workload clocks
remain untouched. The earlier ordinary 1ms-grid study is separate and unpooled.

This candidate fails portable performance acceptance. Middle100k withdrawal
medians are 116.06/115.82ms versus main 40.36/40.24ms in the two adjacent orders:
2.8756x/2.8782x slower. Candidate firsts 858.38/845.70ms remain in the seven-burst
distributions, whose p90 ratios are 10.2257x/9.7559x. These are whole-phase
burst statistics, not individual-write latency percentiles. Main median drift
is 40.36ms to 40.24ms. Other improvements, including near-tail medians, do not
clear this regression. No GC, JIT, array-mode or loop-only cause is established.

All 296 adjacent comparisons, 48 first-trial graphs and 2,016 original intervals
are retained; zero intervals and undefined ratios are absent. The complete
raw/sidecar study and arithmetic checks are bound in
`/tmp/2501-privatebatch-isolated-measured-1206-HANDOFF.json`, SHA256
`724658c534ed0934b5c978af26db2698af5c3b9a90a7f4e93fc153fd6803ec8a`.
The prior official app result for the corresponding policy composition remains
+62 gzip/+250 Brotli bytes; these timings do not clear either size gate.
No runtime or shipped-size acceptance is claimed for the newer retained-index
retirement design, which remains a separate private experiment.
