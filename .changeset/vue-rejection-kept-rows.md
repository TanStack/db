---
'@tanstack/vue-db': patch
---

A rejected query input no longer empties the keyed `state` map a caller kept from an earlier read; reads of the result still show no rows, as in the other framework adapters.
