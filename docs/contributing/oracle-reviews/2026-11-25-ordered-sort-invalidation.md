# Ordered sort-column invalidation

Decision ID: `ordered-sort-invalidation-2026-11-25`.

Authority: the maintainer selected “Allow bounded repair for any sort-column
change” on 2026-11-25. The question explicitly identified the architecture's
later-order-term exemption and the possible additional bounded refetch.

An authoritative change to a secondary sort column can invalidate a finite
source prefix, even when the leading value and source key stay unchanged.
Core may start bounded repair for a change to any authored source sort column
when needed to establish the correct window. This supersedes the sentence in
`query/live/ARCHITECTURE.md` that exempted later-order-term-only updates from
authoritative repair.

The existing window and publication laws still govern that repair. While an
asynchronous replacement is incomplete, the last coherent public snapshot stays
visible. After its establishing rows apply and the required continuation
finishes, core publishes the recomputed window. A change that compares equal
under the complete source order does not require broader demand.

The distinguishing history has three rows that tie on the leading comparison.
Rows A and C share one exact leading value; B has a different value that ties
under the ordering comparison. Their secondary values order them A, B, C.
A finite request and its exact-equality request can install A and C while B
remains unacquired. Moving only A's secondary value past C makes B the correct
first row. Publishing C from the installed rows violates the window law.
Bounded repair acquires B and preserves the old public snapshot until the
replacement can publish.

This decision permits the additional bounded acquisition. It does not require
one when established source coverage already proves the replacement window,
change comparison semantics, or authorize full-source work where an existing
bounded repair suffices.

## Clarification after the November 30 domain decision

The [supported-domain decision](2026-11-30-ordered-pagination-contract.md)
puts the concrete mixed-sort input that motivated the distinguishing history
above outside the supported domain. That input remains historical design
evidence, rather than a supported-domain production counterexample. The
permission for bounded repair when needed still applies.

Supported histories may already have acquired the complete leading tie group.
The graph can then recompute later terms and stable key ordering from that
established coverage, so a secondary-only change may require no new acquisition.
This does not restore the former unconditional later-order-term exemption or
require an acquisition when established coverage proves the correct window.
