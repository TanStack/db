---
'@tanstack/db': patch
---

Keep sibling subscriptions to the same source behind the shared truncate-replay publication barrier while another sibling's already-failed replay still has active retry or replacement work loading.
