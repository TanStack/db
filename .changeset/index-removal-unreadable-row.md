---
'@tanstack/db': patch
---

`BTreeIndex` and `BasicIndex` no longer warn ("Failed to evaluate index expression for key … during removal", warning 216) and go on when a row they remove cannot be read. A row that a sync source cannot read while the Collection holds it is a bug in that source, which the adapter conformance tests check for every row an adapter writes. The read's error now propagates: the write that removes the row throws, and the Collection fails as it does for any other failed index update, where before the index kept a stale entry for the removed key.
