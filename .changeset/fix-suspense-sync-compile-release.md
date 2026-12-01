---
'@tanstack/react-db': patch
---

Release Suspense retry-cache entries when `compile()` synchronously transitions a collection to `error`, `crashed`, or `cleaned-up` before `status:change` listener registration
