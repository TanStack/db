---
'@tanstack/db': patch
---

Short-circuit `BTreeIndex.update()` when `Object.is(oldValue, newValue)` and the key is already indexed, avoiding redundant `normalizeValue`, `valueMap`, and range-domain bookkeeping on unchanged indexed fields, and guard `removeFromBucket`/`removeRangeValue` on unseen-key updates.
