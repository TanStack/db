# Ordered subset fulfillment

Decision ID: `ordered-subset-fulfillment-2026-11-24`.

Authority: maintainer decision in the pagination investigation on 2026-11-24:
“we're not going to support providers lying to core.” The maintainer also
identified the Collection adapter conformance oracles as the owner of these
adapter obligations.

This confirms the existing [Query Collection contract](../../collections/query-collection.md#server-pagination-with-live-queries):
`queryFn` fulfills the requested filter, order, offset and limit. A fixed-size
endpoint must be drained far enough to fulfill that request. An unlimited
request drains to source exhaustion. A failed or incomplete acquisition is not
returned as partial success.

## Boundary and consequences

A successful finite ordered subset load establishes the result selected by its
request data. It supplies the requested number of rows, or every remaining
matching row when that request's scope is exhausted. A provider's physical page
size may be smaller than the requested limit; the sync adapter must continue
acquiring the missing pages before fulfilling the subset load. It also waits
for every applied receipt that establishes that result. Independent sync
transactions and unchanged rows already applied to the source Collection do
not discharge a missing part of the acquisition.
For a cursor request, the required forward rows belong to `whereFrom`; optional
`whereCurrent` tie rows do not count as those forward rows. Returning that
current tie alongside the limited forward result remains permitted. Extra rows
retained for independent demands need not be removed.

One physical acquisition may use several provider transports and sync
transactions. Those boundaries need not coincide with a window or a
publication. Core retains its separate leading tie-group acquisition and
publication obligations. An individual finite answer need not extend beyond
its requested limit to include a leading tie; core acquires that tie separately.
A full finite result does not establish broader
source exhaustion, and a short complete result establishes exhaustion only for
the exact requested scope after its cursor or offset.

Core may assume this collaborator contract. This decision does not add response
metadata, a new return type, or a fallback that tries to recover from a falsely
fulfilled result. The existing receipt and return types stay unchanged.

## Correcting the investigation

The November 23 experiment allowed a controlled sync adapter to fulfill after
returning only A for a limit-2 demand over provider rows A, B, C, while an
independent sync transaction applied C. That is not a legal successful subset
load under this decision or the existing Query contract. It is an adapter
conformance violation, not a required core-pagination behavior.

The frozen experiment and its RED results remain historical evidence. The
earlier conclusion that core needs response attribution to handle that history
is superseded: the unsupported premise is the incomplete successful result.
Neither a new result protocol nor a more expensive continuation algorithm is
needed to accommodate that premise.

The core and Query history grammars retain provider page-size variation,
separate sync transactions, independent deliveries and the existing run
budgets. Their controlled sync adapters now fulfill complete demands. The
independent window model and its comparison are unchanged. The offset-count
and empty-to-nonempty refetch repairs remain separate changes with their
original RED/GREEN and original-defect mutant evidence.

## Conformance ownership

The shared family belongs in `packages/db-adapter-conformance`, under the
on-demand loading family in [MIGRATION.md](../../../packages/db-adapter-conformance/MIGRATION.md).
Its draft law set already assigns complete query results to DEM-2, applied
settlement across needed provider responses to DEM-4, and ordered windows and
prefixes to DEM-18. The newer in-progress shared stream owner checks equality
demands, stream ownership, settlement and admission; its stated scope does not
yet cover ordered limits or provider page draining. This investigation does
not claim that those shared ordered conformance witnesses already exist.

Required receiving witness for that family: a real sync adapter over a
controlled provider whose complete matching rows are independently known,
with a physical page cap smaller than the requested limit, a held later page,
and an independent sync transaction. Before the final required page and its
applied receipts, the subset load must remain pending. At fulfillment, compare
the complete requested result. An early-fulfillment mutant must fail that
same judgment. Cover cursor and offset requests, short exhausted scopes,
unlimited requests, and duplicate-suppressed rows without confusing applied
change counts with response cardinality.

The core pagination owners judge windows for conforming adapters. Shared
adapter conformance judges whether each adapter supplies that premise; no
second conformance model is added to core for the same obligation.
