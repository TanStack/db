---
'@tanstack/db': patch
---

Speed up ordered Collection snapshots without an index, filtered snapshot scans, and numeric ordering. A snapshot with a limit keeps only the rows that can be in its result instead of sorting every row. Numeric comparisons take a direct path in sorts and index operations.
