# Svelte useLiveQuery mutation report

Source at final scan: `2968155e84f4b3fb5e08cbaaba8c190bb555c0ef` (same
production and semantic oracle as the scan's initial working tree).
Baseline: `191f411cd194150fccaf32779989a2281fd02fe6`.
Both scans use seed 2490 and two contexts, with 120000 ms limits.

```sh
pnpm gap-report --package packages/svelte-db \
  --source src/useLiveQuery.svelte.ts --seed 2490 --contexts 2 \
  --first-limit 120000 --hang-limit 120000 --mutant-limit 120000 \
  --out /tmp/pr2514-gap-final-report
```

Baseline run `95299541cf04`: {'survived': 40, 'killed': 86, 'unreached': 30, 'crashed': 5}.

Final run `aeb5c81bed19`: {'crashed': 9, 'killed': 91, 'survived': 49, 'unreached': 12}.

Final report is non-provisional. Baseline passed all six
oracle files; final passed all seven. Final baseline also passed all eight
ordinary files: 15 files, 1,176 tests in total. No nondeterministic tests were
reported. Ordinary tests are not credited as registered oracle kills.

Stable-key comparison: 160 shared, 1 new and 1 removed.
All 70 remaining keys were also gaps in the baseline. Five shared keys gained
registered kills, and 0 baseline kills regressed. The changed storage-initializer key is
new and is killed; the old initializer key disappears. No removed key is used
to claim a survivor was fixed.

The earlier report at `/tmp/pr2514-gap-head-report` was provisional because
SSR handoff hit a stale Vite prebundle. The clean rerun at
`/tmp/pr2514-gap-final-report` supersedes it. Both have the deterministic input
identifier `aeb5c81bed19`; the final rerun ran after the paired baseline job
ended and all baseline files passed. This removes the cache-race setup failure
from the final evidence.

## Remaining gaps

These are open gaps, not confirmed production defects. This report does not
claim they are closed or waive them. They include dependency/query identity,
on-demand inputs, observer release and metadata paths, plus unchanged helpers
in the same source file. The production change is still one storage expression;
no source or oracle law was changed to force these outcomes to count as kills.

The repository's changed-function rule requires kills or an explicit maintainer
allowance for anchored gaps. No allowance is recorded here. The report retains
each stable key below so any allowance or subsequent repair has a concrete scope.

Some differences are allowed by the existing result contract: the separate
controls in the contract-correction record accept original deep state, copied
rows and tracking-only wrappers. They are not counted as oracle kills and no
representation guarantee is introduced. State-map rebuild versus incremental
updates can also preserve final values; a new performance contract is not
inferred merely to reject it.

| Function | Killed | Remaining by outcome |
| --- | ---: | --- |
| `snapshotRows` | 4 | {'crashed': 2} |
| `toValue` | 5 | {'crashed': 1} |
| `useLiveQuery` | 61 | {'survived': 44, 'unreached': 12, 'crashed': 5} |
| `onPreload` | 1 | {'crashed': 1, 'survived': 2} |
| `onWindowChange` | 0 | {'survived': 1} |
| `syncFromObserver` | 10 | {'survived': 2} |
| `state` | 1 | {} |
| `data` | 6 | {} |
| `collection` | 2 | {} |
| `get` | 1 | {} |

## Anchored gap inventory

### useLiveQuery.svelte.ts:M1 — snapshotRows:46 — crashed

Original:

```text
Array.isArray(data)
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#snapshotRows:if-true:if ( Array . isArray ( data ) ) return [ ... data ]
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M5 — snapshotRows:47 — crashed

Original:

```text
data === undefined ? [] : [data]
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#snapshotRows:return-undefined:return data === undefined ? [ ] : [ data ]
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M8 — toValue:108 — crashed

Original:

```text
typeof value === `function`
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#toValue:if-false:if ( typeof value === `function` ) { return ( value as ( ) => T ) ( ) }
```

Baseline outcome: `crashed`.

### useLiveQuery.svelte.ts:M17 — useLiveQuery:363 — survived

Original:

```text
isCollection(unwrappedParam)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const inputIsCollection = isCollection ( unwrappedParam )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M19 — useLiveQuery:366 — survived

Original:

```text
?.
```

Replacement:

```text
.
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:optional-chain:const dbClient = inputIsCollection ? contextDbClient : ( ( unwrappedParam as { client ? : DbClient } | null ) ?. client ?? contextDbClient )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M21 — useLiveQuery:369 — survived

Original:

```text
inputIsCollection
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( inputIsCollection ) { const syncMode = ( unwrappedParam as { config ? : { syncMode ? : string } } ) . config ?. syncMode if ( syncMode === `on-demand` ) { console . warn ( `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` + `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` + `Instead, use a query builder function:\n` + `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` + `Or switch to syncMode "eager" if you want all data to sync automatically.` , ) } if ( unwrappedParam . status === `idle` ) { unwrappedParam . startSyncImmediate ( ) } return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } ) }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M22 — useLiveQuery:373 — survived

Original:

```text
?.
```

Replacement:

```text
.
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:optional-chain:const syncMode = ( unwrappedParam as { config ? : { syncMode ? : string } } ) . config ?. syncMode
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M23 — useLiveQuery:375 — survived

Original:

```text
syncMode === `on-demand`
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-true:if ( syncMode === `on-demand` ) { console . warn ( `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` + `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` + `Instead, use a query builder function:\n` + `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` + `Or switch to syncMode "eager" if you want all data to sync automatically.` , ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M24 — useLiveQuery:375 — survived

Original:

```text
syncMode === `on-demand`
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( syncMode === `on-demand` ) { console . warn ( `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` + `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` + `Instead, use a query builder function:\n` + `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` + `Or switch to syncMode "eager" if you want all data to sync automatically.` , ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M25 — useLiveQuery:375 — survived

Original:

```text
===
```

Replacement:

```text
!==
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:if ( syncMode === `on-demand` ) { console . warn ( `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` + `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` + `Instead, use a query builder function:\n` + `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` + `Or switch to syncMode "eager" if you want all data to sync automatically.` , ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M26 — useLiveQuery:376 — unreached

Original:

```text
console.warn(
          `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` +
            `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` +
            `Instead, use a query builder function:\n` +
            `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` +
            `Or switch to syncMode "eager" if you want all data to sync automatically.`,
        )
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:console . warn ( `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` + `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` + `Instead, use a query builder function:\n` + `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` + `Or switch to syncMode "eager" if you want all data to sync automatically.` , )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M27 — useLiveQuery:386 — survived

Original:

```text
unwrappedParam.status === `idle`
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-true:if ( unwrappedParam . status === `idle` ) { unwrappedParam . startSyncImmediate ( ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M28 — useLiveQuery:386 — survived

Original:

```text
unwrappedParam.status === `idle`
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( unwrappedParam . status === `idle` ) { unwrappedParam . startSyncImmediate ( ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M29 — useLiveQuery:386 — survived

Original:

```text
===
```

Replacement:

```text
!==
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:if ( unwrappedParam . status === `idle` ) { unwrappedParam . startSyncImmediate ( ) }
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M30 — useLiveQuery:387 — survived

Original:

```text
unwrappedParam.startSyncImmediate()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:unwrappedParam . startSyncImmediate ( )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M31 — useLiveQuery:389 — crashed

Original:

```text
(previous = {
        collection: unwrappedParam,
        client: dbClient,
        queryHash: getStableValueHash(
          [`collection`, unwrappedParam.id],
          `queryKey`,
        ),
        onPreload: () => {},
        move: undefined,
      })
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:return-undefined:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M33 — useLiveQuery:391 — survived

Original:

```text
client: dbClient
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )~2
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M34 — useLiveQuery:392 — survived

Original:

```text
queryHash: getStableValueHash(
          [`collection`, unwrappedParam.id],
          `queryKey`,
        )
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )~3
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M35 — useLiveQuery:392 — survived

Original:

```text
getStableValueHash(
          [`collection`, unwrappedParam.id],
          `queryKey`,
        )
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M36 — onPreload:396 — crashed

Original:

```text
onPreload: () => {}
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#onPreload:field-drop:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M37 — useLiveQuery:397 — survived

Original:

```text
move: undefined
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:return ( previous = { collection : unwrappedParam , client : dbClient , queryHash : getStableValueHash ( [ `collection` , unwrappedParam . id ] , `queryKey` , ) , onPreload : ( ) => { } , move : undefined , } )~4
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M38 — useLiveQuery:402 — survived

Original:

```text
deps.map((dep) => toValue(dep))
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const dependencyValues = deps . map ( ( dep ) => toValue ( dep ) )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M39 — useLiveQuery:402 — survived

Original:

```text
toValue(dep)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const dependencyValues = deps . map ( ( dep ) => toValue ( dep ) )~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M40 — useLiveQuery:407 — survived

Original:

```text
?.
```

Replacement:

```text
.
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:optional-chain:const configuredQueryKey = ( unwrappedParam as { queryKey ? : MaybeGetter < LiveQueryKey > } | null ) ?. queryKey
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M52 — useLiveQuery:420 — crashed

Original:

```text
previous
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:return-undefined:return previous
```

Baseline outcome: `crashed`.

### useLiveQuery.svelte.ts:M57 — useLiveQuery:432 — survived

Original:

```text
identifyLiveQuery(
              preparedValue,
              {
                claims: sourceIdClaims,
                client: dbClient,
                bindingName: `useLiveQuery`,
              },
              getLiveQueryHash,
            )
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const derivedHash = dbClient && ! queryKey ?. length ? identifyLiveQuery ( preparedValue , { claims : sourceIdClaims , client : dbClient , bindingName : `useLiveQuery` , } , getLiveQueryHash , ) : undefined
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M59 — useLiveQuery:436 — survived

Original:

```text
client: dbClient
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:const derivedHash = dbClient && ! queryKey ?. length ? identifyLiveQuery ( preparedValue , { claims : sourceIdClaims , client : dbClient , bindingName : `useLiveQuery` , } , getLiveQueryHash , ) : undefined~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M60 — useLiveQuery:437 — survived

Original:

```text
bindingName: `useLiveQuery`
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:const derivedHash = dbClient && ! queryKey ?. length ? identifyLiveQuery ( preparedValue , { claims : sourceIdClaims , client : dbClient , bindingName : `useLiveQuery` , } , getLiveQueryHash , ) : undefined~3
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M63 — useLiveQuery:446 — survived

Original:

```text
!
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:drop-not:queryHash = deps . length > 0 && ! queryKey ?. length ? getStableValueHash ( [ `deps` , dependencyValues , derivedHash ?? getLiveQueryHash ( preparedValue ) , ] , `queryKey` , ) : ( derivedHash ?? getLiveQueryHash ( preparedValue , queryKey ) )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M64 — useLiveQuery:446 — survived

Original:

```text
?.
```

Replacement:

```text
.
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:optional-chain:queryHash = deps . length > 0 && ! queryKey ?. length ? getStableValueHash ( [ `deps` , dependencyValues , derivedHash ?? getLiveQueryHash ( preparedValue ) , ] , `queryKey` , ) : ( derivedHash ?? getLiveQueryHash ( preparedValue , queryKey ) )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M65 — useLiveQuery:447 — unreached

Original:

```text
getStableValueHash(
                [
                  `deps`,
                  dependencyValues,
                  derivedHash ?? getLiveQueryHash(preparedValue),
                ],
                `queryKey`,
              )
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:queryHash = deps . length > 0 && ! queryKey ?. length ? getStableValueHash ( [ `deps` , dependencyValues , derivedHash ?? getLiveQueryHash ( preparedValue ) , ] , `queryKey` , ) : ( derivedHash ?? getLiveQueryHash ( preparedValue , queryKey ) )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M66 — useLiveQuery:451 — unreached

Original:

```text
??
```

Replacement:

```text
&&
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:queryHash = deps . length > 0 && ! queryKey ?. length ? getStableValueHash ( [ `deps` , dependencyValues , derivedHash ?? getLiveQueryHash ( preparedValue ) , ] , `queryKey` , ) : ( derivedHash ?? getLiveQueryHash ( preparedValue , queryKey ) )~3
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M67 — useLiveQuery:451 — unreached

Original:

```text
getLiveQueryHash(preparedValue)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:queryHash = deps . length > 0 && ! queryKey ?. length ? getStableValueHash ( [ `deps` , dependencyValues , derivedHash ?? getLiveQueryHash ( preparedValue ) , ] , `queryKey` , ) : ( derivedHash ?? getLiveQueryHash ( preparedValue , queryKey ) )~2
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M70 — useLiveQuery:460 — unreached

Original:

```text
!(error instanceof UnhashableQueryIRError)
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-true:if ( ! ( error instanceof UnhashableQueryIRError ) ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M71 — useLiveQuery:460 — unreached

Original:

```text
!(error instanceof UnhashableQueryIRError)
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( ! ( error instanceof UnhashableQueryIRError ) ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M72 — useLiveQuery:460 — unreached

Original:

```text
!
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:drop-not:if ( ! ( error instanceof UnhashableQueryIRError ) ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M73 — useLiveQuery:461 — unreached

Original:

```text
queryKey?.length
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-true:if ( queryKey ?. length ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M74 — useLiveQuery:461 — unreached

Original:

```text
queryKey?.length
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( queryKey ?. length ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M75 — useLiveQuery:461 — unreached

Original:

```text
?.
```

Replacement:

```text
.
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:optional-chain:if ( queryKey ?. length ) throw error
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M77 — useLiveQuery:465 — survived

Original:

```text
isCollection(preparedValue)
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( isCollection ( preparedValue ) ) { collection = preparedValue } else { collection = resolveLiveQueryValue ( preparedValue , { gcTime : DEFAULT_GC_TIME_MS , pool : dbClient ? false : undefined , previousCollection : previous ?. ownsCollection && previous . client === dbClient ? previous . collection : null , windowOwner : sourceIdClaims , onWindowChange : ( move ) => { commitWindow = move } , } ) }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M78 — useLiveQuery:465 — survived

Original:

```text
isCollection(preparedValue)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:if ( isCollection ( preparedValue ) ) { collection = preparedValue } else { collection = resolveLiveQueryValue ( preparedValue , { gcTime : DEFAULT_GC_TIME_MS , pool : dbClient ? false : undefined , previousCollection : previous ?. ownsCollection && previous . client === dbClient ? previous . collection : null , windowOwner : sourceIdClaims , onWindowChange : ( move ) => { commitWindow = move } , } ) }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M80 — useLiveQuery:471 — survived

Original:

```text
gcTime: DEFAULT_GC_TIME_MS
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:collection = resolveLiveQueryValue ( preparedValue , { gcTime : DEFAULT_GC_TIME_MS , pool : dbClient ? false : undefined , previousCollection : previous ?. ownsCollection && previous . client === dbClient ? previous . collection : null , windowOwner : sourceIdClaims , onWindowChange : ( move ) => { commitWindow = move } , } )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M81 — useLiveQuery:472 — survived

Original:

```text
pool: dbClient ? false : undefined
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:collection = resolveLiveQueryValue ( preparedValue , { gcTime : DEFAULT_GC_TIME_MS , pool : dbClient ? false : undefined , previousCollection : previous ?. ownsCollection && previous . client === dbClient ? previous . collection : null , windowOwner : sourceIdClaims , onWindowChange : ( move ) => { commitWindow = move } , } )~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M88 — onWindowChange:478 — survived

Original:

```text
onWindowChange: (move) => {
            commitWindow = move
          }
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#onWindowChange:field-drop:collection = resolveLiveQueryValue ( preparedValue , { gcTime : DEFAULT_GC_TIME_MS , pool : dbClient ? false : undefined , previousCollection : previous ?. ownsCollection && previous . client === dbClient ? previous . collection : null , windowOwner : sourceIdClaims , onWindowChange : ( move ) => { commitWindow = move } , } )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M89 — useLiveQuery:488 — survived

Original:

```text
&&
```

Replacement:

```text
||
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:const cancelReclaimRelease = collection && ! isCollection ( preparedValue ) ? releaseDeferredOnReclaim ( collection , deferredCollections ) : undefined
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M90 — useLiveQuery:488 — survived

Original:

```text
!
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:drop-not:const cancelReclaimRelease = collection && ! isCollection ( preparedValue ) ? releaseDeferredOnReclaim ( collection , deferredCollections ) : undefined
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M91 — useLiveQuery:488 — survived

Original:

```text
isCollection(preparedValue)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const cancelReclaimRelease = collection && ! isCollection ( preparedValue ) ? releaseDeferredOnReclaim ( collection , deferredCollections ) : undefined
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M92 — useLiveQuery:489 — survived

Original:

```text
releaseDeferredOnReclaim(collection, deferredCollections)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:const cancelReclaimRelease = collection && ! isCollection ( preparedValue ) ? releaseDeferredOnReclaim ( collection , deferredCollections ) : undefined~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M99 — useLiveQuery:494 — survived

Original:

```text
isCollection(preparedValue)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:return ( previous = { collection , queryKey : queryKey && [ ... queryKey ] , ownsCollection : ! isCollection ( preparedValue ) , move : commitWindow , client : dbClient , queryHash , onPreload : ( ) => { cancelReclaimRelease ?. ( ) resumeDeferredLiveQueryCollections ( deferredCollections ) } , } )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M104 — onPreload:501 — survived

Original:

```text
cancelReclaimRelease?.()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#onPreload:delete-call:cancelReclaimRelease ?. ( )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M105 — onPreload:502 — survived

Original:

```text
resumeDeferredLiveQueryCollections(deferredCollections)
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#onPreload:delete-call:resumeDeferredLiveQueryCollections ( deferredCollections )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M106 — useLiveQuery:506 — unreached

Original:

```text
rejectLiveQueryInput(deferredCollections, error)
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:return-undefined:return rejectLiveQueryInput ( deferredCollections , error )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M115 — useLiveQuery:521 — survived

Original:

```text
??
```

Replacement:

```text
&&
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:const state = new SvelteMap < string | number , any > ( initialSnapshot . state ?? [ ] )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M120 — syncFromObserver:538 — survived

Original:

```text
changes && changes.length > 0
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#syncFromObserver:if-false:if ( changes && changes . length > 0 ) { for ( const change of changes ) { switch ( change . type ) { case `insert` : case `update` : state . set ( change . key , change . value ) break case `delete` : state . delete ( change . key ) break } } } else { state . clear ( ) for ( const [ key , value ] of snapshot . state ?? [ ] ) { state . set ( key , value ) } }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M122 — syncFromObserver:538 — survived

Original:

```text
>
```

Replacement:

```text
>=
```

Stable key:

```text
src/useLiveQuery.svelte.ts#syncFromObserver:binary-swap:if ( changes && changes . length > 0 ) { for ( const change of changes ) { switch ( change . type ) { case `insert` : case `update` : state . set ( change . key , change . value ) break case `delete` : state . delete ( change . key ) break } } } else { state . clear ( ) for ( const [ key , value ] of snapshot . state ?? [ ] ) { state . set ( key , value ) } }~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M133 — useLiveQuery:576 — survived

Original:

```text
nextResolved !== currentResolved
```

Replacement:

```text
true
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-true:if ( nextResolved !== currentResolved ) { currentObserver . dispose ( ) currentResolved = nextResolved currentObserver = createLiveQueryObserver ( nextResolved . collection , nextResolved , ) syncFromObserver ( currentObserver ) }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M134 — useLiveQuery:576 — crashed

Original:

```text
nextResolved !== currentResolved
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:if-false:if ( nextResolved !== currentResolved ) { currentObserver . dispose ( ) currentResolved = nextResolved currentObserver = createLiveQueryObserver ( nextResolved . collection , nextResolved , ) syncFromObserver ( currentObserver ) }
```

Baseline outcome: `crashed`.

### useLiveQuery.svelte.ts:M135 — useLiveQuery:576 — crashed

Original:

```text
!==
```

Replacement:

```text
===
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:binary-swap:if ( nextResolved !== currentResolved ) { currentObserver . dispose ( ) currentResolved = nextResolved currentObserver = createLiveQueryObserver ( nextResolved . collection , nextResolved , ) syncFromObserver ( currentObserver ) }
```

Baseline outcome: `crashed`.

### useLiveQuery.svelte.ts:M136 — useLiveQuery:577 — survived

Original:

```text
currentObserver.dispose()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:currentObserver . dispose ( )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M137 — useLiveQuery:579 — crashed

Original:

```text
createLiveQueryObserver(
        nextResolved.collection,
        nextResolved,
      )
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:value-undefined:currentObserver = createLiveQueryObserver ( nextResolved . collection , nextResolved , )
```

Baseline outcome: `crashed`.

### useLiveQuery.svelte.ts:M138 — useLiveQuery:583 — survived

Original:

```text
syncFromObserver(currentObserver)
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:syncFromObserver ( currentObserver )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M141 — useLiveQuery:592 — survived

Original:

```text
currentResolved.onPreload()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:currentResolved . onPreload ( )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M142 — useLiveQuery:593 — survived

Original:

```text
syncFromObserver(observer)
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:syncFromObserver ( observer )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M143 — useLiveQuery:595 — unreached

Original:

```text
observer.dispose()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:observer . dispose ( )
```

Baseline outcome: `unreached`.

### useLiveQuery.svelte.ts:M144 — useLiveQuery:600 — survived

Original:

```text
() => {
      observer.dispose()
    }
```

Replacement:

```text
undefined
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:return-undefined:return ( ) => { observer . dispose ( ) }
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M145 — useLiveQuery:601 — survived

Original:

```text
observer.dispose()
```

Replacement:

```text
;
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:delete-call:observer . dispose ( )~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M156 — useLiveQuery:636 — survived

Original:

```text
enumerable: true
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:Object . defineProperty ( result , field , { enumerable : true , configurable : true , get ( ) { resolved return value } , } )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M157 — useLiveQuery:636 — survived

Original:

```text
true
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:bool-flip:Object . defineProperty ( result , field , { enumerable : true , configurable : true , get ( ) { resolved return value } , } )
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M158 — useLiveQuery:637 — survived

Original:

```text
configurable: true
```

Replacement:

```text

```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:field-drop:Object . defineProperty ( result , field , { enumerable : true , configurable : true , get ( ) { resolved return value } , } )~2
```

Baseline outcome: `survived`.

### useLiveQuery.svelte.ts:M159 — useLiveQuery:637 — survived

Original:

```text
true
```

Replacement:

```text
false
```

Stable key:

```text
src/useLiveQuery.svelte.ts#useLiveQuery:bool-flip:Object . defineProperty ( result , field , { enumerable : true , configurable : true , get ( ) { resolved return value } , } )~2
```

Baseline outcome: `survived`.


## Subsequent maintainer allowance

After the scan, Kyle Mathews approved handling these anchored gaps in another
PR and requested a handoff issue. Follow-up: [#2541](https://github.com/TanStack/db/issues/2541).
This allowance applies to PR #2514 and this report's 70 anchored gaps. It does
not declare them killed or adopt any new API laws. The issue retains the exact
inventory, reproduction, measured baseline and the work for the next session.

A documentation correction displays all original/replacement expressions in
fenced code blocks so source backticks survive rendering and copying. Their
text is checked against all 70 pairs in the saved final report.
