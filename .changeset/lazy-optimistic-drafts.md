---
'@tanstack/db': patch
---

Reduce the time for optimistic updates that replace a whole field on a plain row. Preserve edits through shared references in replacement arrays, objects, Maps, and Sets without changing the original row.
