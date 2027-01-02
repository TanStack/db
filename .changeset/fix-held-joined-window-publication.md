---
'@tanstack/db': patch
---

Hold publication during an imperative window move when an ordered source loader blocks behind an already in-flight finite refill request, so partial rows do not publish before the moved window settles.
