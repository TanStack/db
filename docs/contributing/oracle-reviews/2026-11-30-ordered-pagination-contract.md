# Ordered pagination contract decisions

Decision ID: `ordered-pagination-contract-2026-11-30`.

Authority: on 2026-11-30 the maintainer replied “Agreed” to these three
recommendations: homogeneous on-demand sort columns allowing null/undefined,
invalidation reports after write acceptance, and report coalescing per turn.

## Supported sort domain

Each authored sort expression in ordered on-demand pagination has one supported
non-nullish value type. Null and undefined may accompany that type. The domain
is the column's declared source domain, not merely the values observed in one
page. Configured string collation still governs string comparisons. Existing
supported numeric, Date and other comparison semantics are unchanged; this
decision does not add support for another value type.

For example, numeric `2` and textual `"2"` in the same ordered column are outside
this contract. Their accidental comparison equality does not establish a
supported pagination tie. Homogeneous strings such as `"2"` and `"02"` continue
to use their configured string collation and the existing stable tie-breaker.
Null placement keeps its configured meaning.

The investigation found that the default mixed primitive comparison could tie
`"foo"` with both numeric 2 and numeric 3, while ordering 2 before 3. Honest
providers can then return identical finite prefixes for sources whose keyed
public windows differ. Full keyed-row totality alone does not justify a finite
tie-completion rule for that broader domain.

The rejected mixed-domain histories remain historical design evidence. They
must not be counted as supported-domain production defects after this decision.
Their removal or replacement in a normal oracle campaign must identify this
decision and account for retired states and run budgets. Supported homogeneous
histories, collation controls, publication laws and work bounds remain required.

This is a domain precondition. It does not require an exhaustive runtime type
scan, a new type tag in request data, or a mandatory throw for unsupported data.
It does not change equality/coercion rules or the behavior of fully loaded
local queries. The separate exact-subset fulfillment obligation remains: a
sync adapter must fulfill the actual request, including applied settlement.

## Invalidation after acceptance

A sync adapter may report invalid loaded-subset coverage after its establishing
sync transaction is accepted, before those writes apply. An optimistic
transaction may still hold their application. The report establishes no
visible rows and does not settle a subset load or release a publication gate.

The existing applied-settlement and coherent-publication laws remain. A
successful subset load waits for its establishing applied receipts. Public
windows must retain the last coherent snapshot while required replacement work
is held. Reporting later remains permitted when those laws are preserved; early
reporting is allowed, not required as an implementation policy.

This supersedes wording that required every invalidation report to wait until
the refetched rows applied.

## Per-turn coalescing

Qualifying replies received while one invalidation notification is queued
coalesce into one notification. A later reply after that notification has fired
may queue another notification, including during the same public refetch or
`invalidateQueries` action. Tests may control these reply bursts with the
existing queued-notification boundary.

The whole public action has no one-report cap. Each queued burst still has the
one-report cap, and every report still needs a qualifying coverage change.
Unchanged-backend, no-later-page and work laws remain. A staggered response
schedule does not authorize redundant reports inside one coalescing interval.

This supersedes the oracle prose and comparison that imposed one report over
an entire action regardless of reply timing.

## Scope of this approval

The earlier decision permitting bounded repair for any sort-column change
when needed still applies. It does not require an acquisition when established
coverage already proves the correct window.

These decisions do not grant a mutation-gap allowance, waive a receiving
witness, or establish that a candidate implementation passes its final checks.
