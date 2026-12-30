---
'@tanstack/db-ivm': patch
'@tanstack/db': patch
---

Keep the updated row in live queries and Effects when one optimistic transaction changes that row and deletes its last match. LEFT, RIGHT and FULL joins could previously show the old value until another change arrived.
