/* eslint-disable @typescript-eslint/no-explicit-any */
// #1528: a write whose serialized state matches the last write is skipped.
import { expect, test } from 'vitest'
import { legacy_createStore as createStore } from 'redux'

import createPersistoid from '../src/createPersistoid'
import { persistReducer, persistStore } from '../src'
import sleep from './utils/sleep'

const STORAGE_KEY = 'persist:unchanged'

// Records each setItem call; can be told to reject the next one.
const createCountingStorage = () => {
  const data: Record<string, any> = {}
  const control = { writes: 0, failNext: false }
  const storage = {
    getItem: (key: string) => Promise.resolve(data[key]),
    setItem: (key: string, value: any) => {
      control.writes++
      if (control.failNext) {
        control.failNext = false
        return Promise.reject(new Error('QuotaExceededError'))
      }
      data[key] = value
      return Promise.resolve()
    },
    removeItem: (key: string) => {
      delete data[key]
      return Promise.resolve()
    },
  }
  return { data, control, storage }
}

test('skips a write when the serialized state has not changed', async () => {
  const { control, storage } = createCountingStorage()
  const { update, flush } = createPersistoid({ key: 'unchanged', storage })

  update({ a: { n: 1 } })
  await flush()
  expect(control.writes).toBe(1)

  // a new reference with the same contents
  update({ a: { n: 1 } })
  await flush()
  expect(control.writes).toBe(1)
})

test('still writes when the serialized state changes', async () => {
  const { data, control, storage } = createCountingStorage()
  const { update, flush } = createPersistoid({ key: 'unchanged', storage })

  update({ a: { n: 1 } })
  await flush()
  update({ a: { n: 2 } })
  await flush()
  expect(control.writes).toBe(2)
  expect(data[STORAGE_KEY]).toBe(JSON.stringify({ a: JSON.stringify({ n: 2 }) }))

  // going back to an earlier value is a change too
  update({ a: { n: 1 } })
  await flush()
  expect(control.writes).toBe(3)
  expect(data[STORAGE_KEY]).toBe(JSON.stringify({ a: JSON.stringify({ n: 1 }) }))
})

test('writes the same state again after a failed write', async () => {
  const { data, control, storage } = createCountingStorage()
  const { update, flush } = createPersistoid({
    key: 'unchanged',
    storage,
    writeFailHandler: () => {},
  })
  const error = console.error
  console.error = () => {}
  try {
    control.failNext = true
    update({ a: { n: 1 } })
    await flush()
    expect(data[STORAGE_KEY]).toBeUndefined()

    update({ a: { n: 1 } })
    await flush()
    expect(control.writes).toBe(2)
    expect(data[STORAGE_KEY]).toBe(JSON.stringify({ a: JSON.stringify({ n: 1 }) }))
  } finally {
    console.error = error
  }
})

test('with serialize: false every change is still written', async () => {
  const { control, storage } = createCountingStorage()
  const { update, flush } = createPersistoid({
    key: 'unchanged',
    storage,
    serialize: false,
  })

  update({ a: 1 })
  await flush()
  update({ a: 2 })
  await flush()
  expect(control.writes).toBe(2)
})

test('writes the state again after persistor.purge()', async () => {
  const { data, control, storage } = createCountingStorage()
  const reducer = (state: any = { user: { name: 'a' } }, action: any) =>
    action.type === 'TOUCH' ? { ...state, user: { ...state.user } } : state
  const store = createStore(persistReducer({ key: 'unchanged', storage }, reducer))
  const persistor = persistStore(store)
  await sleep(10)
  await persistor.flush()
  const writes = control.writes
  expect(data[STORAGE_KEY]).toBeDefined()

  // same contents, new reference: skipped
  store.dispatch({ type: 'TOUCH' })
  await persistor.flush()
  expect(control.writes).toBe(writes)

  await persistor.purge()
  expect(data[STORAGE_KEY]).toBeUndefined()

  // storage no longer holds it, so the same contents are written again
  store.dispatch({ type: 'TOUCH' })
  await persistor.flush()
  expect(control.writes).toBe(writes + 1)
  expect(data[STORAGE_KEY]).toBeDefined()
})
