---
'@tanstack/db': patch
---

Keep correlated `toArray` results empty when both join keys are null or undefined, including when rows arrive after subscription.
