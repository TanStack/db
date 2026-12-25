---
'@tanstack/db': patch
'@tanstack/db-ivm': patch
---

Support direct `Collection` `BTreeIndex`-backed probing in `JoinOperator` for eager single-equality `inner` and `left` joins, avoiding duplicate `#indexA`/`#indexB` row copies and skipping initial right-side hydration (`includeInitialState: false`) while preserving `BTreeIndex` tree-shaking.
