---
'@tanstack/db': patch
---

Read the equalities of an `and` before its ranges, and skip an index range when an equality already leaves few rows. Deleting a row from an ordered, limited live query with an indexed range filter no longer slows down as the collection grows.
