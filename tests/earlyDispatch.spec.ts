/* eslint-disable @typescript-eslint/no-explicit-any */
// Actions dispatched after persistStore but before the stored state is loaded
// can have their changes replaced by REHYDRATE, with no sign. Development
// builds warn when that happens.
import { expect, test } from 'vitest'
import { combineReducers, legacy_createStore as createStore } from 'redux'

import { persistReducer, persistStore } from '../src'
import autoMergeLevel2 from '../src/stateReconciler/autoMergeLevel2'
import createMemoryStorage from './utils/createMemoryStorage'
import sleep from './utils/sleep'

const settings = (state: any = { theme: 'light', locale: 'en' }, action: any) =>
  action.type === 'setTheme' ? { ...state, theme: action.theme }
    : action.type === 'setLocale' ? { ...state, locale: action.locale }
    : state
const session = (state: any = { open: false }, action: any) =>
  action.type === 'open' ? { open: true } : state
const appReducer = combineReducers({ settings, session })

const capture = async (run: () => Promise<void>) => {
  const errors: string[] = []
  const original = console.error
  console.error = (...args: any[]) => { errors.push(String(args[0])) }
  try {
    await run()
  } finally {
    console.error = original
  }
  return errors.filter(e => e.includes('before the stored state'))
}

// storage holding what an earlier launch saved
const storedFrom = async (state: any, denylist?: ('settings' | 'session')[]) => {
  const storage = createMemoryStorage()
  const store = createStore(persistReducer({ key: 'root', storage, denylist }, appReducer))
  const persistor = persistStore(store)
  await sleep(10)
  for (const action of state) store.dispatch(action)
  await persistor.flush()
  return storage
}

test('warns once when the stored state replaces a change made before rehydration', async () => {
  const storage = await storedFrom([{ type: 'setTheme', theme: 'dark' }])
  let state: any
  const errors = await capture(async () => {
    const reducer = persistReducer({ key: 'root', storage }, appReducer)
    const store = createStore(reducer)
    persistStore(store)
    store.dispatch({ type: 'setTheme', theme: 'blue' })
    store.dispatch({ type: 'setTheme', theme: 'green' })
    await sleep(10)
    state = store.getState()
    // another store from the same reducer doesn't warn again
    const again = createStore(reducer)
    persistStore(again)
    again.dispatch({ type: 'setTheme', theme: 'blue' })
    await sleep(10)
  })
  expect(state.settings.theme).toBe('dark')
  expect(errors).toHaveLength(1)
  expect(errors[0]).toMatch(/before the stored state for "root".*"settings" \(changed by setTheme\)/)
  expect(errors[0]).not.toMatch(/session/)
})

test('does not warn when the change is kept', async () => {
  const errors = await capture(async () => {
    // nothing stored yet
    const first = createStore(persistReducer({ key: 'root', storage: createMemoryStorage() }, appReducer))
    persistStore(first)
    first.dispatch({ type: 'setTheme', theme: 'blue' })
    await sleep(10)
    expect(first.getState().settings.theme).toBe('blue')

    // the changed key is denylisted, so it isn't stored
    const storage = await storedFrom([{ type: 'setTheme', theme: 'dark' }], ['session'])
    const denied = createStore(persistReducer({ key: 'root', storage, denylist: ['session'] }, appReducer))
    persistStore(denied)
    denied.dispatch({ type: 'open' })
    await sleep(10)
    expect(denied.getState().session.open).toBe(true)

    // dispatched after rehydration
    const later = createStore(persistReducer({ key: 'root', storage }, appReducer))
    persistStore(later)
    await sleep(10)
    later.dispatch({ type: 'setTheme', theme: 'blue' })
    await sleep(10)
  })
  expect(errors).toStrictEqual([])
})

test('with autoMergeLevel2, warns only for properties the stored state replaced', async () => {
  // stored settings without a locale
  const storage = createMemoryStorage()
  await storage.setItem('persist:root', JSON.stringify({
    settings: JSON.stringify({ theme: 'dark' }),
    _persist: JSON.stringify({ version: -1, rehydrated: true }),
  }))
  const config = { key: 'root', storage, stateReconciler: autoMergeLevel2 }

  const kept = await capture(async () => {
    const store = createStore(persistReducer(config, appReducer))
    persistStore(store)
    store.dispatch({ type: 'setLocale', locale: 'fr' })
    await sleep(10)
    expect(store.getState().settings).toStrictEqual({ theme: 'dark', locale: 'fr' })
  })
  expect(kept).toStrictEqual([])

  const replaced = await capture(async () => {
    const store = createStore(persistReducer(config, appReducer))
    persistStore(store)
    store.dispatch({ type: 'setTheme', theme: 'blue' })
    await sleep(10)
    expect(store.getState().settings.theme).toBe('dark')
  })
  expect(replaced).toHaveLength(1)
  expect(replaced[0]).toMatch(/"settings" \(changed by setTheme\)/)
})

test("a nested persistReducer's REHYDRATE is not an early change", async () => {
  const errors = await capture(async () => {
    const storage = createMemoryStorage()
    const nested = persistReducer({ key: 'settings', storage }, settings)
    const root = persistReducer({ key: 'root', storage, denylist: ['settings'] }, combineReducers({ settings: nested, session }))
    const store = createStore(root)
    const persistor = persistStore(store)
    await sleep(10)
    store.dispatch({ type: 'setTheme', theme: 'dark' })
    store.dispatch({ type: 'open' })
    await persistor.flush()

    const next = createStore(persistReducer({ key: 'root', storage, denylist: ['settings'] }, combineReducers({ settings: persistReducer({ key: 'settings', storage }, settings), session })))
    persistStore(next)
    await sleep(10)
    expect(next.getState().settings.theme).toBe('dark')
    expect(next.getState().session.open).toBe(true)
  })
  expect(errors).toStrictEqual([])
})
