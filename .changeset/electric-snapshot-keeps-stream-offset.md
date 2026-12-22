---
'@tanstack/electric-db-collection': patch
---

An on-demand collection no longer keeps a row that the backend deleted, or an old value of a row it updated, when a new subset loads while that change is on its way. `ShapeStream.requestSnapshot` in `@electric-sql/client` (through 1.5.28) aborts the stream's live request and then moves the stream to the snapshot's offset, so a stream with a position skipped every change between that position and the snapshot's. The adapter now gives a successful subset snapshot's response the stream's own offset, so the stream resumes where it was and delivers those changes. With persistence, the saved resume cursor after a subset snapshot is now that same position, so a restart also resumes before those changes instead of after the snapshot's offset. A stream that has no position yet (`now`) still starts from the snapshot's, and a failed snapshot's response reaches the client unchanged.
