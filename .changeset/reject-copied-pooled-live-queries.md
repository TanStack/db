---
'@tanstack/db': patch
---

A hook config's `pool` now accepts only the `pooledLiveQueries` value itself. Before, any object with a `createPooledLiveQuery` function, such as `{ ...pooledLiveQueries }`, was accepted and pooled. Now such a value throws `InvalidPoolOptionError`, as every other invalid `pool` does. Apps that do not pool still bundle no pooling code.
