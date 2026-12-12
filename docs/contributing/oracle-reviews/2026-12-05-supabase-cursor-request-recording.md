# Supabase cursor request recording

Reviewed source: `ca7fa70cdef4408a4216c1b7ae689e0cd4a9983d`.
This repair changes only the ordered-window oracle and its recording support.

The adopted law remains unchanged: a settled on-demand window contains the
first matching rows in query order, and a cursor acquisition supplies the
boundary ties and enough later rows. Authority: the Supabase Collection guide's
supported operations and row-cap section, and `LoadSubsetOptions`' cursor
contract. Neither contract orders the HTTP starts of the cursor's disjoint
tie and following-row reads.

The real-stack CI determinism test rejected two recordings of the same history
(`beforeMatch=3`, `hits=2`, `limit=4`, `extraMembers=740`, tied native
continuation). Each recording held the same eight request searches. Only the
starts of the two page chains at offsets zero and two exchanged places.
`loadWindow` starts the reads with `Promise.all`; `fetchAllPages` advances each
chain after its preceding response. The receiver recorded fetch invocation
order, and the shared driver accidentally promoted that interleaving to a
required trace order.

The corrected recording uses the authored cursor expressions to identify those
two branches. It retains their request sequences in separate arrays. A request
outside the two predicates is an ordered barrier, so a later phase cannot merge
into an earlier phase. Every occurrence retains its exact search string. The
projection omits only the sibling start interleaving. It does not sort either
branch, cross barriers, remove duplicates, or alter a public row observation.
The existing cursor/window comparison still checks the same obligations.

## Evidence

- **RED:** The unmodified real-stack CI receiver failed its determinism test
  at `live keyset continuation`. A behavior-preserving extraction of the
  published raw recorder also failed three supporting controls: the two CI
  schedules, the interleaving family, and an independently authored descending
  cursor. Ten distinguishing corruption controls passed before the repair.
- **Recording GREEN:** Fourteen supporting checks pass. They include both CI
  schedules and all 35 interleavings of the four tie requests and three
  following-row requests, with their next-boundary barrier.
- **Corruption controls:** Removing or duplicating one request; changing its
  filter, order, limit, or offset; reversing pages within either branch; and
  moving a request across a barrier or phase all give different recordings.
  Restoring the raw recorder fails the legal-schedule controls. A whole-trace
  sorting mutant fails both branch-order controls and the barrier controls.
  Both mutations are restored byte-for-byte before the 14-check GREEN rerun.
- **Shared comparison:** Six bound calibrations remove the bounded live
  continuation, omit an initial row, omit or duplicate a settled row, reverse
  settled row order, or omit an isolated cursor row. Each corruption must fail
  its named existing law. The controlled receiver, including both campaigns,
  determinism, and these calibrations, passes 150 tests.
- **Real receiver GREEN:** The task-owned local-stack receiver passes 132
  checks, including both campaigns, every determinism check, and the six bound
  calibrations. The constructed native-cursor state reaches five histories in
  each campaign. Its entry point, installed Supabase client, PostgREST two-row
  cap, Realtime warm-up, model, history grammar, fixed seed 2413, 16-run budget,
  and declared states are preserved. CLI 2.116.0 starts the isolated project,
  and `stop --no-backup` removes it after the run.

The local run uses Node 24.19.0, Supabase JS/PostgREST JS 2.119.0, Query Core
5.107.1, and the pinned oracle package at `b3dbde0`. The Supabase client
versions agree with the reviewed lockfile. The real server images are
`public.ecr.aws/supabase/postgrest:v16.1` and
`public.ecr.aws/supabase/postgres:17.6.1.165`; these are separate from the SDK
and CLI versions. The original Linux CI RED uses
Node 22.13.1; the local GREEN runs on macOS with the real Docker provider.
These are separate receiving observations, not an identical-environment replay.
A runner-only guard records 189 loaded workspace source files and rejects a
source or dist outside the frozen checkout. Their hashes match the reviewed
commit. All 197 production files in the four receiving packages match too;
shared checkout dist files supply no production claim.

The task-local ledger retains each CI finding, its action, and its remaining
evidence. The task-local artifacts include the original CI traces, RED/GREEN
logs, and source and runtime identities. No production mutation is part of this
repair; recorder controls test the observer, and registered calibrations test
the product-law comparison.

## Requirement audit and limits

ORC-001/002: the product law, authority, and independent row model are unchanged.
ORC-003/009: prose maps the request phases to the two authored cursor branches
and explains the information the recording retains. ORC-004/007/015: the
existing legal histories, fixed/random campaigns, budgets, and declared states
are preserved. ORC-005/014: the controlled and real receivers continue to use
the same model and comparison; the real-host result remains a separate gate.
ORC-006: the recording controls and six bound calibrations challenge retained
distinctions. ORC-010: existing observation checkpoints and cleanup paths stay
in place. ORC-012: this record is tied to the reviewed source above; final logs
identify the repaired test-file hashes. ORC-013: the existing tied-cursor
construction crosses the provider cap and the bounded continuation, and the
calibrations reject losing either its row coverage or required keyset read.
ORC-016: supporting unit checks live outside the oracle; corrupt public
observations use the shared comparison through `calibrations`.

ORC-008 does not apply: the product reference model's state is unchanged. The
recording abstraction is justified by the independent-branch schedules and
the request/barrier controls. ORC-011 introduces no second product model:
the identified defect is in request capture, and the existing independent row
model remains the judgment. No design-grammar trigger fired: this repair adds
no product law and changes no model rule.

The request projection handles this oracle's authored single-column native
numeric cursors. It is not a general HTTP happens-before reconstruction. It
does not make an exact request count or a particular paging plan a new product
promise. Existing limits, including concurrent writes during pagination,
composite external cursors, and mismatched backend text collation, remain.
