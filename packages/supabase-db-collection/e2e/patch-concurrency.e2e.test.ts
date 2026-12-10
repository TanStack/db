import { expect } from 'vitest'
import { test } from './e2e.utils'

test('preserves an untouched column changed after preload', async ({
  users,
  usersLive,
  other,
}) => {
  expect(usersLive.toArray.find(({ id }) => id === 1)?.email).toBe(
    'alice@test.com',
  )
  const email = 'alice-concurrent@test.com'
  const remote = await other.from('users').update({ email }).eq('id', 1)
  expect(remote.error).toBeNull()

  const transaction = users.collection.update('1', (row) => {
    row.name = 'Alice renamed'
  })
  await transaction.when('settled')

  const { data, error } = await other
    .from('users')
    .select('name,email')
    .eq('id', 1)
    .single()
  expect(error).toBeNull()
  expect(data).toEqual({ name: 'Alice renamed', email })
  expect(users.collection.get('1')).toMatchObject({
    name: 'Alice renamed',
    email,
  })
})
