---
'@tanstack/db': patch
'@tanstack/db-ivm': patch
'@tanstack/query-db-collection': patch
---

Let queued backend answers settle during live-query reloads. Keep the root and affected Collection facades on the previous snapshot until their rows and indexes can publish together, then settle the applied receipt.

Keep filtered subscribers, rollback metadata, and built-in indexes consistent when callbacks write or change a sync run.

Preserve the exact value thrown by a facade readiness callback, including `undefined`, after publishing the complete result.

Retain graph changes during a child Collection's reload until its current sync callbacks can publish rows and activation readiness coherently.

Ignore late hydration seeds during a source truncate's raw callback, including when the replacement later fails.

Report Query DB ordered refetch changes after their rows apply so held answers do not retain duplicate first-page requests.
