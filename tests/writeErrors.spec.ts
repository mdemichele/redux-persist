/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test, vi } from 'vitest'
import { createStore } from 'redux'

import persistReducer from '../src/persistReducer'
import persistStore from '../src/persistStore'
import isQuotaExceededError from '../src/isQuotaExceededError'
import type { Persistor } from '../src/types'

const quotaError = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError')

// memory storage whose setItem fails while `failWith` is set
const createFlakyStorage = () => {
  const data: Record<string, string> = {}
  const storage = {
    failWith: null as any,
    writes: 0,
    getItem: async (key: string) => data[key] ?? null,
    setItem: async (key: string, value: string) => {
      storage.writes++
      if (storage.failWith) throw storage.failWith
      data[key] = value
    },
    removeItem: async (key: string) => {
      delete data[key]
    },
  }
  return storage
}

const reducer = (state = { n: 0 }, action: any) => (action.type === 'INC' ? { n: state.n + 1 } : state)

const setup = async (storage: any, key = 'root') => {
  const store = createStore(persistReducer({ key, storage, writeFailHandler: () => {} }, reducer))
  const persistor = await new Promise<Persistor>(resolve => {
    const p = persistStore(store, null, () => resolve(p))
  })
  return { store, persistor }
}

// results are recorded after the write's promise settles
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

test('a failed write is recorded in the persistor state, and cleared by the next successful one', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const storage = createFlakyStorage()
  const { store, persistor } = await setup(storage)
  expect(persistor.getState().writeErrors).toEqual({})

  storage.failWith = quotaError()
  store.dispatch({ type: 'INC' })
  await persistor.flush().catch(() => {})
  await settle()
  expect(persistor.getState().writeErrors).toEqual({
    root: { name: 'QuotaExceededError', message: 'The quota has been exceeded.', quotaExceeded: true },
  })

  storage.failWith = null
  store.dispatch({ type: 'INC' })
  await persistor.flush()
  await settle()
  expect(persistor.getState().writeErrors).toEqual({})
  vi.restoreAllMocks()
})

test('other write errors are recorded with quotaExceeded false', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const storage = createFlakyStorage()
  const { store, persistor } = await setup(storage)
  storage.failWith = new TypeError('storage is read-only')
  store.dispatch({ type: 'INC' })
  await persistor.flush().catch(() => {})
  await settle()
  expect(persistor.getState().writeErrors.root).toEqual({
    name: 'TypeError',
    message: 'storage is read-only',
    quotaExceeded: false,
  })
  vi.restoreAllMocks()
})

test('subscribers are notified when a write starts or stops failing, not on every write', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const storage = createFlakyStorage()
  const { store, persistor } = await setup(storage)
  const listener = vi.fn()
  persistor.subscribe(listener)

  for (let i = 0; i < 3; i++) {
    store.dispatch({ type: 'INC' })
    await persistor.flush()
    await settle()
  }
  expect(listener).not.toHaveBeenCalled()

  storage.failWith = quotaError()
  for (let i = 0; i < 3; i++) {
    store.dispatch({ type: 'INC' })
    await persistor.flush().catch(() => {})
    await settle()
  }
  expect(listener).toHaveBeenCalledTimes(1)

  storage.failWith = null
  store.dispatch({ type: 'INC' })
  await persistor.flush()
  await settle()
  expect(listener).toHaveBeenCalledTimes(2)
  vi.restoreAllMocks()
})

test('writeFailHandler is still called, and a successful flush still resolves with the write result', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const storage = createFlakyStorage()
  const errors: any[] = []
  const store = createStore(
    persistReducer({ key: 'root', storage, writeFailHandler: err => errors.push(err) }, reducer)
  )
  const persistor = await new Promise<Persistor>(resolve => {
    const p = persistStore(store, null, () => resolve(p))
  })
  const err = quotaError()
  storage.failWith = err
  store.dispatch({ type: 'INC' })
  await persistor.flush().catch(() => {})
  expect(errors).toEqual([err])

  // a storage engine's setItem result still comes back from flush
  storage.failWith = null
  storage.setItem = (async () => 'written') as any
  store.dispatch({ type: 'INC' })
  expect(await persistor.flush()).toEqual(['written'])
  vi.restoreAllMocks()
})

test('isQuotaExceededError recognizes storage-full errors from browsers, SQLite and Node', () => {
  expect(isQuotaExceededError(quotaError())).toBe(true)
  expect(isQuotaExceededError(new DOMException('full', 'NS_ERROR_DOM_QUOTA_REACHED'))).toBe(true)
  expect(isQuotaExceededError(new Error('database or disk is full (code 13 SQLITE_FULL)'))).toBe(true)
  expect(isQuotaExceededError(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))).toBe(true)

  expect(isQuotaExceededError(new Error('storage is read-only'))).toBe(false)
  expect(isQuotaExceededError(Object.assign(new Error('x'), { code: 22 }))).toBe(false)
  expect(isQuotaExceededError(new DOMException('denied', 'SecurityError'))).toBe(false)
  expect(isQuotaExceededError(null)).toBe(false)
  expect(isQuotaExceededError('QuotaExceededError')).toBe(false)
})

test('a write that fails during flush is recorded after the dispatch, so subscribers can read the store', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const storage = createFlakyStorage()
  let failSerialize = false
  const store = createStore(
    persistReducer(
      {
        key: 'root',
        storage,
        writeFailHandler: () => {},
        serialize: (x: any) => {
          if (failSerialize) throw new Error('cannot serialize')
          return JSON.stringify(x)
        },
      },
      reducer
    )
  )
  const persistor = await new Promise<Persistor>(resolve => {
    const p = persistStore(store, null, () => resolve(p))
  })
  const seen: any[] = []
  persistor.subscribe(() => seen.push([store.getState().n, persistor.getState().writeErrors.root]))
  failSerialize = true
  store.dispatch({ type: 'INC' })
  // serializing fails synchronously, inside persistReducer's handling of FLUSH
  await persistor.flush()
  await settle()
  expect(seen).toEqual([[1, { name: 'Error', message: 'cannot serialize', quotaExceeded: false }]])
  vi.restoreAllMocks()
})
