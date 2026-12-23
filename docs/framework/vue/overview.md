---
title: TanStack DB Vue Adapter
id: adapter
---

## Installation

```sh
npm install @tanstack/vue-db
```

## Vue Composables

See the [Vue Functions Reference](./reference/index.md) to see the full list of composables available in the Vue Adapter.

For comprehensive documentation on writing queries (filtering, joins, aggregations, etc.), see the [Live Queries Guide](../../guides/live-queries).

## Basic Usage

### useLiveQuery

The `useLiveQuery` composable creates a live query that automatically updates your component when data changes. It returns reactive computed refs:

```vue
<script setup>
import { useLiveQuery } from '@tanstack/vue-db'
import { eq } from '@tanstack/db'

const { data, isLoading } = useLiveQuery((q) =>
  q.from({ todos: todosCollection })
   .where(({ todos }) => eq(todos.completed, false))
   .select(({ todos }) => ({ id: todos.id, text: todos.text }))
)
</script>

<template>
  <div v-if="isLoading">Loading...</div>
  <ul v-else>
    <li v-for="todo in data" :key="todo.id">{{ todo.text }}</li>
  </ul>
</template>
```

**Note:** All return values (`data`, `isLoading`, `status`, etc.) are computed refs, so access them with `.value` in `<script>` but directly in `<template>`.

### useLiveInfiniteQuery

For ordered, paginated data with live updates, use `useLiveInfiniteQuery`:

```vue
<script setup>
import { ref } from 'vue'
import { useLiveInfiniteQuery } from '@tanstack/vue-db'
import { eq } from '@tanstack/db'

const category = ref('news')
const { data, fetchNextPage, hasNextPage, isFetchingNextPage } =
  useLiveInfiniteQuery(
    (q) =>
      q
        .from({ posts: postsCollection })
        .where(({ posts }) => eq(posts.category, category.value))
        .orderBy(({ posts }) => posts.createdAt, 'desc'),
    { pageSize: 20 },
    [category],
  )
</script>

<template>
  <article v-for="post in data" :key="post.id">
    {{ post.title }}
  </article>
  <button
    v-if="hasNextPage"
    :disabled="isFetchingNextPage"
    @click="fetchNextPage()"
  >
    Load more
  </button>
</template>
```

`fetchNextPage()` returns a promise that resolves after the page request settles. A failed page load does not reject the promise or change `status`; it appears as a request error in the returned `health` ref.

The query must include `orderBy`. The dependency array is available only with
the query-function form. You can also pass an ordered, pre-created live query
collection directly.

### Dependency Arrays

`useLiveQuery` tracks the reactive values its query function reads, such as
refs, props, and reactive objects. When one of them changes, the composable
compiles the query again. Most queries need no dependency array:

```vue
<script setup lang="ts">
import { ref } from 'vue'
import { useLiveQuery } from '@tanstack/vue-db'
import { and, eq, gt } from '@tanstack/db'

const props = defineProps<{ userId: number }>()
const minPriority = ref(5)

// Both `props.userId` and `minPriority.value` are tracked.
const { data } = useLiveQuery((q) =>
  q
    .from({ todos: todosCollection })
    .where(({ todos }) =>
      and(eq(todos.userId, props.userId), gt(todos.priority, minPriority.value)),
    ),
)
</script>

<template>
  <div>{{ data.length }} high-priority todos</div>
</template>
```

The optional dependency array, the last parameter, is for a query function
that reads a value Vue cannot track, such as a plain variable. A change to any
listed dependency compiles the query again, whether or not the query function
reads it. Each entry must itself be reactive: a ref, or a getter that reads a
ref, a prop, or reactive state. A getter that reads only a plain variable
never signals a change. So pair the plain value with a ref that changes with
it:

```vue
<script setup lang="ts">
import { ref } from 'vue'
import { useLiveQuery } from '@tanstack/vue-db'
import { gt } from '@tanstack/db'

let threshold = 5 // not reactive
const thresholdVersion = ref(0)

const { data } = useLiveQuery(
  (q) =>
    q
      .from({ todos: todosCollection })
      .where(({ todos }) => gt(todos.priority, threshold)),
  [thresholdVersion],
)

function setThreshold(next: number) {
  threshold = next
  thresholdVersion.value++ // recompiles the query with the new threshold
}
</script>
```

Without the array, changing `threshold` alone leaves the query as it was.

### Using Pre-created Collections

You can also pass an existing collection to `useLiveQuery`. This is useful for sharing queries across components:

```vue
<script setup>
import { ref } from 'vue'
import { createLiveQueryCollection } from '@tanstack/db'
import { useLiveQuery } from '@tanstack/vue-db'
import { eq } from '@tanstack/db'

// Create collection outside component or in a composable
const todosQuery = createLiveQueryCollection({
  query: (q) => q.from({ todos: todosCollection })
               .where(({ todos }) => eq(todos.active, true)),
  startSync: true
})

// Use the pre-created collection
const { data, collection } = useLiveQuery(todosQuery)

// Or use a reactive ref to switch between collections
const currentQuery = ref(todosQuery)
const { data: reactiveData } = useLiveQuery(currentQuery)
</script>

<template>
  <div>{{ data.length }} todos</div>
</template>
```
