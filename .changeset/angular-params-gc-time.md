---
'@tanstack/angular-db': patch
---

`injectLiveQuery({ params, query, gcTime })` now honours a caller `gcTime`, as every other adapter's reactive input does. Before, the reactive `params` form always used the 1 ms adapter default and its types did not accept `gcTime`. Omitting `gcTime`, or passing `undefined`, still uses the 1 ms default.
