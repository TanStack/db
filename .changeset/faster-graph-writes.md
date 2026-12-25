---
'@tanstack/db-ivm': patch
---

Speed up incremental live-query updates. Graph edges append messages instead of shifting the queue on every send, and an ordered window finds how many rows its source has confirmed by bisection instead of testing each row.
