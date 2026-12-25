import {
  DbClient,
  collectionOptions,
  createLiveQueryCollection,
  createLiveQueryObserver,
  eq,
  localOnlyCollectionOptions,
} from '@tanstack/db'
import { vi } from 'vitest'
import { PowerSyncClient, powerSyncCollectionOptions } from '../src/index.js'
import { ScenarioLifetime } from '../../db/tests/conformance/scenario-lifetime.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import { FakeService } from './fake-service'

type Task = { id: string; title: string; board: string }
// The first live result updates task 1, drops task 2 and adds task 3.
const serverRows: Array<Task> = [
  { id: '1', title: 'draft', board: 'work' },
  { id: '2', title: 'removed', board: 'work' },
]
const replacement: Array<Task> = [
  { id: '1', title: 'published', board: 'work' },
  { id: '3', title: 'added', board: 'work' },
]
const histories = (['eager', 'on-demand'] as const).flatMap((mode) => [
  { mode, answer: 'replacement', rows: replacement, retry: false },
  { mode, answer: 'empty', rows: [], retry: false },
  {
    mode,
    answer: 'replacement after disconnect',
    rows: replacement,
    retry: true,
  },
])

const law = 'Hydrated tasks stay visible until the first live result'
const getKey = (task: Task) => task.id

oracleProperty({
  id: 'powersync-direct.ssr-handoff',
  law: {
    statement:
      'A hydrated query shows the server rows until its first live result and then exactly the completed stream rows.',
    authority:
      'LiveQueryObserver hydration and the Direct adapter’s eager and subset readiness contracts.',
    limits:
      'One filtered query in Node. Covers a retry before data and a complete checkpoint. Excludes freshness ordering, framework rendering and terminal errors.',
  },
  owns: [
    'src/index.ts#powerSyncCollectionOptions',
    'src/subsets.ts#createSubsetHandlers',
  ],
  histories,
  label: ({ mode, answer }) => `${mode} ${answer}`,
  resolve: (history) => history,
  model: ({ rows, retry }) => [
    serverRows,
    ...(retry ? [serverRows] : []),
    rows,
  ],
  driver: async ({ mode, rows, retry }, observe) => {
    const lifetime = new ScenarioLifetime()
    await lifetime.run(async () => {
      const server = new DbClient()
      lifetime.defer(() => server.cleanup())
      const tasks = collectionOptions(
        localOnlyCollectionOptions({
          id: 'tasks',
          getKey,
          initialData: serverRows.map((row) => ({ ...row })),
        }),
      )
      await server.preloadLiveQuery({
        queryKey: ['tasks', 'work'],
        query: (q) =>
          q.from({ task: tasks }).where(({ task }) => eq(task.board, 'work')),
      })
      const state = server.dehydrate({ shouldDehydrateCollection: () => false })
      const client = new DbClient()
      client.hydrate(JSON.parse(JSON.stringify(state)))
      const service = new FakeService()
      const sdk = new PowerSyncClient({
        endpoint: 'http://localhost:8080',
        getToken: () => 'token',
        fetch: service.fetch,
        retryDelayMs: 1,
      })
      const streams = [{ name: 'tasks', parameters: { board: 'work' } }]
      const source = client.collection(
        collectionOptions(
          powerSyncCollectionOptions<Task>({
            id: 'tasks',
            table: 'tasks',
            client: sdk,
            parse: (row) => row as Task,
            ...(mode === 'eager'
              ? { streams }
              : { getSubscriptions: () => streams }),
          }),
        ),
      )
      const live = createLiveQueryCollection((q) =>
        q.from({ task: source }).where(({ task }) => eq(task.board, 'work')),
      )
      const observer = createLiveQueryObserver(live, {
        client,
        queryHash: state.liveQueries![0]!.queryHash,
        mode: 'wholesale',
      })
      lifetime.defer(() => observer.dispose())
      lifetime.defer(() => live.cleanup())
      lifetime.defer(() => client.cleanup())
      function read() {
        return Array.from(
          observer.getSnapshot().state!.values(),
          ({ id, title, board }) => ({ id, title, board }),
        ).sort((a, b) => a.id.localeCompare(b.id))
      }
      // Capture short-lived changes between the sampled snapshots.
      const publications: Array<Array<Task>> = []
      observer.subscribe(() => publications.push(read()))
      async function waitForStream() {
        await vi.waitFor(() => {
          if (
            !service.live ||
            service.lastRequest.streams.subscriptions.length !== 1
          )
            throw new Error('Waiting for the task subscription')
        })
      }
      await waitForStream()
      observe('pending', read())
      if (retry) {
        service.error(new Error('disconnected'))
        await waitForStream()
        observe('reconnecting', read())
      }
      // On-demand queries can reopen the stream. Replay the same answer.
      service.sync(
        'work',
        'tasks',
        Object.fromEntries(
          rows.map(({ id, title, board }) => [id, { title, board }]),
        ),
      )
      await vi.waitFor(() => {
        if (live.status !== 'ready')
          throw new Error(
            `Live query is ${live.status} after ${service.requests.length} requests`,
          )
      })
      observe('settled', read())
      observe('publications', publications)
    })
  },
  check: (_, trace, expected) => {
    const samples = trace.filter((entry) => entry.checkpoint !== 'publications')
    const mismatch = differs(
      'query rows',
      law,
      samples.map((entry) => entry.value),
      expected,
    )
    if (mismatch) return mismatch

    // Ignore repeated notifications for the same rows.
    const publications = trace.find(
      (entry) => entry.checkpoint === 'publications',
    )!.value as Array<Array<Task>>
    let live = false
    for (const rows of publications) {
      if (!live && !differs('server rows', law, rows, expected[0])) continue
      live = true
      const error = differs('live rows', law, rows, expected.at(-1))
      if (error) return error
    }
    return pass
  },
  calibrations: [
    {
      name: 'rejects a transient empty publication during replacement',
      law,
      history: { enumerated: 0 },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'publications'
            ? { ...entry, value: [[], replacement] }
            : entry,
        ),
    },
    {
      name: 'rejects clearing the server result while the subset loads',
      law,
      history: { enumerated: 3 },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'pending' ? { ...entry, value: [] } : entry,
        ),
    },
    {
      name: 'rejects retaining server rows after an empty checkpoint',
      law,
      history: { enumerated: 1 },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === 'settled'
            ? { ...entry, value: serverRows }
            : entry,
        ),
    },
  ],
})
