---
'@tanstack/db': patch
---

Stop reading a whole index range when an equality in the same `and` already leaves few rows. Deleting a row from an ordered, limited live query with an indexed range filter no longer slows down as the collection grows.
