/* eslint-disable @typescript-eslint/no-explicit-any */
// redux-persist/storage/indexeddb, against fake-indexeddb. These swap
// globalThis.indexedDB, so they must not run concurrently.
import { afterEach, expect, test } from 'vitest'
import { legacy_createStore as createStore } from 'redux'
import { IDBFactory } from 'fake-indexeddb'

import { persistReducer, persistStore } from '../src'
import indexedDBStorage, { createIndexedDBStorage } from '../src/storage/indexeddb'
import sleep from './utils/sleep'

const g = globalThis as any

const useIndexedDB = (factory: any = new IDBFactory()) => {
  g.indexedDB = factory
  return factory
}
afterEach(() => { delete g.indexedDB })

const captureConsole = () => {
  const calls: string[] = []
  const { warn, error } = console
  console.warn = (...args: any[]) => { calls.push(`warn: ${args[0]}`) }
  console.error = (...args: any[]) => { calls.push(`error: ${args[0]}`) }
  return { calls, restore: () => { console.warn = warn; console.error = error } }
}

// reads a value with plain IndexedDB, bypassing the storage engine
const readRaw = (factory: IDBFactory, dbName: string, storeName: string, key: string) =>
  new Promise<any>((resolve, reject) => {
    const open = factory.open(dbName)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const request = db.transaction(storeName).objectStore(storeName).get(key)
      request.onsuccess = () => { db.close(); resolve(request.result) }
      request.onerror = () => reject(request.error)
    }
  })

test('it stores, reads and removes items', async () => {
  useIndexedDB()
  const storage = createIndexedDBStorage()
  expect(await storage.getItem('persist:root')).toBeNull()
  await storage.setItem('persist:root', '{"a":"1"}')
  expect(await storage.getItem('persist:root')).toBe('{"a":"1"}')
  await storage.setItem('persist:root', '{"a":"2"}')
  expect(await storage.getItem('persist:root')).toBe('{"a":"2"}')
  await storage.removeItem('persist:root')
  expect(await storage.getItem('persist:root')).toBeNull()
})

test('the default export stores in the "redux-persist" database, "persist" store, as is', async () => {
  const factory = useIndexedDB()
  const value = '{"_persist":"{\\"version\\":-1,\\"rehydrated\\":true}","user":"{\\"name\\":\\"Ada\\"}"}'
  await indexedDBStorage.setItem('persist:root', value)
  expect(await readRaw(factory, 'redux-persist', 'persist', 'persist:root')).toBe(value)
})

test('dbName and storeName choose where items are stored', async () => {
  const factory = useIndexedDB()
  const a = createIndexedDBStorage({ dbName: 'app', storeName: 'one' })
  const b = createIndexedDBStorage({ dbName: 'app', storeName: 'two' })
  await a.setItem('k', 'A')
  // 'app' exists without 'two': it is added in a version upgrade
  await b.setItem('k', 'B')
  expect(await a.getItem('k')).toBe('A')
  expect(await b.getItem('k')).toBe('B')
  expect(await readRaw(factory, 'app', 'one', 'k')).toBe('A')
  expect(await readRaw(factory, 'app', 'two', 'k')).toBe('B')
})

test('persistStore saves to it and a new store rehydrates from it', async () => {
  useIndexedDB()
  const reducer = (state: any = { count: 0 }, action: any) =>
    action.type === 'INC' ? { count: state.count + 1 } : state
  const config = { key: 'root', storage: createIndexedDBStorage() }

  const first = createStore(persistReducer(config, reducer))
  await persistStore(first).flush()
  first.dispatch({ type: 'INC' })
  first.dispatch({ type: 'INC' })
  await sleep(20)

  const second = createStore(persistReducer({ ...config, storage: createIndexedDBStorage() }, reducer))
  const persistor = persistStore(second)
  await new Promise<void>((resolve) => {
    if (persistor.getState().bootstrapped) resolve()
    else persistor.subscribe(() => { if (persistor.getState().bootstrapped) resolve() })
  })
  expect(second.getState().count).toBe(2)
})

test('it does not open the database until first used', async () => {
  let opened = 0
  const factory = new IDBFactory()
  const open = factory.open.bind(factory)
  useIndexedDB({ open: (...args: any[]) => { opened++; return (open as any)(...args) } })
  const storage = createIndexedDBStorage()
  expect(opened).toBe(0)
  // concurrent first calls share one connection
  await Promise.all([storage.setItem('a', '1'), storage.setItem('b', '2'), storage.getItem('a')])
  expect(opened).toBe(1)
  expect(await storage.getItem('b')).toBe('2')
  expect(opened).toBe(1)
})

test('without IndexedDB (server rendering) it silently stores nothing', async () => {
  const { calls, restore } = captureConsole()
  try {
    const storage = createIndexedDBStorage()
    await storage.setItem('persist:root', '{}')
    expect(await storage.getItem('persist:root')).toBeNull()
    await storage.removeItem('persist:root')
  } finally {
    restore()
  }
  expect(calls).toStrictEqual([])
})

test('when the browser refuses to open it, it warns and stores nothing', async () => {
  useIndexedDB({
    open: () => {
      const request: any = { error: new DOMException('blocked', 'SecurityError') }
      setTimeout(() => request.onerror())
      return request
    },
  })
  const { calls, restore } = captureConsole()
  try {
    const storage = createIndexedDBStorage()
    await storage.setItem('persist:root', '{}')
    expect(await storage.getItem('persist:root')).toBeNull()
  } finally {
    restore()
  }
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatch(/^warn: redux-persist: IndexedDB database "redux-persist" could not be opened/)
})

test('it lets another tab delete the database, and reopens it on next use', async () => {
  const factory = useIndexedDB()
  const storage = createIndexedDBStorage()
  await storage.setItem('k', 'before')
  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase('redux-persist')
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    // the open connection would block the delete if it weren't closed
    request.onblocked = () => reject(new Error('blocked'))
  })
  expect(await storage.getItem('k')).toBeNull()
  await storage.setItem('k', 'after')
  expect(await storage.getItem('k')).toBe('after')
})

test('a failed write rejects, so the persistor can report it', async () => {
  useIndexedDB()
  const storage = createIndexedDBStorage()
  await storage.setItem('k', 'ok')
  // a value IndexedDB can't clone fails the put, as a full quota would
  await expect(storage.setItem('k', (() => {}) as any)).rejects.toThrow()
  expect(await storage.getItem('k')).toBe('ok')
})
