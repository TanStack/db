# TopK option and window reductions, 2026-12-07

This is an intermediate production reduction after the runnable oracle
checkpoint. The starting implementation is `0b972ee58534b730efa5c457315ace1abc06969d`;
the inherited-option fixture correction and CI formatting were integrated
without rewriting history. The current source seal and commands live in
`/tmp/2501-checkpoint-optimization-1207` and
`/tmp/2501-narrowed-scope-composition-1207`.

## Changes and unchanged laws

The ordering wrapper passes the authored options object to the selected global
or grouped constructor. Its extractor is a separate internal argument. This
removes the six-field copy and grouped LIMIT-read-order parameter. Explicit
constructor dispatch still decides grouping, including options with an extra
own or inherited group function. Callbacks retain their original option values;
option read timing follows the already approved implementation freedom.

The moved-window interval helper uses one loop that jumps over the excluded
interval. It keeps the same start/length clamps, entering-before-leaving sign
order and live row reads across result reentry. It visits emitted ranks plus
at most one jump through overlap, preserving work proportional to crossed
ranks. It changes no fractional index or signed selection rule.

These are implementation refactors under the existing TopK laws and the
2026-12-07 observation-freedom decision. No model, history, checkpoint, run
budget, seed, calibration or required receiving state changes with this code.
The separate ordinary fixture correction is documented in the observation
record; the source refactor does not revise its expectations.

## Validation and size

Both old and new production pass the existing oracle campaigns. The new
composition passes all 6,263 IVM checks and 2,735 retained DB window/lifecycle,
work, startup, failure-fidelity and replay checks, with no failures or skips.
IVM source/test and DB test-inclusive typechecks pass. Changed-oracle lint
passes. These commands cover the signed support/native-hook/result receiving
paths; they do not supply a new canonical mutation-closure claim.

Official `size:compare --packages db-ivm,db --files` includes all app scenarios
and both compression formats:

| Composition | App eager gzip delta | App eager Brotli delta |
| --- | ---: | ---: |
| Runnable checkpoint | +752 B | +746 B |
| Direct options | +720 B | +713 B |
| Direct options and interval jump | +712 B | +635 B |

All deltas are against the same merge-base on origin/main. The last row saves
40 gzip / 111 Brotli relative to the checkpoint. IVM's all-exports package
remains +426 gzip / +396 Brotli; DB remains +231 / +149. The interval-only
change saves app bytes while increasing the package's Brotli by nine bytes;
compression results depend on the complete bundle. The typical app is the
primary weight measure, and neither package has reached the final gate.

## Investigated alternatives and limits

Source-app proxies rejected support/pending container fusion: the weighted
entry variant saves zero gzip and adds 64 Brotli bytes while retaining payloads
under negative support; the variant keeping negative support numeric adds
26 gzip / 77 Brotli. Neither enters production. A request-slot representation
also grows the gzip proxy. Those are diagnostic source proxies, not official
artifact or runtime comparisons.

Removing the final ordering consolidator remains unadopted. It can expose
transient rows to downstream callbacks and changes queued-message delivery;
final signed rows alone do not settle those receiving contracts. The stage
remains in production.

Further byte reduction, exact-final-source mutation coverage and isolated
runtime measurements remain required. This record does not claim negative
production weight, preserved elapsed performance, PR readiness or CI success.


## Allocator investigation

Five exact-key allocator drafts each agree on 49,983 scratch differential cases,
including 10,000 generated insertion positions and valid integer/fractional
bounds. This is a candidate filter, not new registered oracle coverage. The
first probe incorrectly delegated contradictory bounds and the reserved
smallest integer to the former library; both expectation/domain mistakes and
the corrected run are retained. No production bug is claimed from them.

The official shared-carry draft reports app +695 gzip / +678 Brotli; the
repeat-tail draft reports +686 / +633. Neither is adopted. Eighteen sequential
fresh-process Node allocator microbenchmarks show repeat-tail append medians
1.017–1.042 times the current helper and prepend medians 1.016–1.063 times it,
with mixed gap results. This is an unfavorable hot-path signal for a small byte
saving, not a full TopK or cross-engine performance verdict. The source was
restored after the size experiments.

## Update, 2026-12-08

The single jumping loop in `difference` is replaced by two forward-only loops. Three gap-check mutants of the jump condition made the loop run forever, and a timeout is not a kill. See [Changed-function gap checks](2026-12-08-topk-path-proxy-pipeline-cache-and-mangle.md#changed-function-gap-checks).
