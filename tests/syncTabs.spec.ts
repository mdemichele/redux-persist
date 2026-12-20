/* eslint-disable @typescript-eslint/no-explicit-any */
// syncTabs: state another tab saves is loaded through the window's `storage`
// event. Node has no window, so each test installs an EventTarget as one and
// plays the other tab by writing to the shared storage and firing the event,
// which browsers only fire in the tabs that didn't write.
import { afterEach, beforeEach, expect, test } from 'vitest'
import { combineReducers, createStore } from 'redux'

import persistReducer from '../src/persistReducer'
import persistStore from '../src/persistStore'
import createMigrate from '../src/createMigrate'
import type { PersistConfig } from '../src/types'
import sleep from './utils/sleep'

const g = globalThis as any
let win: EventTarget
beforeEach(() => {
  win = new EventTarget()
  g.window = win
})
afterEach(() => {
  delete g.window
})

// a synchronous localStorage behind the storage engine interface
const createLocalStorage = () => {
  const data: Record<string, string> = {}
  const writes: Array<[string, string]> = []
  return {
    data,
    writes,
    getItem: (key: string) => Promise.resolve(key in data ? data[key] : null),
    setItem: (key: string, value: string) => {
      data[key] = value
      writes.push([key, value])
      return Promise.resolve()
    },
    removeItem: (key: string) => {
      delete data[key]
      return Promise.resolve()
    },
  }
}

// another tab writes `value` (or removes the key, for null) and this tab is told
const otherTabWrites = (storage: ReturnType<typeof createLocalStorage>, key: string, value: string | null) => {
  if (value === null) delete storage.data[key]
  else storage.data[key] = value
  win.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value }))
}
const stored = (state: Record<string, unknown>) => {
  const serialized: Record<string, string> = {}
  for (const key of Object.keys(state)) serialized[key] = JSON.stringify(state[key])
  return JSON.stringify(serialized)
}

const SET = 'SET'
const value = (name: string) => (state = 0, action: any) =>
  action.type === SET && action.name === name ? action.value : state
const rootReducer = combineReducers({ a: value('a'), b: value('b') })

const setup = (config: Partial<PersistConfig<any>> = {}) => {
  const storage = createLocalStorage()
  const persistConfig = { key: 'root', storage, syncTabs: true, ...config } as PersistConfig<any>
  const store = createStore(persistReducer(persistConfig, rootReducer) as any)
  const persistor = persistStore(store)
  return { storage, store, persistor }
}
const startup = () => sleep(10)
const settle = () => sleep(10)

test('applies state another tab saves', async () => {
  const { storage, store } = setup()
  await startup()
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: -1, rehydrated: true } }))
  await settle()
  expect(store.getState()).toMatchObject({ a: 1, b: 2, _persist: { rehydrated: true } })
})

test("doesn't write the other tab's state back", async () => {
  const { storage } = setup()
  await startup()
  const before = storage.writes.length
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: -1, rehydrated: true } }))
  await settle()
  expect(storage.writes.length).toBe(before)
})

test("a later change keeps the other tab's values of the keys it didn't change", async () => {
  const { storage, store } = setup()
  await startup()
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: -1, rehydrated: true } }))
  await settle()
  store.dispatch({ type: SET, name: 'a', value: 3 })
  await settle()
  expect(JSON.parse(storage.data['persist:root'])).toMatchObject({ a: '3', b: '2' })
})

test('is off by default', async () => {
  const { storage, store } = setup({ syncTabs: undefined })
  await startup()
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: -1, rehydrated: true } }))
  await settle()
  expect(store.getState()).toMatchObject({ a: 0, b: 0 })
})

test('ignores other keys, and keeps its state when another tab removes it', async () => {
  const { storage, store } = setup()
  await startup()
  store.dispatch({ type: SET, name: 'a', value: 5 })
  await settle()
  otherTabWrites(storage, 'persist:other', stored({ a: 1, b: 2 }))
  otherTabWrites(storage, 'persist:root', null)
  await settle()
  expect(store.getState()).toMatchObject({ a: 5, b: 0 })
})

test("runs the other tab's state through migrate", async () => {
  const migrate = createMigrate({ 2: (state: any) => ({ ...state, b: state.b * 10 }) })
  const { storage, store } = setup({ version: 2, migrate })
  await startup()
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: 1, rehydrated: true } }))
  await settle()
  expect(store.getState()).toMatchObject({ a: 1, b: 20 })
})

test('applies only the newest of several quick saves', async () => {
  const { storage, store } = setup()
  await startup()
  const applied: number[] = []
  store.subscribe(() => applied.push((store.getState() as any).a))
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 0, _persist: { version: -1, rehydrated: true } }))
  otherTabWrites(storage, 'persist:root', stored({ a: 2, b: 0, _persist: { version: -1, rehydrated: true } }))
  await settle()
  expect(applied).toStrictEqual([2])
})

test('stops after purge', async () => {
  const { storage, store, persistor } = setup()
  await startup()
  await persistor.purge()
  otherTabWrites(storage, 'persist:root', stored({ a: 1, b: 2, _persist: { version: -1, rehydrated: true } }))
  await settle()
  expect(store.getState()).toMatchObject({ a: 0, b: 0 })
})

test('two tabs saving in turn stay in step without writing back and forth', async () => {
  // both tabs share one storage; each tab's writes reach only the other tab
  const shared: Record<string, string> = {}
  const tabs = [0, 1].map(() => ({ win: new EventTarget(), writes: 0 }))
  const storageFor = (tab: number) => ({
    getItem: (key: string) => Promise.resolve(key in shared ? shared[key] : null),
    setItem: (key: string, value: string) => {
      shared[key] = value
      tabs[tab].writes++
      tabs[1 - tab].win.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value }))
      return Promise.resolve()
    },
    removeItem: () => Promise.resolve(),
  })
  // a tab starts listening once it has loaded, so load them one at a time
  const stores = []
  for (const tab of [0, 1]) {
    g.window = tabs[tab].win
    const store = createStore(persistReducer({ key: 'root', storage: storageFor(tab), syncTabs: true }, rootReducer) as any)
    persistStore(store)
    await startup()
    stores.push(store)
  }
  // each tab saved once while loading
  expect(tabs.map(tab => tab.writes)).toStrictEqual([1, 1])
  stores[0].dispatch({ type: SET, name: 'a', value: 1 })
  await settle()
  stores[1].dispatch({ type: SET, name: 'b', value: 2 })
  await sleep(50)
  expect(stores[0].getState()).toMatchObject({ a: 1, b: 2 })
  expect(stores[1].getState()).toMatchObject({ a: 1, b: 2 })
  // and once for its own change, never for the other tab's
  expect(tabs.map(tab => tab.writes)).toStrictEqual([2, 2])
})
