---
'@tanstack/db': patch
---

Suppress unchanged live-query updates using static watched-path extraction and union subscriber dispatch in `CollectionChangesManager`. Live queries whose accessed source fields are statically known skip virtual-property enrichment and D2 fan-out when an update leaves every watched path equal.
