---
'@tanstack/db': patch
---

Reduce the time for optimistic updates that replace a whole field on a plain row. Preserve edits through shared references in replacement arrays, objects, Maps, and Sets without changing the original row. A new object replaces the old one even when their contents match. Later edits through a saved reference to the old object no longer affect that field.
