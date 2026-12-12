---
'@tanstack/db': patch
---

Speed up optimistic updates that replace a whole field on a plain row. When a replacement array reuses a stored object, edits through the draft now reach the update without changing the original row.
