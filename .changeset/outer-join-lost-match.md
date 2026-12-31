---
'@tanstack/db-ivm': patch
'@tanstack/db': patch
---

Keep live queries and Effects up to date when one optimistic transaction changes both sides of a join. INNER, LEFT, RIGHT and FULL joins could show old values when a matching pair moved to a new join key. Outer joins could also show the previous value of a row updated as its last match was deleted.
